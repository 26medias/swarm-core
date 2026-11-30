import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import type { Ctx } from "../ctx";
import { beat, join, next, release, useLease, type ReleaseReason } from "../desk";
import { DomainError } from "../errors";
import { status, submit } from "../submit";
import { registerOwnerTools } from "./owner";

const MAX_CONTEXT_CHARS = 20000;
/** A `swarm_next` call that takes longer than this writes one line to standard error, in ms. */
const SLOW_CALL_MS = 1000;
const MAX_NOTE_CHARS = 500;
const RELEASE_REASONS = [
    "out_of_time",
    "too_hard",
    "statement_unclear",
    "statement_seems_wrong",
    "missing_dependency",
    "check_broken",
    "environment",
    "split_proposed",
    "unit_suspicious",
    "other",
] as const satisfies readonly ReleaseReason[];

type ToolResult = { content: { type: "text"; text: string }[]; isError?: true };

const textResult = (value: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

/**
 * Turns an error into a tool result. A `DomainError` gives its code. Every other error is a bug: it
 * gives `internal` with no detail, and the hub writes the error to standard error.
 */
export function toToolError(error: unknown): ToolResult & { isError: true } {
    if (error instanceof DomainError) return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: error.code }) }] };
    console.error(error);
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "internal" }) }] };
}

/** Runs a tool body. A reply object becomes the JSON text, and an error becomes a tool error. */
async function run(body: () => Promise<unknown>): Promise<ToolResult> {
    try {
        return textResult(await body());
    } catch (error) {
        return toToolError(error);
    }
}

/** A path inside the tree of the repository: no leading slash, no empty part, no `.` part, no `..` part. */
function checkTreePath(path: string): void {
    const bad = path === "" || path.startsWith("/") || path.includes("\0") || path.split("/").some((part) => part === "" || part === "." || part === "..");
    if (bad) throw new DomainError("path", "use a path inside the repository, with no .. and no leading /");
}

const session = z.string().describe("The session id that swarm_join gave you.");
const leaseField = z
    .string()
    .describe("The lease token from the swarm_next reply (the field lease.token). Do not change it.");

const capabilitiesSchema = z
    .object({
        os: z.string().describe("Operating system name from `uname -sm`, for example linux."),
        arch: z.string().describe("Processor architecture from `uname -sm`, for example x64 or arm64."),
        cpuCores: z.number().describe("Number of CPU cores. Measure it with `nproc`."),
        ramGb: z.number().describe("Memory in gigabytes. Measure it with `free -g`."),
        diskFreeGb: z.number().describe("Free disk space in gigabytes. Measure it with `df -BG .` in your work directory."),
        gpus: z
            .array(
                z.object({
                    vendor: z.string().describe("GPU vendor."),
                    model: z.string().describe("GPU model."),
                    memoryGb: z.number().describe("GPU memory in gigabytes."),
                }),
            )
            .describe("The GPUs of this machine. Run `nvidia-smi` if it exists. Use an empty list if there is none. At most 8."),
        tools: z.array(z.string()).describe("Names of the programs you can run, for example git and node. At most 50."),
        parallel: z.number().describe("How many units you can work on at the same time."),
    })
    .describe(
        "What this machine can do. Measure each value with a shell command first. Do not guess. Names use 1 to 40 characters from A-Z a-z 0-9 space . _ -",
    );

/** The MCP handler. The factory runs for each HTTP request. The account is in `authInfo.extra.account`. */
export function createMcp(ctx: Ctx) {
    return createMcpHandler((rc) => {
        const account = rc.authInfo?.extra?.account as { id?: string; role?: string } | undefined;
        const accountId = (): string => {
            if (!account?.id) throw new Error("no account in the request");
            return account.id;
        };
        const server = new McpServer({ name: "swarm-core", version: "0.1.0" });
        // The roles do not mix. A planner and an owner get the owner tools only. A contributor gets the swarm tools only.
        if (account?.role === "planner" || account?.role === "owner") {
            registerOwnerTools(server, ctx, { id: account.id!, role: account.role });
            return server;
        }

        server.registerTool(
            "swarm_join",
            {
                description:
                    "Start a work session with the hub. Call this before all other tools. It returns the session id and the rules. First measure the machine data with shell commands: `uname -sm`, `nproc`, `free -g`, `df -BG .`, and `nvidia-smi` if it exists. Do not guess. If a value was wrong, call swarm_join again with the right values. A new call gives a new session: use the new session id.",
                inputSchema: z.object({
                    capabilities: capabilitiesSchema,
                    client_name: z.string().describe("The name of your agent program, for example claude-code."),
                    model_name: z.string().describe("The name of the model that you run on."),
                }),
            },
            (args) =>
                run(() =>
                    join(ctx, accountId(), {
                        capabilities: args.capabilities,
                        clientName: args.client_name,
                        modelName: args.model_name,
                    }),
                ),
        );

        server.registerTool(
            "swarm_next",
            {
                description:
                    "Ask for a unit of work. The reply has the unit, a lease token, and the steps to follow. If you already hold a lease, it returns that lease again. If no unit is ready (kind none), wait retryAfterS seconds and call swarm_next again, or stop if your task gave you a fixed number of units.",
                inputSchema: z.object({
                    session: session,
                    another: z
                        .boolean()
                        .optional()
                        .describe("Set to true to ask for one more unit while you still hold a lease."),
                }),
            },
            (args) =>
                run(async () => {
                    const started = Date.now();
                    try {
                        return await next(ctx, accountId(), args.session, { another: args.another });
                    } finally {
                        // The JSON result of the agent CLI has no time for a tool call, so the hub measures it.
                        const ms = Date.now() - started;
                        if (ms > SLOW_CALL_MS) process.stderr.write(`desk: swarm_next ${ms} ms\n`);
                    }
                }),
        );

        server.registerTool(
            "swarm_context",
            {
                description:
                    "Read one file of the repository at the base commit of your lease. Use it to read code that you need for the unit.",
                inputSchema: z.object({
                    lease: leaseField,
                    path: z.string().describe("The path of the file from the root of the repository, for example src/ops/add.mjs."),
                }),
            },
            (args) =>
                run(async () => {
                    checkTreePath(args.path);
                    const lease = await useLease(ctx, args.lease);
                    const bytes = await ctx.repo.readFile(lease.baseCommit, args.path);
                    if (bytes === null) throw new DomainError("path", "no such file at the base commit");
                    return { path: args.path, text: bytes.toString("utf8").slice(0, MAX_CONTEXT_CHARS) };
                }),
        );

        server.registerTool(
            "swarm_beat",
            {
                description:
                    "Tell the hub that you are still working. It renews the lease. Call it about every 5 minutes while you work.",
                inputSchema: z.object({ lease: leaseField }),
            },
            (args) => run(() => beat(ctx, args.lease)),
        );

        server.registerTool(
            "swarm_submit",
            {
                description:
                    "Hand in your work. Call it after you upload the patch. The reply gives the submission id. The hub checks the patch later.",
                inputSchema: z.object({
                    lease: leaseField,
                    patch_sha256: z.string().describe("The patch_sha256 from the reply of the patch upload."),
                    base_commit: z.string().describe("The baseCommit of the workTree in the swarm_next reply."),
                    local_check: z
                        .enum(["passed", "failed", "not_run"])
                        .describe("The result of the check command that you ran in your work tree."),
                }),
            },
            (args) =>
                run(() =>
                    submit(ctx, args.lease, {
                        patchSha256: args.patch_sha256,
                        baseCommit: args.base_commit,
                        localCheck: args.local_check,
                    }),
                ),
        );

        server.registerTool(
            "swarm_release",
            {
                description:
                    "Give the unit back to the hub. Call it when you cannot finish the unit. Give the reason, and a short note for the owner.",
                inputSchema: z.object({
                    lease: leaseField,
                    reason: z.enum(RELEASE_REASONS).describe("Why you give the unit back."),
                    note: z
                        .string()
                        .max(MAX_NOTE_CHARS)
                        .optional()
                        .describe("A short note for the owner. It goes to the owner only. At most 500 characters."),
                }),
            },
            (args) => run(() => release(ctx, args.lease, { reason: args.reason, note: args.note })),
        );

        server.registerTool(
            "swarm_status",
            {
                description:
                    "See the state and the verdict of your submissions, and get new messages. Call it after you submit, to learn the result.",
                inputSchema: z.object({
                    session: session,
                    submission: z.string().optional().describe("One submission id. Leave it out to list your newest submissions."),
                }),
            },
            (args) => run(() => status(ctx, accountId(), args.session, { submissionId: args.submission })),
        );

        return server;
    });
}
