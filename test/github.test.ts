import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalProcessChecker } from "../src/check/localChecker";
import { git, LocalGitRepository, networkEnv } from "../src/git/localRepo";
import { landNext } from "../src/lander";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeSub } from "./helpers/edits";
import { keySecretLines } from "./helpers/fakeSsh";
import { landUnit1 } from "./helpers/scenario";

const ON = process.env.SWARM_GITHUB_TEST === "1";
const REMOTE = process.env.SWARM_GITHUB_TEST_REMOTE ?? "git@github.com:26medias/swarm-core-fixture.git";
const PUBLIC = "https://github.com/26medias/swarm-core-fixture.git";
const KEY = process.env.SWARM_GITHUB_TEST_KEY ?? `${homedir()}/.ssh/swarm-dev`;
const HOSTS = fileURLToPath(new URL("../deploy/github_known_hosts", import.meta.url));
const NETWORK_MS = 30000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/** From a clone of the branch, pushes one commit with no trailer to the branch. */
async function pushForeignTo(remote: string, branch: string, env: Record<string, string>): Promise<void> {
    const dir = await mkdtemp(path.join(tmpdir(), "swarm-gh-foreign-"));
    try {
        await git(["clone", "--quiet", "--single-branch", "--branch", branch, "--end-of-options", remote, dir], {
            env,
            timeoutMs: NETWORK_MS,
        });
        await writeFile(path.join(dir, "foreign.txt"), "foreign\n");
        await git(["add", "foreign.txt"], { cwd: dir });
        await git(["commit", "--quiet", "-m", "foreign commit"], { cwd: dir });
        await git(["push", "--quiet", "--end-of-options", remote, `HEAD:refs/heads/${branch}`], { cwd: dir, env, timeoutMs: NETWORK_MS });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

describe.skipIf(!ON)("the repository backend on GitHub (opt-in: SWARM_GITHUB_TEST=1)", () => {
    const branch = `swarm-test/${Date.now()}-${randomBytes(4).toString("hex")}`;
    const ssh = { keyPath: KEY, knownHostsPath: HOSTS };
    let env: Record<string, string>; // built in beforeAll: a skipped suite runs no code
    let u: TestCtx;
    let repo: LocalGitRepository;
    const stderr: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);

    beforeAll(async () => {
        env = networkEnv(ssh);
        // Delete the branches of an interrupted run that are older than one day.
        const listed = (await git(["ls-remote", "--end-of-options", REMOTE, "refs/heads/swarm-test/*"], { env, timeoutMs: NETWORK_MS })).toString();
        const old = listed
            .split("\n")
            .map((line) => line.split("\t")[1])
            .filter((ref): ref is string => ref !== undefined && ref !== "")
            .filter((ref) => Date.now() - Number(ref.slice("refs/heads/swarm-test/".length).split("-")[0]) > ONE_DAY_MS);
        if (old.length > 0) {
            await git(["push", "--end-of-options", REMOTE, ...old.map((ref) => `:${ref}`)], { env, timeoutMs: NETWORK_MS });
        }
        u = await testCtx();
        await git(["push", "--quiet", "--end-of-options", REMOTE, `${u.f.head}:refs/heads/${branch}`], {
            cwd: u.f.barePath,
            env,
            timeoutMs: NETWORK_MS,
        });
        repo = new LocalGitRepository(REMOTE, path.join(path.dirname(u.f.barePath), "scratch-github"), {
            publicUrl: PUBLIC,
            ssh,
            mainBranch: branch,
            stagingBranch: `${branch}-staging`,
            fetchIntervalMs: 0,
        });
        u.ctx.repo = repo;
        u.ctx.checker = new LocalProcessChecker(repo, { sandbox: "none" });
        process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
            stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
            return (realWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
        }) as typeof process.stderr.write;
    }, 120000);

    afterAll(async () => {
        process.stderr.write = realWrite;
        try {
            if (env !== undefined) {
                await git(["push", "--end-of-options", REMOTE, `:refs/heads/${branch}`, `:refs/heads/${branch}-staging`], {
                    cwd: u?.f.barePath,
                    env,
                    timeoutMs: NETWORK_MS,
                });
            }
        } finally {
            if (u !== undefined) await u.drop();
        }
    }, 120000);

    it("lands a unit on GitHub with its trailers, and the public URL serves the commit", async () => {
        await u.postFixtureUnits();
        const s = await landUnit1(u, u.ann);
        const head = await repo.headOfMain();
        const out = await git(["ls-remote", "--end-of-options", PUBLIC, `refs/heads/${branch}`], { env, timeoutMs: NETWORK_MS });
        expect(out.toString().split("\t")[0]).toBe(head);
        expect(await repo.trailersSince(u.f.head)).toEqual([
            { commit: head, trailers: expect.objectContaining({ "Swarm-Submission": s, "Swarm-Unit": "U-calc-0001" }) },
        ]);
    }, 120000);

    it("gives not_fast_forward when GitHub refuses the push, and stops the lander on a foreign commit", async () => {
        const chain = await repo.buildChain(await repo.headOfMain(), [{ patches: [await u.f.makePatch(writeSub)], message: "x" }]);
        if (!chain.ok) throw new Error("the chain must build");
        await pushForeignTo(REMOTE, branch, env); // a clone of the branch, one commit with no trailer, a push
        expect(await repo.fastForwardMain(chain.commits[0])).toEqual({ ok: false, reason: "not_fast_forward" });
        expect(await landNext(u.ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    }, 120000);

    it("puts no secret line of the deploy key into the ledger or the standard error", async () => {
        const lines = await keySecretLines(KEY); // lines 3..n-1; line 2 is the same for each key
        expect(lines.length).toBeGreaterThan(0);
        const ledger = (await u.ctx.db.query("SELECT data::text AS d FROM ledger")).rows.map((r) => r.d).join("\n");
        const err = stderr.join("");
        for (const line of lines) {
            expect(ledger.includes(line)).toBe(false); // no line in an assertion message
            expect(err.includes(line)).toBe(false);
        }
    });
});
