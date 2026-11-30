import { afterEach, beforeEach, expect, it } from "vitest";
import type { PathClass } from "../src/guard";
import { landingRule, landNext } from "../src/lander";
import { PROJECTION_TABLES, rebuildProjections, record } from "../src/ledger";
import { stopUnit } from "../src/stops";
import { loadManifestAt } from "../src/units";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul, writeSub } from "./helpers/edits";
import { beforeRun } from "./helpers/faults";
import { alertKinds, acceptedSubmission, projectionRows, setPublic, submissionState, takeUnit, wipeProjections } from "./helpers/scenario";
import { sweepHolds } from "../src/holds";

let t: TestCtx;
beforeEach(async () => { t = await testCtx(); await t.postFixtureUnits(); });
afterEach(async () => { await t.drop(); });

const waitingRow = async (id: string): Promise<Record<string, any>> =>
    (await t.ctx.db.query("SELECT state, wait_until FROM submissions WHERE id = $1", [id])).rows[0];

it.each([
    [false, "contained", "land"], [false, "native", "land"], [false, "protected", "land"],
    [true, "contained", "needs_review"], [true, "native", "needs_review"], [true, "protected", "needs_review"],
    [false, null, "needs_review"], [false, "judge", "needs_review"], [false, "forbidden", "needs_review"],
    [true, null, "needs_review"],
])("public = %s, class %s gives %s", async (pub, pathClass, want) => {
    const manifest = await loadManifestAt(t.ctx, t.f.head);
    expect(landingRule({ ...manifest, public: pub }, pathClass as PathClass | null)).toBe(want);
});

it("keeps a patch that was accepted while the project was private out of main after it became public", async () => {
    const s = await acceptedSubmission(t, t.ann, writeMul);
    await setPublic(t);
    expect(await landNext(t.ctx)).toEqual({ kind: "idle" });
    expect(await submissionState(t, s)).toBe("waiting");
    expect(await alertKinds(t)).toEqual(["needs_review"]);
    expect(await t.ctx.repo.readFile(await t.ctx.repo.headOfMain(), "src/ops/mul.mjs")).toBeNull();
    // The alert names the submission and the unit. The wait ends 72 hours after the pass.
    const alert = (await t.ctx.db.query("SELECT data FROM alerts")).rows[0].data;
    expect(alert).toEqual({ submission: s, unit: "U-calc-0001" });
    expect(new Date((await waitingRow(s)).wait_until).getTime()).toBe(t.ctx.clock().getTime() + 259200 * 1000);
    // A second pass records no second wait and no second alert.
    expect(await landNext(t.ctx)).toEqual({ kind: "idle" });
    expect(await alertKinds(t)).toEqual(["needs_review"]);
});

it("makes a waiting patch stale after 72 hours and ends its hold", async () => {
    const s = await acceptedSubmission(t, t.ann, writeMul);
    await setPublic(t);
    await landNext(t.ctx);
    t.advance(259200);
    expect(await sweepHolds(t.ctx)).toBe(0);
    t.advance(1);
    expect(await sweepHolds(t.ctx)).toBe(1);
    expect(await submissionState(t, s)).toBe("stale");
    expect((await takeUnit(t, t.bob)).unit).toMatchObject({ id: "U-calc-0001", dead: [{ reason: "stale" }] });
});

it("does not land a patch whose unit got a stop during the gate run of its batch", async () => {
    const { ctx, owner } = t;
    const s1 = await acceptedSubmission(t, t.ann, writeMul);
    const s2 = await acceptedSubmission(t, t.bob, writeSub);
    const withdraw = () => stopUnit(ctx, owner.id, "U-calc-0002", { kind: "withdrawn" });
    expect(await landNext({ ...ctx, checker: beforeRun(ctx.checker, "commit", withdraw) }))
        .toMatchObject({ kind: "landed", submissions: [s1] });
    expect(await submissionState(t, s2)).toBe("cancelled");
    const head = await ctx.repo.headOfMain();
    expect(await ctx.repo.readFile(head, "src/ops/sub.mjs")).toBeNull();
    expect(await ctx.repo.readFile(head, "src/ops/mul.mjs")).not.toBeNull();
});

it("lands a waiting patch when the rule now says land", async () => {
    const { ctx } = t;
    const s = await acceptedSubmission(t, t.ann, writeMul);
    // A project that is private again cannot come from a change (an owner change needs a private project), so the
    // test puts the submission in `waiting` by the event itself.
    await recordWaiting(s);
    expect(await submissionState(t, s)).toBe("waiting");
    expect(await landNext(ctx)).toMatchObject({ kind: "landed", submissions: [s] });
    expect(await submissionState(t, s)).toBe("landed");
    expect((await waitingRow(s)).wait_until).toBeNull();
    expect(await alertKinds(t)).toEqual([]);
});

it("moves a patch to waiting, and not to main, when its class stops qualifying during the gate run", async () => {
    const { ctx } = t;
    const s1 = await acceptedSubmission(t, t.ann, writeMul);
    const s2 = await acceptedSubmission(t, t.bob, writeSub);
    // The newest ACCEPTED verdict of s2 gets a class that never lands. The change comes while the gate runs.
    const change = () => ctx.db.query("UPDATE verdicts SET path_class = 'judge' WHERE submission = $1", [s2]);
    expect(await landNext({ ...ctx, checker: beforeRun(ctx.checker, "commit", change) }))
        .toMatchObject({ kind: "landed", submissions: [s1] });
    expect(await submissionState(t, s2)).toBe("waiting");
    expect(await alertKinds(t)).toEqual(["needs_review"]);
    expect(await ctx.repo.readFile(await ctx.repo.headOfMain(), "src/ops/sub.mjs")).toBeNull();
});

it("returns idle when the last read empties the batch", async () => {
    const { ctx, owner } = t;
    const s = await acceptedSubmission(t, t.ann, writeMul);
    const withdraw = () => stopUnit(ctx, owner.id, "U-calc-0001", { kind: "withdrawn" });
    expect(await landNext({ ...ctx, checker: beforeRun(ctx.checker, "commit", withdraw) })).toEqual({ kind: "idle" });
    expect(await submissionState(t, s)).toBe("cancelled");
    expect(await ctx.repo.readFile(await ctx.repo.headOfMain(), "src/ops/mul.mjs")).toBeNull();
});

it("rebuilds the waiting and stale states from the ledger", async () => {
    const { ctx } = t;
    await acceptedSubmission(t, t.ann, writeMul);
    await setPublic(t);
    await landNext(ctx);
    const waiting = await projectionRows(t);
    expect(waiting.submissions.map((row) => row.state)).toEqual(["waiting"]);
    await wipeProjections(t);
    await rebuildProjections(ctx.db);
    expect(await projectionRows(t)).toEqual(waiting);
    t.advance(259201);
    await sweepHolds(ctx);
    const stale = await projectionRows(t);
    expect(stale.submissions.map((row) => row.state)).toEqual(["stale"]);
    await wipeProjections(t);
    await rebuildProjections(ctx.db);
    expect(await projectionRows(t)).toEqual(stale);
    expect(PROJECTION_TABLES).toContain("submissions");
});

/** Records `submission.waiting` for a submission in `accepted`, as the lander does. */
async function recordWaiting(submission: string): Promise<void> {
    const until = new Date(t.ctx.clock().getTime() + 259200 * 1000).toISOString();
    const client = await t.ctx.db.connect();
    try {
        await record(client, t.ctx.config.projectId, "system", { type: "submission.waiting", subject: submission, data: { cause: "needs_review", until } }, t.ctx.clock());
    } finally {
        client.release();
    }
}
