import { afterEach, beforeEach, expect, it } from "vitest";
import { expireLeases, join, next } from "../src/desk";
import { sweepHolds } from "../src/holds";
import { processNextSubmission } from "../src/intake";
import { rebuildProjections } from "../src/ledger";
import { lockProject, resumeUnit, stopUnit, stopUnitTx } from "../src/stops";
import { removeEndedUploads, storePatchForLease, submit } from "../src/submit";
import { postUnit } from "../src/units";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul, writeMulAsAdd } from "./helpers/edits";
import {
    joinInput,
    leaseState,
    projectLockWaiters,
    projectionRows,
    rejectedSubmission,
    takeUnit,
    unitRow,
    unitStatus,
} from "./helpers/scenario";

let t: TestCtx;
beforeEach(async () => { t = await testCtx(); await t.postFixtureUnits(); });
afterEach(async () => { await t.drop(); });

const MUL = "tests/units/U-calc-0001/mul.test.mjs::mul 2 3";

it("keeps the unit for its author after a rejection, and gives the author a repair lease first", async () => {
    const { ann, bob } = t;
    await rejectedSubmission(t, ann, writeMulAsAdd);
    expect(await unitStatus(t, "U-calc-0001")).toBe("held");
    expect((await takeUnit(t, bob)).unit.id).toBe("U-calc-0002");
    expect((await takeUnit(t, ann)).unit.id).toBe("U-calc-0001");         // a new session of the author
    expect(await unitRow(t, "U-calc-0001")).toMatchObject({ repair_account: null, repair_until: null });
});

it("gives the repair lease also to an author at the lease limit", async () => {
    const u = await testCtx();
    try {
        await postUnit(u.ctx, u.owner.id, u.unit1, [{ name: "mul.test.mjs", content: u.mulTest }]);
        await postUnit(u.ctx, u.owner.id, u.unit2, [{ name: "sub.test.mjs", content: u.subTest }]);
        await postUnit(u.ctx, u.owner.id, { ...u.unit3, id: "U-calc-0007", scopeWrite: ["lib/"] }, []);
        const j = await join(u.ctx, u.ann.id, joinInput);
        const n1 = await next(u.ctx, u.ann.id, j.session, {});                      // unit 1
        if (n1.kind !== "unit") throw new Error("expected unit 1");
        const { patchSha256 } = await storePatchForLease(u.ctx, n1.lease.token, await u.f.makePatch(writeMulAsAdd));
        await submit(u.ctx, n1.lease.token, { patchSha256, baseCommit: u.f.head, localCheck: "failed" });
        expect(await next(u.ctx, u.ann.id, j.session, { another: true })).toMatchObject({ kind: "unit", unit: { id: "U-calc-0002" } });
        expect(await next(u.ctx, u.ann.id, j.session, { another: true })).toMatchObject({ kind: "unit", unit: { id: "U-calc-0007" } });
        expect(await processNextSubmission(u.ctx)).toMatchObject({ kind: "checked", verdict: "REJECTED" });   // the window opens
        // ann now holds 2 active leases, the limit; the repair lease still comes first
        expect(await next(u.ctx, u.ann.id, j.session, { another: true })).toMatchObject({ kind: "unit", unit: { id: "U-calc-0001" } });
    } finally {
        await u.drop();
    }
});

it("ends the window after 30 minutes, records the failed tests, and frees the scope lock", async () => {
    const { ctx, ann, bob, advance } = t;
    await rejectedSubmission(t, ann, writeMulAsAdd);
    advance(1800);
    expect(await sweepHolds(ctx)).toBe(0);
    advance(1);
    expect(await sweepHolds(ctx)).toBe(1);
    expect(await unitStatus(t, "U-calc-0001")).toBe("ready");
    expect((await takeUnit(t, bob)).unit).toMatchObject({ id: "U-calc-0001", dead: [{ reason: "rejected", tests: [MUL] }] });
});

it("ends a window that is past its time at the next grant, also when no sweep ran", async () => {
    const { ann, bob, advance } = t;
    await rejectedSubmission(t, ann, writeMulAsAdd);
    advance(1801);
    expect((await takeUnit(t, bob)).unit.id).toBe("U-calc-0001");
});

it("does not give the repair lease to another account, and not after the window", async () => {
    const { ann, bob, cat, advance } = t;
    await rejectedSubmission(t, ann, writeMulAsAdd);
    expect((await takeUnit(t, bob)).unit.id).toBe("U-calc-0002");
    advance(1801);
    // The window is over: ann has no priority, and the unit is open for the next account in posting order.
    expect((await takeUnit(t, cat)).unit.id).toBe("U-calc-0001");
});

it("rebuilds the repair columns and the end of the window from the ledger", async () => {
    const { ctx, ann, advance } = t;
    await rejectedSubmission(t, ann, writeMulAsAdd);
    const open = await projectionRows(t);
    expect(open.units.find((row) => row.id === "U-calc-0001")).toMatchObject({ status: "held", repair_account: ann.id });
    await rebuildProjections(ctx.db);
    expect(await projectionRows(t)).toEqual(open);
    advance(1801);
    await sweepHolds(ctx);
    const closed = await projectionRows(t);
    expect(closed.units.find((row) => row.id === "U-calc-0001")).toMatchObject({ status: "ready", repair_account: null });
    await rebuildProjections(ctx.db);
    expect(await projectionRows(t)).toEqual(closed);
});

it("ends the window when the unit gets a stop", async () => {
    const { ctx, owner, ann, bob } = t;
    await rejectedSubmission(t, ann, writeMulAsAdd);
    await stopUnit(ctx, owner.id, "U-calc-0001", { kind: "paused" });
    await resumeUnit(ctx, owner.id, "U-calc-0001");
    expect((await takeUnit(t, bob)).unit.id).toBe("U-calc-0001");
});

it("accepts a late submit on an expired lease when no newer lease exists, and checks it", async () => {
    const { ctx, f, ann, advance } = t;
    const n = await takeUnit(t, ann);
    const { patchSha256 } = await storePatchForLease(ctx, n.lease.token, await f.makePatch(writeMul));
    advance(901);
    await expireLeases(ctx);
    expect(await unitStatus(t, "U-calc-0001")).toBe("ready");
    const s = await submit(ctx, n.lease.token, { patchSha256, baseCommit: f.head, localCheck: "passed" });
    expect(await unitStatus(t, "U-calc-0001")).toBe("held");
    expect(await leaseState(t, n.lease.id)).toBe("expired");
    expect(await processNextSubmission(ctx)).toEqual({ kind: "checked", submission: s.submission, verdict: "ACCEPTED" });
});

it.each([
    ["a newer lease of the unit exists", "superseded"],
    ["the unit has a stop", "stopped"],
    ["the patch does not apply on its base", "does_not_apply"],
])("refuses a late submit when %s", async (cause, code) => {
    const { ctx, f, owner, ann, bob, advance } = t;
    const n = await takeUnit(t, ann);
    const bytes = cause.startsWith("the patch")
        ? Buffer.from("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-nope\n+yes\n")
        : await f.makePatch(writeMul);
    const { patchSha256 } = await storePatchForLease(ctx, n.lease.token, bytes);
    advance(901);
    await expireLeases(ctx);
    if (cause.startsWith("a newer")) await takeUnit(t, bob);
    if (cause.startsWith("the unit")) await stopUnit(ctx, owner.id, "U-calc-0001", { kind: "paused" });
    await expect(submit(ctx, n.lease.token, { patchSha256, baseCommit: f.head, localCheck: "passed" })).rejects.toMatchObject({ code });
});

it("does not deadlock when a stop takes the project lock while a submit runs, and refuses the submit", async () => {
    const { ctx, f, owner, ann } = t;
    const n = await takeUnit(t, ann);
    const { patchSha256 } = await storePatchForLease(ctx, n.lease.token, await f.makePatch(writeMul));
    const holder = await ctx.db.connect();
    try {
        await holder.query("BEGIN");
        await lockProject(holder, ctx.config.projectId);
        const submitting = submit(ctx, n.lease.token, { patchSha256, baseCommit: f.head, localCheck: "passed" });
        await expect.poll(() => projectLockWaiters(t), { timeout: 10000 }).toBeGreaterThanOrEqual(1);   // the submit waits
        await stopUnitTx(ctx, holder, owner.id, "U-calc-0001", { kind: "paused" });
        await holder.query("COMMIT");
        await expect(submitting).rejects.toMatchObject({ code: "stopped" });
        expect((await ctx.db.query("SELECT count(*) AS n FROM submissions")).rows[0].n).toBe(0);
    } finally {
        holder.release(true);
    }
});

it("refuses a late submit when another unit now holds an overlapping scope", async () => {
    const u = await testCtx();
    try {
        await postUnit(u.ctx, u.owner.id, u.unit1, [{ name: "mul.test.mjs", content: u.mulTest }]);
        await postUnit(u.ctx, u.owner.id, u.unit3, []);
        const n = await takeUnit(u, u.ann);
        const { patchSha256 } = await storePatchForLease(u.ctx, n.lease.token, await u.f.makePatch(writeMul));
        u.advance(901);
        await expireLeases(u.ctx);
        // Unit 1 is ready again, so the desk would give it to bob. A pause hides it while bob takes unit 3.
        await stopUnit(u.ctx, u.owner.id, "U-calc-0001", { kind: "paused" });
        expect((await takeUnit(u, u.bob)).unit.id).toBe("U-calc-0003");          // src/ops/ overlaps src/ops/mul.mjs
        await resumeUnit(u.ctx, u.owner.id, "U-calc-0001");
        await expect(submit(u.ctx, n.lease.token, { patchSha256, baseCommit: u.f.head, localCheck: "passed" }))
            .rejects.toMatchObject({ code: "scope" });
    } finally {
        await u.drop();
    }
});

it.each([
    ["a newer lease of the unit is granted", async () => { await takeUnit(t, t.bob); }],
    ["the unit is withdrawn", async () => { await stopUnit(t.ctx, t.owner.id, "U-calc-0001", { kind: "withdrawn" }); }],
])("keeps the blob of an expired lease until the late path closes: %s", async (_cause, close) => {
    const { ctx, ann, advance } = t;
    const n = await takeUnit(t, ann);
    const { patchSha256 } = await storePatchForLease(ctx, n.lease.token, Buffer.from("a draft of the agent"));
    advance(901);
    await expireLeases(ctx);
    await removeEndedUploads(ctx);
    expect(await ctx.store.get(patchSha256), "the late path is open").not.toBeNull();
    await close();
    await removeEndedUploads(ctx);
    expect(await ctx.store.get(patchSha256), "the late path is closed").toBeNull();
});

it.each([
    ["paused", { kind: "paused" } as const],
    ["blocked", { kind: "blocked", reason: "needs_decision" } as const],
])("keeps the blob of an expired lease when the unit is %s, and the late submit works after the resume", async (_name, stop) => {
    const { ctx, f, owner, ann, advance } = t;
    const n = await takeUnit(t, ann);
    const { patchSha256 } = await storePatchForLease(ctx, n.lease.token, await f.makePatch(writeMul));
    advance(901);
    await expireLeases(ctx);
    await stopUnit(ctx, owner.id, "U-calc-0001", stop);
    await removeEndedUploads(ctx);
    expect(await ctx.store.get(patchSha256), "a stop that can end does not close the late path").not.toBeNull();
    await resumeUnit(ctx, owner.id, "U-calc-0001");
    await expect(submit(ctx, n.lease.token, { patchSha256, baseCommit: f.head, localCheck: "passed" })).resolves.toMatchObject({ submission: expect.stringMatching(/^S-/) });
});
