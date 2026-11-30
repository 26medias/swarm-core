import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { git, GitTimeout, networkEnv, runGit, sshCommand } from "../src/git/localRepo";
import { fakeSsh, type FakeSsh } from "./helpers/fakeSsh";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (buffer: Buffer) => buffer.toString("utf8").trim();

let fake: FakeSsh;
let root: string;
let bare: string;
let clone: string;
let first: string;
let next: string;
let env: Record<string, string>;
/** The process group of each timed git process of a test. A test that fails to kill a group must not leave it behind. */
let groups: number[];

const revParse = async (repo: string, branch: string) => text(await git(["rev-parse", `refs/heads/${branch}`], { cwd: repo }));

/** True while a process of the group `pgid` exists. The kill needs a moment to reap the processes. */
async function groupAlive(pgid: number): Promise<boolean> {
    for (let attempt = 0; attempt < 20; attempt++) {
        try {
            process.kill(-pgid, 0);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
            throw error;
        }
        await sleep(50);
    }
    return true;
}

/** Runs git with a time limit and records the process group of the child. */
const timed = (args: string[], timeoutMs: number, cwd?: string) =>
    git(args, { cwd, env, timeoutMs, onSpawn: (pid) => groups.push(pid) });

beforeEach(async () => {
    fake = await fakeSsh();
    groups = [];
    root = await mkdtemp(join(tmpdir(), "swarm-gitnet-"));
    const source = join(root, "source");
    bare = join(root, "bare.git");
    clone = join(root, "clone");
    await git(["init", "--quiet", "-b", "main", source]);
    await git(["commit", "--quiet", "--allow-empty", "-m", "first"], { cwd: source });
    await git(["clone", "--quiet", "--bare", source, bare]);
    await git(["clone", "--quiet", bare, clone]);
    await git(["commit", "--quiet", "--allow-empty", "-m", "next"], { cwd: clone });
    first = await revParse(bare, "main");
    next = text(await git(["rev-parse", "HEAD"], { cwd: clone }));
    env = networkEnv({ keyPath: fake.keyPath, knownHostsPath: fake.knownHostsPath, program: fake.program });
});

afterEach(async () => {
    for (const pgid of groups) {
        try {
            process.kill(-pgid, "SIGKILL");
        } catch {
            // The group is gone, as it must be.
        }
    }
    await fake.cleanup();
    await rm(root, { recursive: true, force: true });
});

it("passes the key, the pinned host keys, and batch mode to ssh", async () => {
    expect(env).toMatchObject({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
    await git(["clone", "--quiet", `ssh://fake${bare}`, join(fake.dir, "c1")], { env, timeoutMs: 10000 });
    const line = (await fake.log())[0];
    for (const part of [
        "-F /dev/null",
        `-i ${fake.keyPath}`,
        "IdentitiesOnly=yes",
        "IdentityAgent=none",
        "BatchMode=yes",
        "StrictHostKeyChecking=yes",
        `UserKnownHostsFile=${fake.knownHostsPath}`,
        "GlobalKnownHostsFile=/dev/null",
    ]) {
        expect(line).toContain(part);
    }
    expect(line).not.toContain(fake.marker);
});

it.each(["/tmp/a b", "/tmp/a;b", "/tmp/$(x)", "-oProxyCommand=x", "relative/key"])("refuses the path %j for ssh", (bad) => {
    expect(() => sshCommand({ keyPath: bad, knownHostsPath: fake.knownHostsPath })).toThrow(/path/);
    expect(() => sshCommand({ keyPath: fake.keyPath, knownHostsPath: bad })).toThrow(/path/);
    expect(() => sshCommand({ keyPath: fake.keyPath, knownHostsPath: fake.knownHostsPath, program: bad })).toThrow(/path/);
});

it("kills a push that hangs before the server, in the time limit, and the remote does not move", async () => {
    await fake.setMode("hang-before");
    const started = Date.now();
    await expect(timed(["push", "--porcelain", `ssh://fake${bare}`, `${next}:refs/heads/main`], 2000, clone)).rejects.toBeInstanceOf(GitTimeout);
    expect(Date.now() - started).toBeLessThan(3500);
    expect(await revParse(bare, "main")).toBe(first);
    expect(groups).toHaveLength(1);
    expect(await groupAlive(groups[0])).toBe(false);
});

it("kills a push that hangs after the server accepted it, and the remote moved", async () => {
    await fake.setMode("hang-after");
    await expect(timed(["push", "--porcelain", `ssh://fake${bare}`, `${next}:refs/heads/main`], 2000, clone)).rejects.toBeInstanceOf(GitTimeout);
    expect(await revParse(bare, "main")).toBe(next);
    expect(groups).toHaveLength(1);
    expect(await groupAlive(groups[0])).toBe(false);
});

it("a timeout error carries the operation and the limit, and no URL, no path, and no output", async () => {
    await fake.setMode("hang-before");
    const error = await timed(["push", "--porcelain", `ssh://fake${bare}`, `${next}:refs/heads/main`], 500, clone).catch((e) => e);
    expect(error).toBeInstanceOf(GitTimeout);
    expect(error.message).toBe("git push: no result in 500 ms");
    expect(error).toMatchObject({ operation: "push", limitMs: 500 });
});

it("a command that ends in time resolves, and its timer does not fire later", async () => {
    const kill = vi.spyOn(process, "kill");
    try {
        const result = await runGit(["--version"], { timeoutMs: 500 });
        expect(result.code).toBe(0);
        expect(result.stdout.toString()).toContain("git version");
        await sleep(1000);
        expect(kill).not.toHaveBeenCalled();
    } finally {
        kill.mockRestore();
    }
});

it("a timed command that exits with a code gives the code and the output, as an untimed one does", async () => {
    const result = await runGit(["rev-parse", "--verify", "refs/heads/nope"], { cwd: bare, timeoutMs: 5000 });
    const plain = await runGit(["rev-parse", "--verify", "refs/heads/nope"], { cwd: bare });
    expect(result.code).toBe(128);
    expect(result.code).toBe(plain.code);
    expect(result.stderr.toString()).toBe(plain.stderr.toString());
});

it("writes the input of a timed command to its standard input", async () => {
    const blob = text((await runGit(["hash-object", "-w", "--stdin"], { cwd: bare, input: "hello\n", timeoutMs: 5000 })).stdout);
    expect(blob).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
});
