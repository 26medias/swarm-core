// The command line of the hub, run as real processes on the schema of the test context.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { LocalProcessChecker } from "../src/check/localChecker";
import { buildCtx } from "../src/config";
import { git } from "../src/git/localRepo";
import { hubEnv, killAll, startCli, stopCli } from "./helpers/cli";
import { testCtx, type TestCtx } from "./helpers/ctx";

let t: TestCtx;
beforeEach(async () => { t = await testCtx(); });
afterEach(async () => {
    await killAll();
    await t.drop();
});

const lockOf = (env: Record<string, string>) => path.join(env.SWARM_DATA_DIR, "hub.lock");

/** Opens a TCP connection to `host:port`. Gives "connected", or the code of the error. */
function tryConnect(host: string, port: number): Promise<string> {
    return new Promise((resolve) => {
        const socket = net.connect({ host, port }, () => { socket.destroy(); resolve("connected"); });
        socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
    });
}

it("refuses a second serve with the same data directory, and changes nothing (I3)", async () => {
    const env = await hubEnv(t);
    const first = startCli(["serve"], env);
    const port = await first.ready;
    expect(port, first.stderr()).not.toBeNull();
    expect((await readFile(lockOf(env), "utf8")).trim()).toBe(String(first.child.pid));
    const sentinel = path.join(env.SWARM_DATA_DIR, "scratch-hub", "sentinel-of-the-test");
    await writeFile(sentinel, "the scratch clone of the first hub");

    const second = startCli(["serve"], env);
    expect(await second.ready, "the second hub must not start").toBeNull();
    expect(await second.exited).toBe(1);
    expect(second.stderr()).toContain(`another hub (pid ${first.child.pid}) holds the lock ${lockOf(env)}`);
    expect(existsSync(sentinel), "the scratch clone of the first hub stays").toBe(true);
    expect((await readFile(lockOf(env), "utf8")).trim()).toBe(String(first.child.pid));
    expect(await (await fetch(`http://127.0.0.1:${port}/healthz`)).text()).toBe("ok");

    expect(await stopCli(first)).toBe(0);
    expect(existsSync(lockOf(env)), "a clean stop removes the lock").toBe(false);
}, 120000);

it("takes over a lock whose process is gone (I3)", async () => {
    const env = await hubEnv(t);
    const gone = spawnSync(process.execPath, ["-e", "0"]).pid;
    await mkdir(env.SWARM_DATA_DIR, { recursive: true });
    await writeFile(lockOf(env), `${gone}\n`);
    const hub = startCli(["serve"], env);
    expect(await hub.ready, hub.stderr()).not.toBeNull();
    expect((await readFile(lockOf(env), "utf8")).trim()).toBe(String(hub.child.pid));
    expect(await stopCli(hub)).toBe(0);
    expect(existsSync(lockOf(env))).toBe(false);
}, 120000);

it("removes scratch-cli-<pid> when the context cannot be built (m2)", async () => {
    // A repository with no manifest: buildCtx fails when it reads the manifest at the head of main.
    const root = await mkdtemp(path.join(t.ctx.config.dataDir, "no-manifest-"));
    await git(["init", "--quiet", "-b", "main", path.join(root, "source")]);
    await writeFile(path.join(root, "source", "README"), "no manifest\n");
    await git(["add", "README"], { cwd: path.join(root, "source") });
    await git(["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "--quiet", "-m", "x"], { cwd: path.join(root, "source") });
    await git(["clone", "--quiet", "--bare", path.join(root, "source"), path.join(root, "bare.git")]);
    const env = await hubEnv(t, { SWARM_REPO: path.join(root, "bare.git") });
    const run = startCli(["rebuild"], env);
    expect(await run.exited).toBe(1);
    expect(run.stderr()).toContain("error:");
    const left = (await readdir(env.SWARM_DATA_DIR)).filter((name) => name.startsWith("scratch-cli-"));
    expect(left).toEqual([]);
    await rm(root, { recursive: true, force: true });
}, 120000);

it("serve listens on 127.0.0.1 only, and warns for the sandbox none (I6, W25, W29)", async () => {
    const env = await hubEnv(t);
    const hub = startCli(["serve"], env);
    const port = await hub.ready;
    expect(port, hub.stderr()).not.toBeNull();
    expect(hub.stderr()).toContain("WARNING: checks run with no sandbox (SWARM_CHECK_SANDBOX=none).");
    expect(await tryConnect("127.0.0.1", port!)).toBe("connected");
    // A socket bound to 127.0.0.1 refuses a connection to another loopback address. A socket bound to all
    // interfaces accepts it.
    expect(await tryConnect("127.0.0.2", port!)).toBe("ECONNREFUSED");
    expect(await stopCli(hub)).toBe(0);
}, 120000);

it("buildCtx gives the checker the sandbox of SWARM_CHECK_SANDBOX (I6, W28)", async () => {
    const env = await hubEnv(t);
    const cases: [string | undefined, string][] = [[undefined, "docker"], ["docker", "docker"], ["none", "none"]];
    for (const [value, expected] of cases) {
        const { SWARM_CHECK_SANDBOX: _drop, ...rest } = env;
        const ctx = await buildCtx(value === undefined ? rest : { ...rest, SWARM_CHECK_SANDBOX: value }, "scratch-buildctx-test");
        try {
            expect((ctx.checker as LocalProcessChecker).sandbox, String(value)).toBe(expected);
        } finally {
            await ctx.db.end();
            await rm(path.join(env.SWARM_DATA_DIR, "scratch-buildctx-test"), { recursive: true, force: true });
        }
    }
}, 60000);
