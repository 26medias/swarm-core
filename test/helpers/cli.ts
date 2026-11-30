import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TestCtx } from "./ctx";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI = path.join(ROOT, "src", "cli.ts");
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://swarm:swarm@127.0.0.1:54329/swarm";
/** The time that a test waits for a hub process to start or to stop. A slow machine needs it all. */
const WAIT_MS = 60000;

/** The children that `startCli` started. `killAll` kills each one that is still alive. */
const children = new Set<ChildProcess>();

/**
 * The environment of a real hub process on the schema of the test context, with its own data directory
 * `<dataDir of the test>/hub-data`, the port 0 (a free port), and the sandbox `none`.
 */
export async function hubEnv(t: TestCtx, over: Record<string, string> = {}): Promise<Record<string, string>> {
    const schema = (await t.ctx.db.query("SELECT current_schema() AS name")).rows[0].name as string;
    const separator = DATABASE_URL.includes("?") ? "&" : "?";
    return {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        DATABASE_URL: `${DATABASE_URL}${separator}options=${encodeURIComponent(`-c search_path=${schema}`)}`,
        SWARM_SECRET: t.ctx.config.secret,
        SWARM_REPO: t.f.barePath,
        SWARM_DATA_DIR: path.join(t.ctx.config.dataDir, "hub-data"),
        PORT: "0",
        SWARM_CHECK_SANDBOX: "none",
        ...over,
    };
}

export interface CliProcess {
    child: ChildProcess;
    stdout(): string;
    stderr(): string;
    /** The port when the hub writes its line "listening on", or null when the process ends first. */
    ready: Promise<number | null>;
    /** The exit code (null for a signal). */
    exited: Promise<number | null>;
}

/** Starts `tsx src/cli.ts <args>` as a separate process. */
export function startCli(args: string[], env: Record<string, string>): CliProcess {
    const child = spawn(process.execPath, ["--import", "tsx", CLI, ...args], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    children.add(child);
    let out = "";
    let err = "";
    child.stdout!.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    child.stderr!.on("data", (chunk: Buffer) => { err += chunk.toString("utf8"); });
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => { children.delete(child); resolve(code); }));
    const ready = new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`the hub did not start in ${WAIT_MS} ms:\n${out}\n${err}`)), WAIT_MS);
        const look = () => {
            const found = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
            if (found) {
                clearTimeout(timer);
                resolve(Number(found[1]));
            }
        };
        child.stdout!.on("data", look);
        void exited.then(() => { clearTimeout(timer); resolve(null); });
    });
    return { child, stdout: () => out, stderr: () => err, ready, exited };
}

/** Sends a signal and waits for the exit code. */
export async function stopCli(p: CliProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<number | null> {
    p.child.kill(signal);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("the hub did not stop")), WAIT_MS); });
    try {
        return await Promise.race([p.exited, late]);
    } finally {
        clearTimeout(timer);
    }
}

/** Kills each child of `startCli` that is still alive. A test calls it in `afterEach`. */
export async function killAll(): Promise<void> {
    const alive = [...children];
    for (const child of alive) child.kill("SIGKILL");
    await Promise.all(alive.map((child) => new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve(null) : child.once("exit", resolve)))));
}
