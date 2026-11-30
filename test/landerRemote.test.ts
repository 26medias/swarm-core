import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ownerChange } from "../src/changes";
import type { Ctx } from "../src/ctx";
import { git, type LocalGitRepository } from "../src/git/localRepo";
import type { RepositoryBackend } from "../src/git/repository";
import { landerState, landNext } from "../src/lander";
import { parseManifest } from "../src/manifest";
import { resumePart } from "../src/stops";
import { loadManifestAt } from "../src/units";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul, writeSub } from "./helpers/edits";
import { afterCommitRun } from "./helpers/faults";
import { fakeSsh, remoteOver, type FakeSsh } from "./helpers/fakeSsh";
import {
    acceptedSubmission,
    alertKinds,
    landUnit1,
    ownerPatch,
    projectLockHolders,
    submissionState,
    takeUnit,
} from "./helpers/scenario";
import { call, connect, startTestServer } from "./helpers/wire";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let u: TestCtx;
let fake: FakeSsh;
let repo: LocalGitRepository;
/** The lines that the hub wrote to standard error during a test. */
let stderr: string[];
let stderrSpy: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
    stderr = [];
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
        stderr.push(String(chunk));
        return true;
    });
    u = await testCtx();
    fake = await fakeSsh();
    // The large fetch interval proves that the hub resets the cache itself.
    repo = remoteOver(u, fake, { fetchIntervalMs: 600000, limits: { mainPushMs: 2000 } });
});
afterEach(async () => {
    stderrSpy.mockRestore();
    await fake.setMode("normal");
    await fake.cleanup();
    await u.drop();
});

/** Arms the checker: after its first commit run, the next push to the server hangs in `mode`. Resolves when the push is about to start. */
function hangNextPush(mode: "hang-before" | "hang-after"): Promise<void> {
    let pushing!: () => void;
    const inPush = new Promise<void>((resolve) => {
        pushing = resolve;
    });
    u.ctx.checker = afterCommitRun(u.ctx.checker, 1, async () => {
        await fake.setMode(mode);
        pushing();
    });
    return inPush;
}

const mainOf = async () => (await git(["rev-parse", "refs/heads/main"], { cwd: u.f.barePath })).toString().trim();
const verdictsAgainst = async (submission: string) =>
    (await u.ctx.db.query("SELECT count(*)::int AS n FROM verdicts WHERE submission = $1 AND class <> 'ACCEPTED'", [submission])).rows[0].n;

it("a push to main that hangs after the server accepted it ends as landed in the next pass; the desk does not wait", async () => {
    await u.postFixtureUnits();
    const s = await acceptedSubmission(u, u.ann, writeMul);
    const inPush = hangNextPush("hang-after");
    const pass = landNext(u.ctx);
    await inPush;
    await sleep(300);
    const started = Date.now();
    await takeUnit(u, u.bob); // a desk call during the push
    expect(Date.now() - started).toBeLessThan(2000 + 1500);
    expect(await pass).toEqual({ kind: "requeued", submission: s });
    expect(stderr).toContain("lander: the push to main timed out; the next pass reconciles\n");
    expect(await submissionState(u, s)).toBe("accepted");
    await fake.setMode("normal");
    expect(await landNext(u.ctx)).toMatchObject({ kind: "idle" });
    expect(await submissionState(u, s)).toBe("landed");
    expect(await verdictsAgainst(s)).toBe(0);
    expect((await landerState(u.ctx)).stopped).toBe(false);
}, 30000);

it("a push to main that hangs before the server lands in the next pass", async () => {
    await u.postFixtureUnits();
    const s = await acceptedSubmission(u, u.ann, writeMul);
    const inPush = hangNextPush("hang-before");
    const pass = landNext(u.ctx);
    await inPush;
    expect(await pass).toEqual({ kind: "requeued", submission: s });
    expect(await submissionState(u, s)).toBe("accepted");
    expect(await mainOf()).toBe(u.f.head);
    await fake.setMode("normal");
    expect(await landNext(u.ctx)).toMatchObject({ kind: "landed", submission: s });
    expect(await submissionState(u, s)).toBe("landed");
    expect(await mainOf()).not.toBe(u.f.head);
    expect(await verdictsAgainst(s)).toBe(0);
    expect((await landerState(u.ctx)).stopped).toBe(false);
}, 30000);

it("an owner change whose push hangs after the server accepted it ends as landed in the next pass", async () => {
    const patchSha256 = await ownerPatch(u, async (dir) => {
        await mkdir(join(dir, "docs"), { recursive: true });
        await writeFile(join(dir, "docs/note.md"), "a note\n");
    });
    const { change } = await ownerChange(u.ctx, u.owner.id, { patchSha256, baseCommit: await repo.headOfMain(), title: "Add a note" });
    const inPush = hangNextPush("hang-after");
    const pass = landNext(u.ctx);
    await inPush;
    expect(await pass).toEqual({ kind: "change", change, result: "requeued" });
    const stateOf = async () => (await u.ctx.db.query("SELECT state FROM changes WHERE id = $1", [change])).rows[0].state;
    expect(await stateOf()).toBe("accepted");
    await fake.setMode("normal");
    expect(await landNext(u.ctx)).toMatchObject({ kind: "idle" });
    expect(await stateOf()).toBe("landed");
    expect((await landerState(u.ctx)).stopped).toBe(false);
}, 30000);

/** Lands two units, then moves `main` back to the fixture head and forgets the fetch. The lander must then stop. */
async function landTwiceAndMoveMainBack(): Promise<void> {
    await u.postFixtureUnits();
    await landUnit1(u, u.ann); // own push 1
    await acceptedSubmission(u, u.bob, writeSub);
    expect(await landNext(u.ctx)).toMatchObject({ kind: "landed" }); // own push 2, the cache is not reset: twin
    expect((await landerState(u.ctx)).stopped).toBe(false);
    await git(["update-ref", "refs/heads/main", u.f.head], { cwd: u.f.barePath }); // main moves back
    repo.forgetFetch();
}

it("stops the lander when main moves back; twin: its own pushes with an old cache do not stop it", async () => {
    await landTwiceAndMoveMainBack();
    expect(await landNext(u.ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    expect(await alertKinds(u)).toContain("lander_stopped");
    const alert = (await u.ctx.db.query("SELECT data FROM alerts WHERE kind = 'lander_stopped' ORDER BY id DESC LIMIT 1")).rows[0].data;
    expect(alert).toMatchObject({ cause: "foreign_commit", commit: u.f.head, rewritten: true });
}, 30000);

it("resumes the lander after a rewrite, also with a new clone that lacks the old head", async () => {
    await landTwiceAndMoveMainBack();
    expect(await landNext(u.ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    // No reference keeps the old known_head now: the staging branch held it.
    await git(["update-ref", "-d", "refs/heads/swarm-staging"], { cwd: u.f.barePath });
    // A restart: a new backend with a new scratch directory. It MUST come over the fake ssh transport. A clone by local
    // path hard-links all objects and keeps the old commit, so the wrong build would stay green.
    const restarted = remoteOver(u, fake, { fetchIntervalMs: 0 });
    expect(await restarted.isOnMain((await u.ctx.db.query("SELECT stopped_from FROM lander_state")).rows[0].stopped_from)).toBe(false);
    await resumePart(u.ctx, u.owner.id, "lander");
    expect((await landerState(u.ctx)).stopped).toBe(false);
    expect((await landerState(u.ctx)).knownHead).toBe(u.f.head);
}, 30000);

it("does not hold the project lock while next reads the head of main or the manifest", async () => {
    await u.postFixtureUnits(); // this fills the manifest cache of the first backend
    const cold = remoteOver(u, fake, { fetchIntervalMs: 600000 }); // a new instance: a cold manifest cache
    const seen: number[] = [];
    let reads = 0;
    const realHead = cold.headOfMain.bind(cold);
    const realRead = cold.readFile.bind(cold);
    cold.headOfMain = async () => {
        seen.push(await projectLockHolders(u));
        return realHead();
    };
    cold.readFile = async (commit, path) => {
        reads += 1;
        seen.push(await projectLockHolders(u));
        return realRead(commit, path);
    };
    await takeUnit(u, u.ann);
    expect(reads).toBeGreaterThan(0);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((n) => n === 0)).toBe(true);
});

it("next does not wait for the Git queue under the project lock", async () => {
    let hold = false;
    remoteOver(u, fake, {
        fetchIntervalMs: 600000,
        beforeTask: async (name) => {
            if (hold && name === "materialize") await sleep(5000);
        },
    });
    const slowRepo = u.ctx.repo;
    await u.postFixtureUnits();
    await takeUnit(u, u.ann); // the head and its manifest are now cached
    hold = true;
    const slow = slowRepo.materialize(u.f.head, join(fake.dir, "slow")); // holds the queue for 5000 ms
    const started = Date.now();
    await takeUnit(u, u.bob);
    expect(Date.now() - started).toBeLessThan(1000);
    await slow;
}, 30000);

it("a swarm_next call that takes more than 1000 ms writes one line, and a fast call writes none", async () => {
    await u.postFixtureUnits();
    const server = await startTestServer(u.ctx);
    const slowLines = () => stderr.filter((line) => line.startsWith("desk: swarm_next"));
    try {
        const client = await connect(server.url, u.ann.token);
        const joined = await call(client, "swarm_join", {
            capabilities: { os: "linux", arch: "x64", cpuCores: 8, ramGb: 16, diskFreeGb: 50, gpus: [], tools: ["git"], parallel: 2 },
            client_name: "test-cli",
            model_name: "test-model",
        });
        await call(client, "swarm_next", { session: joined.session });
        expect(slowLines()).toEqual([]);
        const realHead = repo.headOfMain.bind(repo);
        repo.headOfMain = async () => {
            await sleep(1200);
            return realHead();
        };
        await call(client, "swarm_next", { session: joined.session, another: true });
        expect(slowLines()).toHaveLength(1);
        expect(slowLines()[0]).toMatch(/^desk: swarm_next 1[2-9]\d\d ms\n$/);
    } finally {
        await server.close();
    }
}, 30000);

/** A context with a repository that counts its reads of `swarm/project.toml`. Each commit has the manifest of the fixture. */
async function countingManifests(): Promise<{ ctx: Ctx; text: string; reads: () => number }> {
    const text = await readFile(fileURLToPath(new URL("../fixtures/calc/swarm/project.toml", import.meta.url)), "utf8");
    let reads = 0;
    const counting = {
        readFile: async () => {
            reads += 1;
            return Buffer.from(text);
        },
    } as unknown as RepositoryBackend;
    return { ctx: { repo: counting, config: { maxPatchBytes: 209715200 } } as unknown as Ctx, text, reads: () => reads };
}

const commitId = (n: number) => n.toString(16).padStart(40, "0");

it("reads the manifest of a commit one time and gives a copy that a caller cannot use to change the cache", async () => {
    const { ctx, text, reads } = await countingManifests();
    const first = await loadManifestAt(ctx, commitId(1));
    first.forbidden.push("changed-by-a-caller");
    first.checks = {};
    const second = await loadManifestAt(ctx, commitId(1));
    expect(reads()).toBe(1);
    expect(second).toEqual(parseManifest(text));
    expect(second).not.toBe(first);
});

it("keeps at most 64 manifests for a repository, and removes the oldest first", async () => {
    const { ctx, reads } = await countingManifests();
    for (let n = 0; n < 64; n++) await loadManifestAt(ctx, commitId(n));
    expect(reads()).toBe(64);
    await loadManifestAt(ctx, commitId(0)); // still cached
    expect(reads()).toBe(64);
    await loadManifestAt(ctx, commitId(64)); // the 65th entry removes the oldest one: commit 0
    expect(reads()).toBe(65);
    await loadManifestAt(ctx, commitId(1)); // still cached
    expect(reads()).toBe(65);
    await loadManifestAt(ctx, commitId(0)); // was removed
    expect(reads()).toBe(66);
});
