import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { CheckerBackend } from "../src/check/checker";
import type { CommitCheckRequest } from "../src/check/checker";
import { CheckerStopped } from "../src/check/localChecker";
import { processNextSubmission, requeueStuck } from "../src/intake";
import { sweepHolds } from "../src/holds";
import { rebuildProjections } from "../src/ledger";
import { resumePart } from "../src/stops";
import { status } from "../src/submit";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul, writeMulAsAdd, writeSub } from "./helpers/edits";
import { alwaysFaults, diskLow, spyChecker } from "./helpers/faults";
import { alertKinds, FAULT, latestVerdict, markChecking, submissionState, submitPatch, takeUnit, unitRow, unitStatus } from "./helpers/scenario";
import { pushCommitWith } from "./helpers/repo";
import { withPrivateTmp } from "./helpers/tmp";

let t: TestCtx;
beforeEach(async () => { t = await testCtx(); await t.postFixtureUnits(); });
afterEach(async () => { await t.drop(); });

it("checks a queued submission, records the verdict, and tells the author one time", async () => {
    const { ctx, f, ann } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    expect(await processNextSubmission(ctx)).toEqual({ kind: "checked", submission: s.submission, verdict: "ACCEPTED" });
    const st = await status(ctx, ann.id, s.session, {});
    expect(st.submissions[0]).toMatchObject({ id: s.submission, state: "accepted", verdict: { class: "ACCEPTED" } });
    expect(st.inbox).toEqual([{ kind: "verdict", data: expect.objectContaining({ submission: s.submission, class: "ACCEPTED" }) }]);
    expect((await status(ctx, ann.id, s.session, {})).inbox).toEqual([]);
    expect(await processNextSubmission(ctx)).toEqual({ kind: "idle" });
});

it("does not make a second inbox row when the projections are rebuilt", async () => {
    const { ctx, f, ann } = t;
    await submitPatch(t, ann, await f.makePatch(writeMul));
    await processNextSubmission(ctx);
    await rebuildProjections(ctx.db);
    expect((await ctx.db.query("SELECT count(*) AS n FROM inbox")).rows[0].n).toBe(1);
});

it("frees the unit after a rejection and records a typed dead entry", async () => {
    const { ctx, f, ann, bob } = t;
    await submitPatch(t, ann, await f.makePatch(writeMulAsAdd));
    expect(await processNextSubmission(ctx)).toMatchObject({ kind: "checked", verdict: "REJECTED" });
    expect(await unitStatus(t, "U-calc-0001")).toBe("held");
    t.advance(1801);
    await sweepHolds(ctx);
    expect((await takeUnit(t, bob)).unit.dead).toEqual([{ reason: "rejected", tests: ["tests/units/U-calc-0001/mul.test.mjs::mul 2 3"] }]);
});

it("puts a submission back in the queue when the hub stopped during its check", async () => {
    const { ctx, f, ann, advance } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    await markChecking(t, s.submission);
    expect(await processNextSubmission(ctx)).toEqual({ kind: "idle" });
    advance(600);
    expect(await requeueStuck(ctx, 600)).toBe(0);
    advance(1);
    expect(await requeueStuck(ctx, 600)).toBe(1);
    expect(await processNextSubmission(ctx)).toMatchObject({ kind: "checked", submission: s.submission });
});

it("keeps the log tail out of the ledger and gives it to the author", async () => {
    const { ctx, f, ann } = t;
    const marker = `log-marker-${randomUUID()}`;
    const noisy: CheckerBackend = {
        checkSubmission: async (req) => ({ ...(await ctx.checker.checkSubmission(req)), logTail: `before ${marker} after` }),
        checkCommit: (req) => ctx.checker.checkCommit(req),
    };
    const s = await submitPatch(t, ann, await f.makePatch(writeMulAsAdd));
    expect(await processNextSubmission({ ...ctx, checker: noisy })).toMatchObject({ kind: "checked", verdict: "REJECTED" });
    const ledger = (await ctx.db.query("SELECT data::text AS d FROM ledger ORDER BY seq")).rows.map((r) => r.d).join("\n");
    expect(ledger).not.toContain(marker);
    expect(ledger).not.toContain("logTail");
    const tail = async () => (await status(ctx, ann.id, s.session, {})).submissions[0].verdict?.logTail;
    expect(await tail()).toBe(`before ${marker} after`);
    await rebuildProjections(ctx.db);
    expect(await tail()).toBe(`before ${marker} after`);
});

const faultCount = async (id: string): Promise<number> =>
    (await t.ctx.db.query("SELECT fault_count FROM submissions WHERE id = $1", [id])).rows[0].fault_count;

it("records a verdict for a patch whose code makes a directory with mode 000", async () => {
    const { ctx, f, ann } = t;
    const s = await submitPatch(t, ann, await f.makePatch(async (dir) => {
        await writeFile(join(dir, "src/ops/mul.mjs"),
            `import fs from "node:fs"; try { fs.mkdirSync("d"); fs.writeFileSync("d/f", "x"); fs.chmodSync("d", 0); } catch {}\nexport default (a, b) => a * b;\n`);
    }));
    const { result } = await withPrivateTmp(() => processNextSubmission(ctx));
    expect(result).toEqual({ kind: "checked", submission: s.submission, verdict: "ACCEPTED" });
    expect(await submissionState(t, s.submission)).toBe("accepted");
});

it("counts an exception of the checker as a fault, and after 2 faults with a passing base gives REJECTED resource", async () => {
    const { ctx, f, ann } = t;
    const throwing: CheckerBackend = {
        checkSubmission: async () => { throw new Error("git broke"); },
        checkCommit: (r) => ctx.checker.checkCommit(r),
    };
    const c2 = { ...ctx, checker: throwing };
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    expect(await processNextSubmission(c2)).toEqual({ kind: "fault", submission: s.submission });
    expect(await submissionState(t, s.submission)).toBe("queued");
    expect(await faultCount(s.submission)).toBe(1);
    expect(await processNextSubmission(c2)).toEqual({ kind: "checked", submission: s.submission, verdict: "REJECTED" });
    expect(await latestVerdict(t, s.submission)).toMatchObject({ class: "REJECTED", reason: "resource" });
});

it("does not record an old result after the submission was requeued and taken again", async () => {
    const { ctx, f, ann, advance } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    const gated = (gate: Promise<void>, verdict?: "REJECTED"): CheckerBackend => ({
        checkSubmission: async (req) => {
            await gate;
            const v = await ctx.checker.checkSubmission(req);
            return verdict ? { ...v, class: verdict, reason: "test_failed" } : v;
        },
        checkCommit: (req) => ctx.checker.checkCommit(req),
    });
    let release1!: () => void;
    let release2!: () => void;
    const gate1 = new Promise<void>((r) => { release1 = r; });
    const gate2 = new Promise<void>((r) => { release2 = r; });
    const first = processNextSubmission({ ...ctx, checker: gated(gate1, "REJECTED") });   // worker 1: the hub thinks it is dead
    await expect.poll(() => submissionState(t, s.submission)).toBe("checking");
    advance(601);
    expect(await requeueStuck(ctx, 600)).toBe(1);
    const second = processNextSubmission({ ...ctx, checker: gated(gate2) });              // worker 2 takes it again
    await expect.poll(() => submissionState(t, s.submission)).toBe("checking");
    release1();
    expect(await first).toEqual({ kind: "idle" });
    release2();
    expect(await second).toEqual({ kind: "checked", submission: s.submission, verdict: "ACCEPTED" });
    expect((await ctx.db.query("SELECT count(*) AS n FROM verdicts")).rows[0].n).toBe(1);
});

it("gives two different submissions to two workers that claim at the same instant", async () => {
    const { ctx, f, ann, bob } = t;
    const a = await submitPatch(t, ann, await f.makePatch(writeMul));
    const b = await submitPatch(t, bob, await f.makePatch(async (dir) => {
        await writeFile(join(dir, "src/ops/sub.mjs"), "export default (a, b) => a - b;\n");
    }));
    const results = await Promise.all([processNextSubmission(ctx), processNextSubmission(ctx)]);
    expect(results.map((r) => ("submission" in r ? r.submission : "idle")).sort()).toEqual([a.submission, b.submission].sort());
    expect((await ctx.db.query("SELECT count(*) AS n FROM verdicts")).rows[0].n).toBe(2);
});

it("checks a submission with the manifest of its base, not of the head of main", async () => {
    const { ctx, f, ann } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    // The head of main now has a check that writes no verdict file.
    const manifest = (await ctx.repo.readFile(f.head, "swarm/project.toml"))!.toString()
        .replace('command = ["node", "swarm/check.mjs"]', 'command = ["node", "-e", "0"]');
    await pushCommitWith(f, "swarm/project.toml", manifest, "owner changes the check");
    expect(await processNextSubmission(ctx)).toEqual({ kind: "checked", submission: s.submission, verdict: "ACCEPTED" });
});

it("does not wait for a submission that another session holds locked, and takes the next one", async () => {
    const { ctx, f, ann, bob } = t;
    const a = await submitPatch(t, ann, await f.makePatch(writeMul));
    const b = await submitPatch(t, bob, await f.makePatch(async (dir) => {
        await writeFile(join(dir, "src/ops/sub.mjs"), "export default (a, b) => a - b;\n");
    }));
    const holder = await ctx.db.connect();
    try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM submissions WHERE id = $1 FOR UPDATE", [a.submission]);
        const claim = processNextSubmission(ctx);
        const first = await Promise.race([claim, new Promise((r) => setTimeout(() => r("waits"), 5000))]);
        await holder.query("ROLLBACK");
        await claim;
        expect(first).toMatchObject({ kind: "checked", submission: b.submission });
    } finally {
        holder.release();
    }
}, 60000);

it("puts the submission back in queued with no fault when the hub stops during the check (I5 c)", async () => {
    const { ctx, f, ann } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    const stopping: CheckerBackend = {
        checkSubmission: async () => { throw new CheckerStopped(); },
        checkCommit: async () => { throw new CheckerStopped(); },
    };
    expect(await processNextSubmission({ ...ctx, checker: stopping })).toEqual({ kind: "idle" });
    const row = (await ctx.db.query("SELECT state, fault_count FROM submissions WHERE id = $1", [s.submission])).rows[0];
    expect(row).toEqual({ state: "queued", fault_count: 0 });
    const last = (await ctx.db.query("SELECT type, data FROM ledger WHERE subject = $1 ORDER BY seq DESC LIMIT 1", [s.submission])).rows[0];
    expect(last).toEqual({ type: "submission.requeued", data: { cause: "restart" } });
    expect(await processNextSubmission(ctx)).toMatchObject({ kind: "checked", submission: s.submission, verdict: "ACCEPTED" });
});

it("gives the author the path class of the patch in the status", async () => {
    const { ctx, f, ann } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    await processNextSubmission(ctx);
    const st = await status(ctx, ann.id, s.session, { submissionId: s.submission });
    expect(st.submissions[0].verdict).toMatchObject({ class: "ACCEPTED", pathClass: "native" });
});

it("checks a submission against the expected tests of its unit", async () => {
    const { ctx, f, ann } = t;
    const spy = spyChecker(ctx.checker);
    await submitPatch(t, ann, await f.makePatch(writeMul));
    await processNextSubmission({ ...ctx, checker: spy.checker });
    expect(spy.submissionRuns.map((r) => r.expectedTests)).toEqual([["tests/units/U-calc-0001/mul.test.mjs::mul 2 3"]]);
});

it("puts the submission back in queued with no fault when the checker has a disk_low fault (W2)", async () => {
    const { ctx, f, ann } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    // Three results are more than the limit of 2 faults: a disk_low fault does not count.
    for (let i = 0; i < 3; i++) {
        expect(await processNextSubmission({ ...ctx, checker: diskLow() })).toEqual({ kind: "idle" });
        const row = (await ctx.db.query("SELECT state, fault_count FROM submissions WHERE id = $1", [s.submission])).rows[0];
        expect(row).toEqual({ state: "queued", fault_count: 0 });
    }
    const last = (await ctx.db.query("SELECT type, data FROM ledger WHERE subject = $1 ORDER BY seq DESC LIMIT 1", [s.submission])).rows[0];
    expect(last).toEqual({ type: "submission.requeued", data: { cause: "restart" } });
    expect(await processNextSubmission(ctx)).toMatchObject({ kind: "checked", submission: s.submission, verdict: "ACCEPTED" });
});

it("supersedes a submission whose unit is obsolete on its base, and blocks the unit", async () => {
    const { ctx, f, ann } = t;
    await pushCommitWith(f, "src/ops/mul.mjs", "export default (a, b) => a * b;\n", "mul by another path");
    const head = await ctx.repo.headOfMain();
    const s = await submitPatch(t, ann, await f.makePatch(async (dir) => {
        await writeFile(join(dir, "src/ops/mul.mjs"), "export default (a, b) => b * a;\n");
    }));
    expect(await processNextSubmission(ctx)).toEqual({ kind: "superseded", submission: s.submission });
    expect(await submissionState(t, s.submission)).toBe("superseded");
    expect(await unitRow(t, "U-calc-0001")).toMatchObject({ status: "ready", stop: "blocked", stop_reason: "obsolete" });
    expect((await ctx.db.query("SELECT class FROM base_checks WHERE base_commit = $1", [head])).rows).toEqual([{ class: "ACCEPTED" }]);
});

it("counts a run on the base that the table does not accept as a fault, and caches nothing", async () => {
    const { ctx, f, ann } = t;
    await pushCommitWith(f, "README.md", "calc\n", "docs");
    const head = await ctx.repo.headOfMain();
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    const odd: CheckerBackend = {
        checkSubmission: (r) => ctx.checker.checkSubmission(r),
        checkCommit: async () => ({ ...FAULT, class: "REJECTED", reason: "resource" }),
    };
    expect(await processNextSubmission({ ...ctx, checker: odd })).toEqual({ kind: "fault", submission: s.submission });
    expect((await ctx.db.query("SELECT count(*)::int AS n FROM base_checks WHERE base_commit = $1", [head])).rows[0].n).toBe(0);
});

it("runs the check on the base one time for each pair of base commit and bundle", async () => {
    const { ctx, f, ann } = t;
    const spy = spyChecker(ctx.checker);
    const c2 = { ...ctx, checker: spy.checker };
    await submitPatch(t, ann, await f.makePatch(writeMulAsAdd));
    await processNextSubmission(c2);                                       // f.head was checked at posting time
    expect(spy.commitRuns).toHaveLength(0);
    await pushCommitWith(f, "README.md", "calc\n", "docs");
    await submitPatch(t, ann, await f.makePatch(writeMulAsAdd));            // the repair lease, on the new head
    await processNextSubmission(c2);
    await submitPatch(t, ann, await f.makePatch(writeMulAsAdd));            // a second repair, on the same head
    await processNextSubmission(c2);
    expect(spy.commitRuns).toHaveLength(1);
});

it("rejects with reason resource when two runs fault and the base passes its run", async () => {
    const { ctx, f, ann } = t;
    const c2 = { ...ctx, checker: { checkSubmission: async () => FAULT, checkCommit: (r: CommitCheckRequest) => ctx.checker.checkCommit(r) } };
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    expect(await processNextSubmission(c2)).toEqual({ kind: "fault", submission: s.submission });
    expect(await processNextSubmission(c2)).toEqual({ kind: "checked", submission: s.submission, verdict: "REJECTED" });
    expect(await latestVerdict(t, s.submission)).toMatchObject({ class: "REJECTED", reason: "resource", failures: [{ name: "fault_twice" }] });
    expect(await unitStatus(t, "U-calc-0001")).toBe("held");
});

it("keeps the submission in checking during the run on the base, so a crash there can be requeued", async () => {
    const { ctx, f, ann } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    let stateDuringBaseRun = "";
    const c2 = { ...ctx, checker: {
        checkSubmission: async () => FAULT,
        checkCommit: async (r: CommitCheckRequest) => { stateDuringBaseRun = await submissionState(t, s.submission); return ctx.checker.checkCommit(r); },
    } };
    await processNextSubmission(c2);
    await processNextSubmission(c2);
    expect(stateDuringBaseRun).toBe("checking");
});

it("stops the intake and alerts the owner, with no blame, when the base also faults", async () => {
    const { ctx, f, ann, bob, owner } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    await submitPatch(t, bob, await f.makePatch(writeSub));
    const c2 = { ...ctx, checker: alwaysFaults() };
    expect(await processNextSubmission(c2)).toEqual({ kind: "fault", submission: s.submission });
    expect(await processNextSubmission(c2)).toEqual({ kind: "stopped", cause: "checker_fault" });
    expect(await processNextSubmission(ctx)).toEqual({ kind: "stopped", cause: "checker_fault" });
    expect(await submissionState(t, s.submission)).toBe("queued");
    expect((await ctx.db.query("SELECT count(*)::int AS n FROM verdicts")).rows[0].n).toBe(0);
    expect(await alertKinds(t)).toEqual(["intake_stopped"]);
    await resumePart(ctx, owner.id, "intake");
    expect(await processNextSubmission(ctx)).toEqual({ kind: "checked", submission: s.submission, verdict: "ACCEPTED" });
});

it("gives the fault count 0 again after the cause checker_fault, also after a rebuild", async () => {
    const { ctx, f, ann } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    const c2 = { ...ctx, checker: alwaysFaults() };
    await processNextSubmission(c2);
    await processNextSubmission(c2);
    expect(await faultCount(s.submission)).toBe(0);
    await rebuildProjections(ctx.db);
    expect(await faultCount(s.submission)).toBe(0);
    expect(await submissionState(t, s.submission)).toBe("queued");
});

it("does not count a disk_low result of the run on the base as a fault of the submission", async () => {
    const { ctx, f, ann } = t;
    await pushCommitWith(f, "README.md", "calc\n", "docs");
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    const low: CheckerBackend = {
        checkSubmission: (r) => ctx.checker.checkSubmission(r),
        checkCommit: (r) => diskLow().checkCommit(r),
    };
    expect(await processNextSubmission({ ...ctx, checker: low })).toEqual({ kind: "idle" });
    expect(await faultCount(s.submission)).toBe(0);
    expect(await submissionState(t, s.submission)).toBe("queued");
});
