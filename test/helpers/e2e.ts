import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Client } from "@modelcontextprotocol/client";
import type pg from "pg";
import { processNextSubmission, type IntakeResult } from "../../src/intake";
import { landNext } from "../../src/lander";
import type { LeaseView } from "../../src/desk";
import { PROJECTION_TABLES } from "../../src/ledger";
import { testCtx, type TestCtx } from "./ctx";
import { EDITS } from "./edits";
import { joinInput } from "./scenario";
import { call, startTestServer } from "./wire";

const run = promisify(execFile);
/** The work directories of `followSteps`. `Hub.close` removes them. */
const workDirs = new Set<string>();

export interface Hub {
    t: TestCtx;
    url: string;
    /** Stops the server, then drops the schema and the temporary directories. */
    close(): Promise<void>;
}

/** A test context with a real HTTP server. A test calls `workerTick` by hand. */
export async function startHub(): Promise<Hub> {
    const t = await testCtx();
    try {
        const server = await startTestServer(t.ctx);
        return {
            t,
            url: server.url,
            async close() {
                try {
                    await server.close();
                } finally {
                    for (const dir of workDirs) await rm(dir, { recursive: true, force: true });
                    workDirs.clear();
                    await t.drop();
                }
            },
        };
    } catch (error) {
        await t.drop();
        throw error;
    }
}

/** Runs one step line with `bash -c`. A failure of the line is an error, unless `allowFailure` is set. */
async function bash(line: string, cwd: string, allowFailure = false): Promise<string> {
    try {
        return (await run("bash", ["-c", line], { cwd, maxBuffer: 16 * 1024 * 1024 })).stdout;
    } catch (error) {
        if (allowFailure) return "";
        const e = error as { stderr?: string; message: string };
        throw new Error(`step failed: ${line}\n${e.stderr ?? e.message}`);
    }
}

/** The work directory that line 1 clones into and enters (`<unit id>-<lease seq>`). */
function workDirOf(line1: string): string {
    const found = /^git clone \S+ (\S+) && cd (\S+) && /.exec(line1);
    if (!found || found[1] !== found[2]) throw new Error(`line 1 has no clone directory: ${line1}`);
    return found[1];
}

/**
 * Does the steps of a `swarm_next` reply as an agent does, with the exact text of lines 1, 2, 4, 6, and 7.
 * `edit` plays step 5. A failed local check (line 6) is not an error: the agent still has the verdict file.
 * The agent works in `<dir>/<the directory of line 1>`. `dir` is a new temporary directory, or the `parent`
 * that the caller gives: an agent that takes a second unit keeps its parent directory.
 */
export async function followSteps(
    n: { unit: { id: string }; lease: unknown; workTree: { steps: string[] } },
    edit: (workDir: string) => Promise<void>,
    parent?: string,
): Promise<{ dir: string; work: string; head: string; localVerdict: any; patchSha256: string }> {
    const steps = n.workTree.steps;
    const dir = parent ?? (await mkdtemp(path.join(tmpdir(), "swarm-e2e-")));
    workDirs.add(dir);
    const work = path.join(dir, workDirOf(steps[0]));
    try {
        await bash(steps[0], dir);
        await bash(steps[1], work);
        const hasBundle = steps[3] !== "skip";
        if (hasBundle) await bash(steps[3], work);
        const head = (await bash(hasBundle ? "git rev-parse HEAD~1" : "git rev-parse HEAD", work)).trim();
        await mkdir(path.join(work, ".swarm"), { recursive: true });
        await writeFile(path.join(work, ".swarm/lease.json"), JSON.stringify(n.lease));
        await edit(work);
        await bash(steps[5], work, true);
        const localVerdict = JSON.parse(await readFile(path.join(work, ".swarm/verdict.json"), "utf8"));
        const upload = JSON.parse(await bash(steps[6], work));
        return { dir, work, head, localVerdict, patchSha256: upload.patch_sha256 };
    } catch (error) {
        await rm(parent === undefined ? dir : work, { recursive: true, force: true });
        throw error;
    }
}

/** `swarm_join`, `swarm_next`, `followSteps`, `swarm_submit`. Cleans up the work directory. */
export async function workOn(
    hub: Hub,
    client: Client,
    edit: (workDir: string) => Promise<void>,
): Promise<{ session: string; submission: string }> {
    const joined = await call(client, "swarm_join", {
        capabilities: joinInput.capabilities,
        client_name: joinInput.clientName,
        model_name: joinInput.modelName,
    });
    const n = await call(client, "swarm_next", { session: joined.session });
    const work = await followSteps(n, edit);
    try {
        const passed = work.localVerdict.tests.every((x: { outcome: string }) => x.outcome === "passed");
        const submitted = await call(client, "swarm_submit", {
            lease: n.lease.token,
            patch_sha256: work.patchSha256,
            base_commit: n.workTree.baseCommit,
            local_check: passed ? "passed" : "failed",
        });
        return { session: joined.session, submission: submitted.submission };
    } finally {
        await rm(work.dir, { recursive: true, force: true });
    }
}

/** The rows of each projection table, in primary-key order. */
export async function dumpProjections(db: pg.Pool): Promise<Record<string, unknown[]>> {
    const rows: Record<string, unknown[]> = {};
    for (const table of PROJECTION_TABLES) rows[table] = (await db.query(`SELECT * FROM ${table} ORDER BY 1`)).rows;
    return rows;
}

/** `processNextSubmission` until a result is `idle` or `stopped`, 50 calls at most. Returns each result, the last one included. */
export async function drain(t: TestCtx): Promise<IntakeResult[]> {
    const results: IntakeResult[] = [];
    for (let i = 0; i < 50; i++) {
        const result = await processNextSubmission(t.ctx);
        results.push(result);
        if (result.kind === "idle" || result.kind === "stopped") break;
    }
    return results;
}

/**
 * `swarm_join`, `swarm_next`, a PUT of the bytes to the upload URL with the lease token, `swarm_submit`.
 * It runs no project code: the agent does no local check, and the bytes are not checked here.
 */
export async function submitBytes(
    hub: Hub,
    client: Client,
    bytes: Buffer,
): Promise<{ session: string; submission: string; lease: LeaseView }> {
    const joined = await call(client, "swarm_join", {
        capabilities: joinInput.capabilities,
        client_name: joinInput.clientName,
        model_name: joinInput.modelName,
    });
    const n = await call(client, "swarm_next", { session: joined.session });
    const put = await fetch(n.workTree.uploadUrl, {
        method: "PUT",
        body: new Uint8Array(bytes),
        headers: { authorization: `Bearer ${n.lease.token}` },
    });
    if (!put.ok) throw new Error(`upload failed: ${put.status} ${await put.text()}`);
    const { patch_sha256 } = (await put.json()) as { patch_sha256: string };
    const submitted = await call(client, "swarm_submit", {
        lease: n.lease.token,
        patch_sha256,
        base_commit: n.workTree.baseCommit,
        local_check: "passed",
    });
    return { session: joined.session, submission: submitted.submission, lease: n.lease };
}

/**
 * `makePatchAt` the head of `main`, a PUT to `/v1/owner/patches` with the owner token, `owner_change`, then
 * `landNext`. Throws unless the result is a landed change. Returns the change id.
 */
export async function ownerChangeViaMcp(
    hub: Hub,
    owner: Client,
    edit: (dir: string) => Promise<void>,
    title: string,
): Promise<string> {
    const { ctx, f } = hub.t;
    const base = await ctx.repo.headOfMain();
    const patch = await f.makePatchAt(base, edit);
    const put = await fetch(`${hub.url}/v1/owner/patches`, {
        method: "PUT",
        body: new Uint8Array(patch),
        headers: { authorization: `Bearer ${hub.t.owner.token}` },
    });
    if (!put.ok) throw new Error(`owner upload failed: ${put.status} ${await put.text()}`);
    const { patch_sha256 } = (await put.json()) as { patch_sha256: string };
    const { change } = await call(owner, "owner_change", { patch_sha256, base_commit: base, title });
    const result = await landNext(ctx);
    if (result.kind !== "change" || result.change !== change || result.result !== "landed") {
        throw new Error(`expected a landed change ${change}, got ${JSON.stringify(result)}`);
    }
    return change;
}

/**
 * Runs `test/helpers/agentProcess.ts` as a second OS process. The process talks to the hub only over HTTP and
 * MCP. The last line of its standard output is the JSON result.
 */
export async function runAgentProcess(
    url: string,
    token: string,
    edit: keyof typeof EDITS,
): Promise<{ session: string; unit: string; lease: string; submission: string }> {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const { stdout } = await run(
        path.join(root, "node_modules/.bin/tsx"),
        ["test/helpers/agentProcess.ts", url, token, edit],
        { cwd: root, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
    );
    const lines = stdout.trim().split("\n");
    return JSON.parse(lines[lines.length - 1]);
}
