// The command line of the hub, run as real processes on the schema of the test context.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { LocalProcessChecker } from "../src/check/localChecker";
import { authenticate } from "../src/accounts";
import { runCli } from "../src/cli";
import { buildCtx, hubIdOf } from "../src/config";
import { git } from "../src/git/localRepo";
import { hubEnv, killAll, startCli, stopCli } from "./helpers/cli";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { submitPatch } from "./helpers/scenario";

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

it("serve removes the temporary upload files of an earlier run at the start, and keeps the blobs", async () => {
    const env = await hubEnv(t);
    const store = path.join(env.SWARM_DATA_DIR, "patches");
    await mkdir(store, { recursive: true });
    const blob = "a".repeat(64);
    await writeFile(path.join(store, ".tmp-0000"), "half of an upload");
    await writeFile(path.join(store, ".tmp-1111"), "another half");
    await writeFile(path.join(store, blob), "a stored patch");
    const hub = startCli(["serve"], env);
    expect(await hub.ready, hub.stderr()).not.toBeNull();
    expect((await readdir(store)).sort()).toEqual([blob]);
    expect(hub.stdout()).toContain("removed 2 temporary upload files");
    expect(await stopCli(hub)).toBe(0);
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

it("serve removes the check containers of its own hub at the start, and not those of another hub (I5 b)", async () => {
    const env = await hubEnv(t, { SWARM_CHECK_SANDBOX: "docker" });
    // The hub id: a hash of the absolute data directory and the database URL (no secret in a label).
    const hubId = createHash("sha256").update(`${path.resolve(env.SWARM_DATA_DIR)}\n${env.DATABASE_URL}`).digest("hex").slice(0, 16);
    const tag = Math.floor(Math.random() * 1e9).toString(16);
    const mine = `swarm-test-mine-${tag}`, other = `swarm-test-other-${tag}`;
    const start = (name: string, hub: string) => spawnSync("docker", ["run", "-d", "--rm", "--network", "none", "--name", name,
        "--label", "swarm-core.check=1", "--label", `swarm-core.hub=${hub}`, "node:24-slim", "sleep", "600"], { encoding: "utf8" });
    const exists = (name: string) => spawnSync("docker", ["ps", "-aq", "--filter", `name=^${name}$`], { encoding: "utf8" }).stdout.trim() !== "";
    try {
        expect(start(mine, hubId).status).toBe(0);
        expect(start(other, `other-${hubId}`).status).toBe(0);
        const hub = startCli(["serve"], env);
        expect(await hub.ready, hub.stderr()).not.toBeNull();
        expect(exists(mine), "the container of this hub is removed").toBe(false);
        expect(exists(other), "the container of another hub stays").toBe(true);
        expect(hub.stderr()).not.toContain("WARNING");
        expect(await stopCli(hub)).toBe(0);
    } finally {
        spawnSync("docker", ["rm", "-f", mine, other]);
    }
}, 120000);

it("serve kills the running check container at SIGTERM, and the submission goes back to queued (I5 c)", async () => {
    // The hub uses the patch store of the test context, so it finds the patch and the bundle.
    const env = await hubEnv(t, { SWARM_CHECK_SANDBOX: "docker", SWARM_DATA_DIR: t.ctx.config.dataDir });
    const hubId = hubIdOf(env.SWARM_DATA_DIR, env.DATABASE_URL);
    await t.postFixtureUnits();
    // mul never returns, so the check runs until its time limit (timeout_s = 120 in the fixture manifest).
    const hang = async (dir: string) => { await writeFile(path.join(dir, "src/ops/mul.mjs"), "export default () => { for (;;) {} };\n"); };
    const s = await submitPatch(t, t.ann, await t.f.makePatch(hang));
    const ids = () => spawnSync("docker", ["ps", "-aq", "--filter", "label=swarm-core.check=1", "--filter", `label=swarm-core.hub=${hubId}`], { encoding: "utf8" })
        .stdout.split("\n").filter((x) => x !== "");
    const hub = startCli(["serve"], env);
    try {
        expect(await hub.ready, hub.stderr()).not.toBeNull();
        const until = Date.now() + 60000;
        while (ids().length === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
        expect(ids(), "the check container runs").toHaveLength(1);
        // With no kill, the stop waits for the time limit of the check (120 s), and stopCli fails after 60 s.
        expect(await stopCli(hub)).toBe(0);
        expect(ids(), "no check container stays").toEqual([]);
        const row = (await t.ctx.db.query("SELECT state, fault_count FROM submissions WHERE id = $1", [s.submission])).rows[0];
        expect(row).toEqual({ state: "queued", fault_count: 0 });
    } finally {
        for (const id of ids()) spawnSync("docker", ["rm", "-f", id]);
    }
}, 180000);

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

it("account:create prints the token as the last line, and the token works (W26)", async () => {
    const output = await runCli(["account:create", "--handle", "dan"], t.ctx);
    const token = output.split("\n").pop()!;
    expect((await authenticate(t.ctx, token))?.handle).toBe("dan");
});
