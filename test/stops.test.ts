import { afterEach, beforeEach, expect, it } from "vitest";
import type { CheckerBackend } from "../src/check/checker";
import { beat, join, next } from "../src/desk";
import { createApp } from "../src/http/app";
import { processNextSubmission } from "../src/intake";
import { rebuildProjections } from "../src/ledger";
import { LANDER_LOCK, landerState, landNext } from "../src/lander";
import { lockProject, resumePart, resumeUnit, stopUnit, stopUnitTx } from "../src/stops";
import { status, storePatchForLease } from "../src/submit";
import { postUnit } from "../src/units";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul } from "./helpers/edits";
import { pushForeignCommit } from "./helpers/repo";
import { beforeRun } from "./helpers/faults";
import {
    joinInput,
    landUnit1,
    projectLockWaiters,
    projectionRows,
    submissionState,
    submitPatch,
    takeUnit,
    unitRow,
    wipeProjections,
} from "./helpers/scenario";

let t: TestCtx;
beforeEach(async () => { t = await testCtx(); await t.postFixtureUnits(); });
afterEach(async () => { await t.drop(); });

it("withdraws the lease of a unit that gets a stop, tells the holder, and frees the scope lock", async () => {
    const u = await testCtx();
    await postUnit(u.ctx, u.owner.id, u.unit1, [{ name: "mul.test.mjs", content: u.mulTest }]);
    await postUnit(u.ctx, u.owner.id, u.unit3, []);
    const a = await takeUnit(u, u.ann);                                          // unit 1
    const jb = await join(u.ctx, u.bob.id, joinInput);
    expect(await next(u.ctx, u.bob.id, jb.session, {})).toMatchObject({ kind: "none" });   // unit 3 overlaps unit 1
    await stopUnit(u.ctx, u.owner.id, "U-calc-0001", { kind: "paused" });
    expect(await beat(u.ctx, a.lease.token)).toEqual({ stop: "withdrawn" });
    await expect(storePatchForLease(u.ctx, a.lease.token, Buffer.from("x"))).rejects.toMatchObject({ code: "stopped" });
    expect(await unitRow(u, "U-calc-0001")).toMatchObject({ status: "ready", stop: "paused", stop_reason: null });
    expect(await next(u.ctx, u.bob.id, jb.session, {})).toMatchObject({ kind: "unit", unit: { id: "U-calc-0003" } });
    expect((await status(u.ctx, u.ann.id, a.session, {})).inbox)
        .toEqual([{ kind: "notice", data: { unit: "U-calc-0001", stop: "paused", reason: null } }]);
    await u.drop();
});

it("answers 409 to an upload on a withdrawn lease", async () => {
    const { ctx, ann, owner } = t;
    const n = await takeUnit(t, ann);
    await stopUnit(ctx, owner.id, "U-calc-0001", { kind: "withdrawn" });
    const res = await createApp(ctx).request(`/v1/leases/${n.lease.id}/patch`, { method: "PUT", body: "x",
        headers: { authorization: `Bearer ${n.lease.token}` } });
    expect(res.status).toBe(409);
});

it("cancels each live submission of the unit, and a cancelled patch can be submitted again", async () => {
    const { ctx, f, ann, owner } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    await stopUnit(ctx, owner.id, "U-calc-0001", { kind: "blocked", reason: "needs_decision" });
    expect(await submissionState(t, s.submission)).toBe("cancelled");
    expect(await processNextSubmission(ctx)).toEqual({ kind: "idle" });
    await resumeUnit(ctx, owner.id, "U-calc-0001");
    const again = await submitPatch(t, ann, await f.makePatch(writeMul));
    expect(again.submission).not.toBe(s.submission);
    expect(await submissionState(t, again.submission)).toBe("queued");
});

it("does not record the verdict of a check that ends after a stop of its unit", async () => {
    const { ctx, f, ann, owner } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    const withdraw = () => stopUnit(ctx, owner.id, "U-calc-0001", { kind: "withdrawn" });
    expect(await processNextSubmission({ ...ctx, checker: beforeRun(ctx.checker, "submission", withdraw) }))
        .toEqual({ kind: "idle" });
    expect(await submissionState(t, s.submission)).toBe("cancelled");
    expect((await ctx.db.query("SELECT count(*) AS n FROM verdicts")).rows[0].n).toBe(0);
});

it("records no verdict and does not deadlock when a stop takes the project lock while the intake records", async () => {
    const { ctx, f, ann, owner } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    const holder = await ctx.db.connect();
    let stopper: Promise<void> = Promise.resolve();
    const checker: CheckerBackend = {
        checkSubmission: async (req) => {
            const v = await ctx.checker.checkSubmission(req);
            await holder.query("BEGIN");
            await lockProject(holder, ctx.config.projectId);
            stopper = (async () => {
                await expect.poll(() => projectLockWaiters(t), { timeout: 10000 }).toBeGreaterThanOrEqual(1);   // the intake waits
                await stopUnitTx(ctx, holder, owner.id, "U-calc-0001", { kind: "withdrawn" });
                await holder.query("COMMIT");
            })();
            return v;
        },
        checkCommit: (r) => ctx.checker.checkCommit(r),
    };
    try {
        expect(await processNextSubmission({ ...ctx, checker })).toEqual({ kind: "idle" });
        await stopper;
        expect(await submissionState(t, s.submission)).toBe("cancelled");
        expect((await ctx.db.query("SELECT count(*) AS n FROM verdicts")).rows[0].n).toBe(0);
    } finally {
        holder.release(true);
    }
});

it("keeps a withdrawn unit final, and refuses a stop on a landed unit", async () => {
    const { ctx, ann, owner } = t;
    await stopUnit(ctx, owner.id, "U-calc-0002", { kind: "withdrawn" });
    await expect(resumeUnit(ctx, owner.id, "U-calc-0002")).rejects.toMatchObject({ code: "state" });
    await landUnit1(t, ann);
    await expect(stopUnit(ctx, owner.id, "U-calc-0001", { kind: "paused" })).rejects.toMatchObject({ code: "state" });
});

it("rebuilds the stops from the ledger", async () => {
    const { ctx, owner } = t;
    await stopUnit(ctx, owner.id, "U-calc-0001", { kind: "blocked", reason: "missing_dependency" });
    const before = await projectionRows(t);
    await wipeProjections(t);
    await rebuildProjections(ctx.db);
    expect(await projectionRows(t)).toEqual(before);
    expect(await unitRow(t, "U-calc-0001")).toMatchObject({ stop: "blocked", stop_reason: "missing_dependency", status: "ready" });
});

it("refuses to resume the lander while a pass holds the lander lock; twin: it resumes after the pass", async () => {
    const u = await testCtx();
    try {
        await landerState(u.ctx);                                                   // the lander knows the head
        await pushForeignCommit(u.f);
        expect(await landNext(u.ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
        const pass = await u.ctx.db.connect();
        try {
            await pass.query(`SELECT pg_advisory_lock(${LANDER_LOCK})`, [u.ctx.config.projectId]);
            await expect(resumePart(u.ctx, u.owner.id, "lander")).rejects.toMatchObject({ code: "busy" });
            expect((await landerState(u.ctx)).stopped).toBe(true);
            await pass.query(`SELECT pg_advisory_unlock(${LANDER_LOCK})`, [u.ctx.config.projectId]);
        } finally {
            pass.release();
        }
        await resumePart(u.ctx, u.owner.id, "lander");                                       // twin
        expect((await landerState(u.ctx)).stopped).toBe(false);
    } finally {
        await u.drop();
    }
});
