import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { processNextSubmission } from "../src/intake";
import { landerState, landNext } from "../src/lander";
import { stopUnit } from "../src/stops";
import { postUnit } from "../src/units";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul } from "./helpers/edits";
import { alwaysRejects, beforeRun, bundleFailsOnce, chainFailsOnce, diskLow, failBeforePush, failsToApplyOnce, lossyOnce, notFastForwardOnce, scriptCommitRuns, spyChecker } from "./helpers/faults";
import { breakAddWhenMulExists, breakerUnit, opUnit, postOp } from "./helpers/ops";
import { pushCommitWith, pushForeignCommit } from "./helpers/repo";
import type { CheckerBackend } from "../src/check/checker";
import { acceptedSubmission, FAULT, latestVerdict, submissionState, submitPatch, unitRow, unitStatus } from "./helpers/scenario";

let t: TestCtx;
beforeEach(async () => { t = await testCtx(); await t.postFixtureUnits(); });
afterEach(async () => { await t.drop(); });

const pushCommit = (file: string, content: string, message: string) => pushCommitWith(t.f, file, content, message);

const patchOf = async (submission: string): Promise<string> =>
    (await t.ctx.db.query("SELECT patch_sha256 FROM submissions WHERE id = $1", [submission])).rows[0].patch_sha256;

it("lands the patch and its bundle in one commit with trailers", async () => {
    const { ctx, f, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    const r = await landNext(ctx);
    if (r.kind !== "landed") throw new Error(`expected landed, got ${r.kind}`);
    expect(await ctx.repo.headOfMain()).toBe(r.commit);
    expect((await ctx.repo.diffPaths(f.head, r.commit)).map((p) => p.path).sort())
        .toEqual(["src/ops/mul.mjs", "tests/units/U-calc-0001/mul.test.mjs"]);
    expect(await ctx.repo.trailersSince(f.head)).toEqual([{ commit: r.commit, trailers: {
        "Swarm-Unit": "U-calc-0001", "Swarm-Account": "ann", "Swarm-Submission": s,
        "Swarm-Patch": expect.stringMatching(/^[0-9a-f]{64}$/), "Swarm-Bundle": expect.stringMatching(/^[0-9a-f]{64}$/) } }]);
    expect(await unitStatus(t, "U-calc-0001")).toBe("landed");
    expect(await submissionState(t, s)).toBe("landed");
});

it("passes the regression check while other units are open, because their tests are not on main", async () => {
    const { ctx, ann } = t;
    await acceptedSubmission(t, ann, writeMul);
    expect((await landNext(ctx)).kind).toBe("landed");
    expect(await ctx.repo.readFile(await ctx.repo.headOfMain(), "tests/units/U-calc-0002/sub.test.mjs")).toBeNull();
});

it("rejects with reason interaction when a patch breaks landed work only on the new head", async () => {
    const u = await testCtx();                  // only two units, with scopes that do not overlap
    try {
        await postUnit(u.ctx, u.owner.id, u.unit1, [{ name: "mul.test.mjs", content: u.mulTest }]);
        await postUnit(u.ctx, u.owner.id, { ...u.unit3, id: "U-calc-0006", scopeWrite: ["src/ops/add.mjs"] }, []);
        const s1 = await acceptedSubmission(u, u.ann, writeMul);                  // unit 1
        const s6 = await acceptedSubmission(u, u.bob, breakAddWhenMulExists);     // unit 6; it passes on the old base
        expect(await landNext(u.ctx)).toEqual({ kind: "rejected", submission: s6 });
        expect(await landNext(u.ctx)).toMatchObject({ kind: "landed", submission: s1 });
        expect(await landNext(u.ctx)).toEqual({ kind: "idle" });              // a rejected submission does not land
        expect((await u.ctx.db.query("SELECT class, reason FROM verdicts WHERE submission = $1 ORDER BY created_seq DESC LIMIT 1", [s6])).rows[0])
            .toEqual({ class: "REJECTED", reason: "interaction" });
        expect(await unitStatus(u, "U-calc-0006")).toBe("held");                 // the repair window
        expect(await submissionState(u, s6)).toBe("rejected");
        expect((await u.ctx.db.query("SELECT data FROM inbox WHERE account = $1 AND kind = 'verdict' ORDER BY id DESC LIMIT 1", [u.bob.id]))
            .rows[0].data).toMatchObject({ submission: s6, class: "REJECTED", reason: "interaction" });
    } finally {
        await u.drop();
    }
});

it("marks a patch as landed when the push succeeded but the reply was lost", async () => {
    const { ctx, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    await expect(landNext({ ...ctx, repo: lossyOnce(ctx.repo) })).rejects.toThrow();
    expect(await landNext(ctx)).toEqual({ kind: "idle" });
    expect(await submissionState(t, s)).toBe("landed");
    expect(await unitStatus(t, "U-calc-0001")).toBe("landed");
    expect((await ctx.db.query("SELECT data FROM inbox WHERE kind = 'landed'")).rows).toHaveLength(1);
});

it("lands a patch on the next pass when the hub stopped before the push", async () => {
    const { ctx, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    await expect(landNext({ ...ctx, repo: failBeforePush(ctx.repo) })).rejects.toThrow();
    expect(await submissionState(t, s)).toBe("landing");
    expect(await landNext(ctx)).toMatchObject({ kind: "landed", submission: s });
});

it("sends a patch back to the intake when it does not apply on the new head", async () => {
    const { ctx, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    expect(await landNext({ ...ctx, repo: failsToApplyOnce(ctx.repo) })).toEqual({ kind: "requeued", submission: s });
    expect(await submissionState(t, s)).toBe("queued");
    expect((await ctx.db.query("SELECT fault_count FROM submissions WHERE id = $1", [s])).rows[0].fault_count).toBe(0);
    expect(await processNextSubmission(ctx)).toMatchObject({ kind: "checked", verdict: "ACCEPTED" });
    expect(await landNext(ctx)).toMatchObject({ kind: "landed", submission: s });
});

it("tries again when main moved between the check and the push", async () => {
    const { ctx, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    expect(await landNext({ ...ctx, repo: notFastForwardOnce(ctx.repo) })).toEqual({ kind: "requeued", submission: s });
    expect(await submissionState(t, s)).toBe("accepted");
    expect(await landNext(ctx)).toMatchObject({ kind: "landed", submission: s });
});

it("stops when a commit with no trailer is on main", async () => {
    const { ctx, f, ann } = t;
    await landerState(ctx);                     // the lander now knows the head
    await pushForeignCommit(f);
    await acceptedSubmission(t, ann, writeMul);
    expect(await landNext(ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    expect(await landerState(ctx)).toMatchObject({ stopped: true, cause: "foreign_commit" });
});

it("stops and blames no patch when the head alone fails the regression check", async () => {
    const { ctx, f, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    expect(await landNext({ ...ctx, checker: alwaysRejects(ctx.checker) })).toEqual({ kind: "stopped", cause: "base_fails" });
    expect(await submissionState(t, s)).toBe("accepted");
    expect(await ctx.repo.headOfMain()).toBe(f.head);
    expect(await landNext(ctx)).toEqual({ kind: "stopped", cause: "base_fails" });     // the stop is recorded
    expect(await ctx.repo.headOfMain()).toBe(f.head);
});

it("lands one submission one time when two passes run at the same instant", async () => {
    const { ctx, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    const results = await Promise.all([landNext(ctx), landNext(ctx)]);
    expect(results.map((r) => r.kind).sort()).toEqual(["idle", "landed"]);
    const count = async (sql: string, args: unknown[] = []) => (await ctx.db.query(sql, args)).rows[0].n;
    expect(await count("SELECT count(*) AS n FROM ledger WHERE type = 'submission.landed' AND subject = $1", [s])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM ledger WHERE type = 'submission.landing_aborted'")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM inbox WHERE kind = 'landed'")).toBe(1);
    expect(await ctx.repo.trailersSince(t.f.head)).toHaveLength(1);
});

it("stops when a foreign commit copies the trailers of a landed submission", async () => {
    const { ctx, ann } = t;
    const s1 = await acceptedSubmission(t, ann, writeMul);
    expect(await landNext(ctx)).toMatchObject({ kind: "landed", submission: s1 });
    await pushCommit("src/ops/add.mjs", "export default (a, b) => a - b;\n",
        `edit\n\nSwarm-Submission: ${s1}\nSwarm-Patch: ${await patchOf(s1)}`);
    expect(await landNext(ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    expect(await landerState(ctx)).toMatchObject({ stopped: true, cause: "foreign_commit" });
});

it("stops on a copied Swarm-Submission trailer with no Swarm-Patch that adds the bundle file of another unit", async () => {
    const { ctx, ann } = t;
    const s1 = await acceptedSubmission(t, ann, writeMul);                  // unit 1
    expect(await landNext(ctx)).toMatchObject({ kind: "landed" });
    await pushCommit("tests/units/U-calc-0002/sub.test.mjs", "export const tests = {};\n", `fixture\n\nSwarm-Submission: ${s1}`);
    expect(await landNext(ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    expect((await ctx.db.query("SELECT count(*) AS n FROM ledger WHERE type = 'submission.landed'")).rows[0].n).toBe(1);
});

it.each([
    ["names a queued submission", "queued"],
    ["has a Swarm-Patch that is not the patch of the submission", "wrong_patch"],
])("stops on a commit whose trailer %s, and does not mark the submission landed", async (_n, kind) => {
    const { ctx, f, ann } = t;
    await landerState(ctx);                     // the lander now knows the head
    const s = kind === "queued"
        ? (await submitPatch(t, ann, await f.makePatch(writeMul))).submission
        : await acceptedSubmission(t, ann, writeMul);
    const patch = kind === "queued" ? await patchOf(s) : "0".repeat(64);
    await pushCommit("src/ops/mul.mjs", "export default (a, b) => a * b;\n", `copy\n\nSwarm-Submission: ${s}\nSwarm-Patch: ${patch}`);
    expect(await landNext(ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    expect(await submissionState(t, s)).toBe(kind === "queued" ? "queued" : "accepted");
    expect((await ctx.db.query("SELECT count(*) AS n FROM ledger WHERE type = 'submission.landed'")).rows[0].n).toBe(0);
});

it("stops when the regression run faults on the staging commit and on the head alone", async () => {
    const { ctx, f, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    const faulty: CheckerBackend = { checkSubmission: async () => FAULT, checkCommit: async () => FAULT };
    expect(await landNext({ ...ctx, checker: faulty })).toEqual({ kind: "stopped", cause: "base_fails" });
    expect(await landNext({ ...ctx, checker: faulty })).toEqual({ kind: "stopped", cause: "base_fails" });
    expect(await submissionState(t, s)).toBe("accepted");
    expect(await ctx.repo.headOfMain()).toBe(f.head);
});

it("does not stop, and leaves the submission accepted, when the regression run has a disk_low fault (W2)", async () => {
    const { ctx, f, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    const lowOnPatch: CheckerBackend = { checkSubmission: (req) => ctx.checker.checkSubmission(req), checkCommit: (req) => diskLow().checkCommit(req) };
    const failsOnPatch: CheckerBackend = {
        checkSubmission: (req) => ctx.checker.checkSubmission(req),
        checkCommit: (req) => (req.commit === f.head ? diskLow().checkCommit(req) : alwaysRejects(ctx.checker).checkCommit(req)),
    };
    for (const checker of [lowOnPatch, failsOnPatch]) {
        expect(await landNext({ ...ctx, checker })).toEqual({ kind: "idle" });
        expect(await submissionState(t, s)).toBe("accepted");
        expect((await landerState(ctx)).stopped).toBe(false);
        expect(await ctx.repo.headOfMain()).toBe(f.head);
    }
    // The next pass with a good checker lands the submission.
    expect(await landNext(ctx)).toMatchObject({ kind: "landed", submission: s });
});

it("rejects with reason resource when the regression run faults only with the patch", async () => {
    const { ctx, f, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    const faultsWithPatch: CheckerBackend = {
        checkSubmission: (req) => ctx.checker.checkSubmission(req),
        checkCommit: async (req) => (req.commit === f.head ? ctx.checker.checkCommit(req) : FAULT),
    };
    expect(await landNext({ ...ctx, checker: faultsWithPatch })).toEqual({ kind: "rejected", submission: s });
    expect((await ctx.db.query("SELECT class, reason FROM verdicts WHERE submission = $1 ORDER BY created_seq DESC LIMIT 1", [s])).rows[0])
        .toEqual({ class: "REJECTED", reason: "resource" });
    expect(await submissionState(t, s)).toBe("rejected");
    expect(await landNext(ctx)).toEqual({ kind: "idle" });
    expect(await ctx.repo.headOfMain()).toBe(f.head);
});

const lastVerdict = async (submission: string) =>
    (await t.ctx.db.query("SELECT class, reason, failures FROM verdicts WHERE submission = $1 ORDER BY created_seq DESC LIMIT 1", [submission])).rows[0];

it("rejects with reason interaction when the bundle does not apply on the new head", async () => {
    const { ctx, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    expect(await landNext({ ...ctx, repo: bundleFailsOnce(ctx.repo) })).toEqual({ kind: "rejected", submission: s });
    expect(await lastVerdict(s)).toEqual({ class: "REJECTED", reason: "interaction", failures: [{ name: "bundle_conflict" }] });
    expect(await submissionState(t, s)).toBe("rejected");
    expect(await unitStatus(t, "U-calc-0001")).toBe("held");                    // the repair window
});

it.each([
    ["the patch is not in the store", "patch"],
    ["the bundle is not in the store", "bundle"],
    ["the unit names a check that the manifest does not have", "check"],
])("rejects a submission when %s, and lands the next one", async (_n, broken) => {
    const { ctx, ann, bob } = t;
    const s1 = await acceptedSubmission(t, ann, writeMul);                  // unit 1
    const s2 = await acceptedSubmission(t, bob, async (d) => { await writeFile(join(d, "src/ops/sub.mjs"), "export default (a, b) => a - b;\n"); });
    const unit = (await ctx.db.query("SELECT bundle_sha256 FROM units WHERE id = 'U-calc-0001'")).rows[0];
    if (broken === "patch") await rm(join(ctx.config.dataDir, "patches", await patchOf(s1)));
    if (broken === "bundle") await rm(join(ctx.config.dataDir, "patches", unit.bundle_sha256));
    if (broken === "check") await ctx.db.query("UPDATE units SET check_id = 'constructor' WHERE id = 'U-calc-0001'");
    expect(await landNext(ctx)).toEqual({ kind: "rejected", submission: s1 });
    expect(await lastVerdict(s1)).toEqual({ class: "REJECTED", reason: "resource", failures: [{ name: "lander_input" }] });
    expect(await landNext(ctx)).toMatchObject({ kind: "landed", submission: s2 });
});

it("sends a patch back with the new head as its base when main moved", async () => {
    const { ctx, f, ann, bob } = t;
    await acceptedSubmission(t, ann, writeMul);                                // unit 1
    expect(await landNext(ctx)).toMatchObject({ kind: "landed" });
    const s2 = await acceptedSubmission(t, bob, async (d) => { await writeFile(join(d, "src/ops/sub.mjs"), "export default (a, b) => a - b;\n"); });
    const head = await ctx.repo.headOfMain();
    expect(head).not.toBe(f.head);
    expect(await landNext({ ...ctx, repo: failsToApplyOnce(ctx.repo) })).toEqual({ kind: "requeued", submission: s2 });
    expect((await ctx.db.query("SELECT base_commit FROM submissions WHERE id = $1", [s2])).rows[0].base_commit).toBe(head);
});

it("resumes after the owner runs the statement of the operations guide on lander_state (N2)", async () => {
    const { ctx, f, ann } = t;
    const readme = await readFile(fileURLToPath(new URL("../docs/operations.md", import.meta.url)), "utf8");
    const section = readme.slice(readme.indexOf("## When the lander stops"));
    const statement = section.split("\n").find((line) => line.startsWith("UPDATE lander_state"));
    expect(statement).toBe("UPDATE lander_state SET stopped = false, cause = NULL, known_head = '<head of main>', stopped_from = NULL WHERE project = '<project id>';");

    await landerState(ctx);                               // the lander knows the head
    await pushForeignCommit(f);                           // a commit that the lander did not make
    const s = await acceptedSubmission(t, ann, writeMul);
    expect(await landNext(ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    expect(await landNext(ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });

    // The owner examined the head of main and accepts it.
    const head = await ctx.repo.headOfMain();
    await ctx.db.query(statement!.replace("<head of main>", head).replace("<project id>", ctx.config.projectId));
    expect(await landerState(ctx)).toEqual({ stopped: false, knownHead: head });
    expect(await landNext(ctx)).toMatchObject({ kind: "landed", submission: s });
    expect(await submissionState(t, s)).toBe("landed");
});

const fiveOps = () => [
    opUnit(11, "mul", "(a, b) => a * b", ["2", "3"], "6"),
    opUnit(12, "sub", "(a, b) => a - b", ["5", "3"], "2"),
    opUnit(13, "div", "(a, b) => a / b", ["8", "2"], "4"),
    opUnit(14, "pow", "(a, b) => a ** b", ["2", "5"], "32"),
    opUnit(15, "mod", "(a, b) => a % b", ["7", "4"], "3"),
];

it("lands 5 patches in one batch, with one gate run and one commit for each patch", async () => {
    const u = await testCtx();
    try {
        const ops = fiveOps();
        for (const o of ops) await postOp(u, o);
        const who = [u.ann, u.bob, u.cat, u.ann, u.bob];
        const subs: string[] = [];
        for (let k = 0; k < 5; k++) subs.push(await acceptedSubmission(u, who[k], ops[k].edit));
        const spy = spyChecker(u.ctx.checker);
        expect(await landNext({ ...u.ctx, checker: spy.checker })).toMatchObject({ kind: "landed", submissions: subs });
        expect(spy.commitRuns).toHaveLength(1);
        expect(spy.commitRuns[0].expectedTests).toEqual(ops.map((o) => o.expectedTest));
        expect((await u.ctx.repo.trailersSince(u.f.head)).map((c) => c.trailers["Swarm-Submission"])).toEqual(subs);
        expect(await u.ctx.repo.headOfMain()).toBe(spy.commitRuns[0].commit);
        for (const id of subs) expect(await submissionState(u, id)).toBe("landed");
    } finally {
        await u.drop();
    }
});

it("rejects the second patch of a batch of 2 that fails only with the first, and lands the first on the next pass", async () => {
    const u = await testCtx();
    try {
        await postUnit(u.ctx, u.owner.id, u.unit1, [{ name: "mul.test.mjs", content: u.mulTest }]);
        const breaker = breakerUnit(16);
        await postOp(u, breaker);
        const s1 = await acceptedSubmission(u, u.ann, writeMul);
        const s2 = await acceptedSubmission(u, u.bob, breaker.edit);
        const spy = spyChecker(u.ctx.checker);
        expect(await landNext({ ...u.ctx, checker: spy.checker })).toEqual({ kind: "rejected", submission: s2 });
        expect(spy.commitRuns).toHaveLength(5);                           // gate, tip, 1 search run, repeat, alone
        expect(spy.commitRuns[1].commit).toBe(u.f.head);
        expect(await submissionState(u, s1)).toBe("accepted");           // back for the next pass
        expect(await landNext(u.ctx)).toMatchObject({ kind: "landed", submissions: [s1] });
    } finally {
        await u.drop();
    }
});

it("does not count a lander_input rejection against the account", async () => {
    const s1 = await acceptedSubmission(t, t.ann, writeMul);
    await t.ctx.db.query("UPDATE units SET check_id = 'constructor' WHERE id = 'U-calc-0001'");
    expect(await landNext(t.ctx)).toEqual({ kind: "rejected", submission: s1 });
    expect(await latestVerdict(t, s1)).toMatchObject({ reason: "resource", counts_against_account: false });
});

it("counts a rejection of the gate against the account", async () => {
    const { ctx, f, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    const faultsWithPatch: CheckerBackend = {
        checkSubmission: (req) => ctx.checker.checkSubmission(req),
        checkCommit: async (req) => (req.commit === f.head ? ctx.checker.checkCommit(req) : FAULT),
    };
    expect(await landNext({ ...ctx, checker: faultsWithPatch })).toEqual({ kind: "rejected", submission: s });
    expect(await latestVerdict(t, s)).toMatchObject({ reason: "resource", counts_against_account: true });
});

it("sends back the second patch of a batch that does not apply, and lands the first", async () => {
    const { ctx, f, ann, bob } = t;
    const s1 = await acceptedSubmission(t, ann, writeMul);
    const s2 = await acceptedSubmission(t, bob, async (d) => { await writeFile(join(d, "src/ops/sub.mjs"), "export default (a, b) => a - b;\n"); });
    expect(await landNext({ ...ctx, repo: chainFailsOnce(ctx.repo, 1, 0) })).toMatchObject({ kind: "landed", submission: s1, submissions: [s1] });
    expect(await submissionState(t, s2)).toBe("queued");
    expect((await ctx.db.query("SELECT base_commit FROM submissions WHERE id = $1", [s2])).rows[0].base_commit).toBe(f.head);
});

it("rejects the second patch of a batch whose bundle does not apply, and lands the first", async () => {
    const { ctx, ann, bob } = t;
    const s1 = await acceptedSubmission(t, ann, writeMul);
    const s2 = await acceptedSubmission(t, bob, async (d) => { await writeFile(join(d, "src/ops/sub.mjs"), "export default (a, b) => a - b;\n"); });
    expect(await landNext({ ...ctx, repo: chainFailsOnce(ctx.repo, 1, 1) })).toMatchObject({ kind: "landed", submission: s1, submissions: [s1] });
    expect(await lastVerdict(s2)).toEqual({ class: "REJECTED", reason: "interaction", failures: [{ name: "bundle_conflict" }] });
    expect(await submissionState(t, s2)).toBe("rejected");
});

it("records no verdict when a stop cancelled the submission during the gate", async () => {
    const { ctx, f, ann, owner } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    const rejectsTip: CheckerBackend = {
        checkSubmission: (req) => ctx.checker.checkSubmission(req),
        checkCommit: (req) => (req.commit === f.head ? ctx.checker.checkCommit(req) : alwaysRejects(ctx.checker).checkCommit(req)),
    };
    const checker = beforeRun(rejectsTip, "commit", () => stopUnit(ctx, owner.id, "U-calc-0001", { kind: "paused" }));
    await landNext({ ...ctx, checker });
    expect(await submissionState(t, s)).toBe("cancelled");
    expect((await ctx.db.query("SELECT count(*) AS n FROM verdicts WHERE submission = $1", [s])).rows[0].n).toBe(1);   // only the verdict of the intake
    expect((await ctx.db.query("SELECT count(*) AS n FROM ledger WHERE type = 'unit.repair_opened'")).rows[0].n).toBe(0);
});

it("does not requeue a submission that a stop cancelled before the chain was built", async () => {
    const { ctx, ann, owner } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    const repo = chainFailsOnce(ctx.repo, 0, 0, () => stopUnit(ctx, owner.id, "U-calc-0001", { kind: "paused" }));
    await landNext({ ...ctx, repo });
    expect(await submissionState(t, s)).toBe("cancelled");
});

it("finds the patch that breaks the gate only with an earlier patch, and does not count it against the account", async () => {
    const u = await testCtx();
    try {
        const [mul, sub, , div, pow] = fiveOps();
        const breaker = breakerUnit(16);
        const units = [mul, sub, breaker, div, pow];
        for (const o of units) await postOp(u, o);
        const who = [u.ann, u.bob, u.cat, u.ann, u.bob];
        const s: string[] = [];
        for (let k = 0; k < 5; k++) s.push(await acceptedSubmission(u, who[k], units[k].edit));
        const spy = spyChecker(u.ctx.checker);
        expect(await landNext({ ...u.ctx, checker: spy.checker })).toEqual({ kind: "rejected", submission: s[2] });
        expect(spy.commitRuns).toHaveLength(6);                     // gate, tip, 2 search runs, repeat, alone
        expect(await latestVerdict(u, s[2])).toMatchObject({ class: "REJECTED", reason: "interaction", counts_against_account: false });
        expect(await unitStatus(u, "U-calc-0016")).toBe("held");     // the repair window
        expect(await landNext(u.ctx)).toMatchObject({ kind: "landed", submissions: [s[0], s[1], s[3], s[4]] });
    } finally {
        await u.drop();
    }
});

const bombEdit = (bomb: string) => async (dir: string) => {
    await writeFile(join(dir, "src/ops/mul.mjs"), `import { existsSync } from "node:fs";\n`
        + `export default (a, b) => existsSync(${JSON.stringify(bomb)}) ? a + b : a * b;\n`);
};

it("rejects a patch that also fails alone on the tip, and counts the rejection", async () => {
    const bomb = join(t.ctx.config.dataDir, "bomb");               // its presence stands for "10 minutes later"
    const s = await acceptedSubmission(t, t.ann, bombEdit(bomb));
    await writeFile(bomb, "");
    expect(await landNext(t.ctx)).toEqual({ kind: "rejected", submission: s });
    expect(await latestVerdict(t, s)).toMatchObject({ reason: "interaction", counts_against_account: true });
});

const FLAKY_TEST = "tests/base/add.test.mjs::add 2 3";

it("gives INCONCLUSIVE for a test that fails one time and then passes, and blames no patch", async () => {
    const { ctx, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    const flaky = scriptCommitRuns(ctx.checker, { 1: "fail" }, FLAKY_TEST);
    expect(await landNext({ ...ctx, checker: flaky })).toEqual({ kind: "inconclusive", submission: s });
    expect(await submissionState(t, s)).toBe("accepted");
    expect((await ctx.db.query("SELECT test_id, count FROM flakes")).rows).toEqual([{ test_id: FLAKY_TEST, count: 1 }]);
    expect((await ctx.db.query("SELECT inconclusive_count FROM submissions WHERE id = $1", [s])).rows[0].inconclusive_count).toBe(1);
    expect((await ctx.db.query("SELECT count(*) AS n FROM verdicts WHERE submission = $1 AND class = 'REJECTED'", [s])).rows[0].n).toBe(0);
    expect(await landNext(ctx)).toMatchObject({ kind: "landed", submission: s });
});

it("marks the patch unstable after its third inconclusive result", async () => {
    const { ctx, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    const flaky = scriptCommitRuns(ctx.checker, { 1: "fail", 5: "fail", 9: "fail" }, FLAKY_TEST);
    const c2 = { ...ctx, checker: flaky };
    expect(await landNext(c2)).toEqual({ kind: "inconclusive", submission: s });
    expect(await landNext(c2)).toEqual({ kind: "inconclusive", submission: s });
    expect(await landNext(c2)).toEqual({ kind: "unstable", submission: s });
});

it("marks the patch unstable and blocks its unit when the extra run fails again", async () => {
    const { ctx, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    const flaky = scriptCommitRuns(ctx.checker, { 1: "fail", 4: "fail" }, FLAKY_TEST);
    expect(await landNext({ ...ctx, checker: flaky })).toEqual({ kind: "unstable", submission: s });
    expect(await submissionState(t, s)).toBe("unstable");
    expect(await latestVerdict(t, s)).toMatchObject({ class: "INCONCLUSIVE", counts_against_account: false });
    expect(await unitRow(t, "U-calc-0001")).toMatchObject({ stop: "blocked", stop_reason: "check_unstable" });
    expect((await ctx.db.query("SELECT count(*) AS n FROM ledger WHERE type = 'unit.repair_opened'")).rows[0].n).toBe(0);
});

it("runs a faulting repeat again, and blames the patch only after 2 faults and a passing tip", async () => {
    const { ctx, f, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    const bad = scriptCommitRuns(ctx.checker, { 1: "fail", 3: "fault", 4: "fault" }, FLAKY_TEST);
    expect(await landNext({ ...ctx, checker: bad })).toEqual({ kind: "rejected", submission: s });
    expect(await latestVerdict(t, s)).toMatchObject({ class: "REJECTED", reason: "resource", counts_against_account: false });
    expect(await ctx.repo.headOfMain()).toBe(f.head);
});

it("does not reject a suspect whose unit got a stop during the search", async () => {
    const { ctx, ann, owner } = t;
    const bomb = join(ctx.config.dataDir, "bomb");
    const s = await acceptedSubmission(t, ann, bombEdit(bomb));
    await writeFile(bomb, "");
    let calls = 0;
    const stopping: CheckerBackend = {
        checkSubmission: (r) => ctx.checker.checkSubmission(r),
        checkCommit: async (r) => { calls += 1; if (calls === 3) await stopUnit(ctx, owner.id, "U-calc-0001", { kind: "withdrawn" }); return ctx.checker.checkCommit(r); },
    };
    await landNext({ ...ctx, checker: stopping });
    expect(await submissionState(t, s)).toBe("cancelled");
    expect((await ctx.db.query("SELECT count(*) AS n FROM verdicts WHERE submission = $1 AND class = 'REJECTED'", [s])).rows[0].n).toBe(0);
});

it("does not stop, and does not blame a patch, when a run of the search has a disk_low fault", async () => {
    const { ctx, f, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    let calls = 0;
    const low: CheckerBackend = {
        checkSubmission: (r) => ctx.checker.checkSubmission(r),
        checkCommit: async (r) => { calls += 1; return calls === 3 ? diskLow().checkCommit(r) : calls === 1 ? alwaysRejects(ctx.checker).checkCommit(r) : ctx.checker.checkCommit(r); },
    };
    expect(await landNext({ ...ctx, checker: low })).toEqual({ kind: "idle" });   // gate fails, tip passes, the repeat is disk_low
    expect(calls).toBe(3);
    expect(await submissionState(t, s)).toBe("accepted");
    expect((await landerState(ctx)).stopped).toBe(false);
    expect(await ctx.repo.headOfMain()).toBe(f.head);
});
