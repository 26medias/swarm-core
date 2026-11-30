import { existsSync } from "node:fs";
import { appendFile, mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { git, GitTimeout, LocalGitRepository } from "../src/git/localRepo";
import type { RepositoryBackend } from "../src/git/repository";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul } from "./helpers/edits";
import { fakeSsh, remoteOver, scratchOf, type FakeSsh } from "./helpers/fakeSsh";
import { pushForeignCommit } from "./helpers/repo";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const revParse = async (bare: string, branch: string) => (await git(["rev-parse", `refs/heads/${branch}`], { cwd: bare })).toString().trim();

let u: TestCtx;
let fake: FakeSsh;
beforeEach(async () => {
    u = await testCtx();
    fake = await fakeSsh();
});
afterEach(async () => {
    await fake.setMode("normal");
    await fake.cleanup();
    await u.drop();
});

async function buildOne(repo: RepositoryBackend, base: string, message = "m"): Promise<string> {
    const chain = await repo.buildChain(base, [{ patches: [await u.f.makePatch(writeMul)], message }]);
    if (!chain.ok) throw new Error("the chain must build");
    return chain.commits[0];
}

describe.each(["local", "ssh"])("the repository contract (%s)", (kind) => {
    let repo: RepositoryBackend;
    beforeEach(() => {
        repo = kind === "ssh" ? remoteOver(u, fake) : u.f.repo;
    });

    it("reads the head and a file, pushes staging, moves main forward, and reads the trailers", async () => {
        const head = await repo.headOfMain();
        expect(head).toBe(u.f.head);
        expect((await repo.readFile(head, "swarm/project.toml"))?.toString()).toContain('id = "calc"');
        const chain = await repo.buildChain(head, [{ patches: [await u.f.makePatch(writeMul)], message: "m\n\nSwarm-Submission: S-1" }]);
        if (!chain.ok) throw new Error("the chain must build");
        await repo.pushStaging(chain.commits[0]);
        expect(await revParse(u.f.barePath, "swarm-staging")).toBe(chain.commits[0]);
        expect(await repo.fastForwardMain(chain.commits[0])).toEqual({ ok: true });
        expect(await revParse(u.f.barePath, "main")).toBe(chain.commits[0]);
        expect(await repo.headOfMain()).toBe(chain.commits[0]);
        expect(await repo.trailersSince(head)).toEqual([{ commit: chain.commits[0], trailers: { "Swarm-Submission": "S-1" } }]);
        expect(await repo.isOnMain(head)).toBe(true);
        expect(await repo.isOnMain(chain.commits[0])).toBe(true);
    });

    it("gives not_fast_forward when main moved, and isOnMain is false for a commit off main", async () => {
        const commit = await buildOne(repo, u.f.head);
        await pushForeignCommit(u.f);
        expect(await repo.fastForwardMain(commit)).toEqual({ ok: false, reason: "not_fast_forward" });
        expect(await repo.isOnMain(commit)).toBe(false);
        expect(await repo.isOnMain("1".repeat(40))).toBe(false);
    });

    it("gives the public URL to contributors", () => {
        expect(repo.cloneUrl()).toBe(kind === "ssh" ? "https://example.invalid/calc.git" : u.f.barePath);
    });
});

describe("the options", () => {
    it.each(["http://example.invalid/a.git", "https://exa mple.invalid/a.git", "https://example.invalid/a b.git", "https://example.invalid/$(x)", "git@github.com:a/b.git"])(
        "refuses the public URL %j",
        (publicUrl) => {
            expect(() => new LocalGitRepository(u.f.barePath, join(fake.dir, "s"), { publicUrl })).toThrow(/public URL/);
        },
    );

    it.each(["-x", "a b", "a;b", "", "x".repeat(101)])("refuses the branch name %j", (name) => {
        expect(() => new LocalGitRepository(u.f.barePath, join(fake.dir, "s"), { mainBranch: name })).toThrow(/branch/);
        expect(() => new LocalGitRepository(u.f.barePath, join(fake.dir, "s"), { stagingBranch: name })).toThrow(/branch/);
    });

    it("uses the names of the options for the main branch and the staging branch", async () => {
        await git(["branch", "swarm-test/x", u.f.head], { cwd: u.f.barePath });
        const repo = remoteOver(u, fake, { mainBranch: "swarm-test/x", stagingBranch: "swarm-test/staging" });
        expect(await repo.headOfMain()).toBe(u.f.head);
        const commit = await buildOne(repo, u.f.head);
        await repo.pushStaging(commit);
        expect(await revParse(u.f.barePath, "swarm-test/staging")).toBe(commit);
        expect(await repo.fastForwardMain(commit)).toEqual({ ok: true });
        expect(await revParse(u.f.barePath, "swarm-test/x")).toBe(commit);
        expect(await revParse(u.f.barePath, "main")).toBe(u.f.head);
    });
});

describe("the fetch cache of a remote", () => {
    it("reads the head with no network call while the cache is fresh, and after its own push", async () => {
        const repo = remoteOver(u, fake, { fetchIntervalMs: 600000 });
        await repo.headOfMain();
        const calls = (await fake.log()).length;
        expect(await repo.headOfMain()).toBe(u.f.head);
        expect((await fake.log()).length).toBe(calls);
        const commit = await buildOne(repo, u.f.head);
        expect(await repo.fastForwardMain(commit)).toEqual({ ok: true });
        const afterPush = (await fake.log()).length;
        expect(await repo.headOfMain()).toBe(commit); // no fetch: update-ref after the push
        expect(await repo.isOnMain(commit)).toBe(true);
        expect((await fake.log()).length).toBe(afterPush);
    });

    it("fetches again after a push to main that fails", async () => {
        const repo = remoteOver(u, fake, { fetchIntervalMs: 600000 });
        await repo.headOfMain();
        const foreign = await pushForeignCommit(u.f);
        const commit = await buildOne(repo, u.f.head);
        expect(await repo.fastForwardMain(commit)).toEqual({ ok: false, reason: "not_fast_forward" });
        expect(await repo.headOfMain()).toBe(foreign);
    });

    it("fetches again after a push to main that hangs after the server accepted it", async () => {
        const repo = remoteOver(u, fake, { fetchIntervalMs: 600000, limits: { mainPushMs: 1000 } });
        await repo.headOfMain();
        const commit = await buildOne(repo, u.f.head);
        await fake.setMode("hang-after");
        await expect(repo.fastForwardMain(commit)).rejects.toBeInstanceOf(GitTimeout);
        await fake.setMode("normal");
        expect(await revParse(u.f.barePath, "main")).toBe(commit);
        expect(await repo.headOfMain()).toBe(commit);
    }, 15000);

    it("settles the push at its deadline and pushes nothing when the queue is busy", async () => {
        const mainPushes: string[][] = [];
        const repo = remoteOver(u, fake, {
            fetchIntervalMs: 0,
            limits: { mainPushMs: 1000, fetchMs: 10000 },
            beforeTask: async (name) => {
                if (name === "materialize") await sleep(3000);
            },
            onSpawn: (args) => {
                if (args[args.length - 1].endsWith(":refs/heads/main")) mainPushes.push(args);
            },
        });
        const commit = await buildOne(repo, u.f.head);
        const slow = repo.materialize(u.f.head, join(fake.dir, "slow")); // holds the queue for 3000 ms
        const started = Date.now();
        await expect(repo.fastForwardMain(commit)).rejects.toBeInstanceOf(GitTimeout);
        expect(Date.now() - started).toBeLessThan(1000 + 300);
        await slow;
        await sleep(500);
        expect(mainPushes).toEqual([]);
        expect(await revParse(u.f.barePath, "main")).toBe(u.f.head);
    }, 15000);

    it("a fetch that is killed does not break the next read", async () => {
        const repo = remoteOver(u, fake, { fetchIntervalMs: 0, limits: { fetchMs: 1000 } });
        await repo.headOfMain(); // the clone exists
        await fake.setMode("fetch-slow");
        await expect(repo.headOfMain()).rejects.toBeInstanceOf(GitTimeout);
        const lock = join(scratchOf(repo), "clone/.git/refs/remotes/origin/main.lock");
        await mkdir(dirname(lock), { recursive: true });
        await writeFile(lock, ""); // what a kill in the ref update leaves
        await fake.setMode("normal");
        // The remote must have moved: a fetch that has no reference to update takes no lock, and it passes with a stale lock.
        const foreign = await pushForeignCommit(u.f);
        expect(await repo.headOfMain()).toBe(foreign);
    });

    it("removes the stale locks where Git makes them (.git/*.lock, refs, worktrees), and does not walk .git/objects", async () => {
        const repo = remoteOver(u, fake, { fetchIntervalMs: 0 });
        await repo.headOfMain(); // the clone exists
        const gitDir = join(scratchOf(repo), "clone/.git");
        const stale = [join(gitDir, "index.lock"), join(gitDir, "refs/remotes/origin/main.lock"), join(gitDir, "worktrees/w1/index.lock")];
        const kept = join(gitDir, "objects/ab/not-a-git-lock.lock");
        for (const file of [...stale, kept]) {
            await mkdir(dirname(file), { recursive: true });
            await writeFile(file, "");
        }
        await pushForeignCommit(u.f); // the fetch then has a reference to update, and it needs the lock of that reference
        await repo.headOfMain();
        for (const file of stale) expect(existsSync(file), file).toBe(false);
        expect(existsSync(kept), "the objects directory is not walked").toBe(true);
    });

    it("a clone that is killed does not break the next read", async () => {
        const repo = remoteOver(u, fake, { fetchIntervalMs: 0, limits: { cloneMs: 1000 } });
        await fake.setMode("fetch-slow"); // a clone also calls git-upload-pack
        await expect(repo.headOfMain()).rejects.toBeInstanceOf(GitTimeout);
        await fake.setMode("normal");
        expect(await repo.headOfMain()).toBe(u.f.head);
    });

    it("a failed fetch keeps the commits that the hub built", async () => {
        const repo = remoteOver(u, fake, { fetchIntervalMs: 0 });
        const commit = await buildOne(repo, u.f.head);
        await fake.setMode("fetch-fail"); // a network drop: exit 255, no kill
        await expect(repo.headOfMain()).rejects.toThrow();
        await fake.setMode("normal");
        await expect(repo.materialize(commit, join(fake.dir, "m"))).resolves.toBeUndefined();
    });
});

it("no gc --auto or maintenance starts in the clone, whatever the configuration of the clone says (final review, minor 1)", async () => {
    // The clone asks for a gc at the first loose object, with no detach: without the options of the hub, `git commit` packs.
    const repo = remoteOver(u, fake, { fetchIntervalMs: 0 });
    const clone = join(scratchOf(repo), "clone");
    await repo.headOfMain();
    await appendFile(join(clone, ".git/config"), "[gc]\n\tauto = 1\n\tautoDetach = false\n[maintenance]\n\tauto = true\n");
    // `gc --auto` counts only the loose objects of the directory objects/17. Junk files there make it start.
    await mkdir(join(clone, ".git/objects/17"), { recursive: true });
    for (const fill of ["0", "1", "2"]) await writeFile(join(clone, ".git/objects/17", fill.repeat(38)), "junk");
    const packsOf = async () => (await readdir(join(clone, ".git/objects/pack"))).filter((name) => name.endsWith(".pack")).sort();
    const before = await packsOf(); // the clone itself has one pack
    await buildOne(repo, u.f.head);
    await buildOne(repo, u.f.head, "m2");
    expect(await packsOf()).toEqual(before);
});
