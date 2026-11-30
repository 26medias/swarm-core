import { afterEach, beforeEach, expect, it } from "vitest";
import { expireLeases } from "../src/desk";
import { withTx } from "../src/db";
import { record, rebuildProjections } from "../src/ledger";
import { postUnit } from "../src/units";
import { bundleForLease, status, storePatchForLease, submit } from "../src/submit";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul, writeMulAsAdd } from "./helpers/edits";
import { leaseState, submissionState, submitPatch, takeUnit, unitStatus } from "./helpers/scenario";

let t: TestCtx;
beforeEach(async () => { t = await testCtx(); await t.postFixtureUnits(); });
afterEach(async () => { await t.drop(); });

it("stores a patch for a lease and creates one submission for repeated submits", async () => {
    const { ctx, f, ann } = t;
    const n = await takeUnit(t, ann);
    const { patchSha256 } = await storePatchForLease(ctx, n.lease.token, await f.makePatch(writeMul));
    const input = { patchSha256, baseCommit: f.head, localCheck: "passed" as const };
    const s1 = await submit(ctx, n.lease.token, input);
    const s2 = await submit(ctx, n.lease.token, input);
    expect(s1.submission).toMatch(/^S-/);
    expect(s2.submission).toBe(s1.submission);
    expect(s1.queuePosition).toBe(1);
    expect(await leaseState(t, n.lease.id)).toBe("submitted");
    expect(await unitStatus(t, "U-calc-0001")).toBe("held");
    expect((await status(ctx, ann.id, n.session, {})).submissions)
        .toEqual([{ id: s1.submission, unit: "U-calc-0001", state: "queued", verdict: null }]);
    expect((await ctx.db.query("SELECT count(*) AS n FROM submissions")).rows[0].n).toBe(1);
});

it("returns the bundle of the unit, and null for a unit with no bundle", async () => {
    const { ctx, ann } = t;
    const n = await takeUnit(t, ann);
    expect((await bundleForLease(ctx, n.lease.token))?.toString()).toContain("tests/units/U-calc-0001/mul.test.mjs");
    const u = await testCtx();
    try {
        await postUnit(u.ctx, u.owner.id, u.unit3, []);
        expect(await bundleForLease(u.ctx, (await takeUnit(u, u.ann)).lease.token)).toBeNull();
    } finally {
        await u.drop();
    }
});

it.each([
    ["an unknown patch", { patchSha256: "0".repeat(64) }, "patch"],
    ["a wrong base", { baseCommit: "1".repeat(40) }, "base"],
])("refuses a submit with %s", async (_n, over, code) => {
    const { ctx, f, ann } = t;
    const n = await takeUnit(t, ann);
    const { patchSha256 } = await storePatchForLease(ctx, n.lease.token, await f.makePatch(writeMul));
    await expect(submit(ctx, n.lease.token, { patchSha256, baseCommit: f.head, localCheck: "not_run", ...over }))
        .rejects.toMatchObject({ code });
    expect((await ctx.db.query("SELECT count(*) AS n FROM submissions")).rows[0].n).toBe(0);
});

it("renews the lease on an upload", async () => {
    const { ctx, f, ann, advance } = t;
    const n = await takeUnit(t, ann);
    advance(600);
    await storePatchForLease(ctx, n.lease.token, await f.makePatch(writeMul));
    advance(800);                                        // at 1400 s; without the renewal the lease ended at 900 s
    expect(await expireLeases(ctx)).toBe(0);
});

it("refuses an upload on an expired lease, and takes the submit as a late submission", async () => {
    const { ctx, f, ann, advance } = t;
    const n = await takeUnit(t, ann);
    const { patchSha256 } = await storePatchForLease(ctx, n.lease.token, await f.makePatch(writeMul));
    advance(901);
    await expireLeases(ctx);
    await expect(storePatchForLease(ctx, n.lease.token, Buffer.from("x"))).rejects.toMatchObject({ code: "lease" });
    await expect(submit(ctx, n.lease.token, { patchSha256, baseCommit: f.head, localCheck: "passed" })).resolves.toMatchObject({ submission: expect.stringMatching(/^S-/) });
});

it("refuses a second, different patch on a lease that is submitted", async () => {
    const { ctx, f, ann } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    await expect(storePatchForLease(ctx, s.lease.token, await f.makePatch(writeMulAsAdd))).rejects.toMatchObject({ code: "lease" });
});

it("does not show the submission of another account", async () => {
    const { ctx, f, ann, bob } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    const b = await takeUnit(t, bob);
    expect((await status(ctx, bob.id, b.session, { submissionId: s.submission })).submissions).toEqual([]);
    expect((await status(ctx, bob.id, b.session, {})).submissions).toEqual([]);
});

it("refuses an upload over the size limit and a token that is not valid", async () => {
    const { ctx, ann } = t;
    const n = await takeUnit(t, ann);
    await expect(storePatchForLease(ctx, n.lease.token, Buffer.alloc(1048577))).rejects.toMatchObject({ code: "too_large" });
    await expect(storePatchForLease(ctx, `${n.lease.token}0`, Buffer.from("x"))).rejects.toMatchObject({ code: "lease" });
    await expect(bundleForLease(ctx, "nonsense")).rejects.toMatchObject({ code: "lease" });
    await expect(submit(ctx, "nonsense", { patchSha256: "0".repeat(64), baseCommit: t.f.head, localCheck: "passed" }))
        .rejects.toMatchObject({ code: "lease" });
});

it("creates one submission when two submits of the same patch run at the same instant", async () => {
    const { ctx, f, ann } = t;
    const n = await takeUnit(t, ann);
    const { patchSha256 } = await storePatchForLease(ctx, n.lease.token, await f.makePatch(writeMul));
    const input = { patchSha256, baseCommit: f.head, localCheck: "passed" as const };
    const [a, b] = await Promise.all([submit(ctx, n.lease.token, input), submit(ctx, n.lease.token, input)]);
    expect(b.submission).toBe(a.submission);
    expect((await ctx.db.query("SELECT count(*) AS n FROM submissions")).rows[0].n).toBe(1);
    expect((await ctx.db.query("SELECT count(*) AS n FROM ledger WHERE type = 'lease.submitted'")).rows[0].n).toBe(1);
});

it("takes the time of the submission from the event, and a rebuild gives the same rows", async () => {
    const { ctx, f, ann, advance, iso } = t;
    advance(5);
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    const read = async () => (await ctx.db.query("SELECT * FROM submissions")).rows;
    const before = await read();
    expect(before[0].state_since.toISOString()).toBe(iso(5));
    expect(await submissionState(t, s.submission)).toBe("queued");
    await rebuildProjections(ctx.db);
    expect(await read()).toEqual(before);
    expect(await leaseState(t, s.lease.id)).toBe("submitted");
});

it("counts the older submissions that wait in the queue position", async () => {
    const { ctx, f, ann, bob } = t;
    await submitPatch(t, ann, await f.makePatch(writeMul));
    const b = await takeUnit(t, bob);
    const { patchSha256 } = await storePatchForLease(ctx, b.lease.token, await f.makePatch(writeMul));
    const second = await submit(ctx, b.lease.token, { patchSha256, baseCommit: f.head, localCheck: "not_run" });
    expect(second.queuePosition).toBe(2);
});

it("delivers each inbox item one time, in order", async () => {
    const { ctx, f, ann, bob } = t;
    for (const [account, kind] of [[ann.id, "notice"], [bob.id, "notice"], [ann.id, "landed"]]) {
        await ctx.db.query("INSERT INTO inbox (account, kind, data) VALUES ($1, $2, $3)", [account, kind, JSON.stringify({ account })]);
    }
    const n = await takeUnit(t, ann);                    // `join` and `next` already take the inbox
    expect(await ctx.db.query("SELECT count(*) AS n FROM inbox WHERE delivered")).toMatchObject({ rows: [{ n: 2 }] });
    await ctx.db.query("INSERT INTO inbox (account, kind, data) VALUES ($1, 'verdict', '{\"x\":1}'), ($1, 'notice', '{}')", [ann.id]);
    const { patchSha256 } = await storePatchForLease(ctx, n.lease.token, await f.makePatch(writeMul));
    const s = await submit(ctx, n.lease.token, { patchSha256, baseCommit: f.head, localCheck: "passed" });
    expect(s.inbox).toEqual([{ kind: "verdict", data: { x: 1 } }, { kind: "notice", data: {} }]);
    expect((await status(ctx, ann.id, n.session, {})).inbox).toEqual([]);
    expect((await ctx.db.query("SELECT kind FROM inbox WHERE account = $1 AND NOT delivered", [bob.id])).rowCount).toBe(1);
});

it("keeps the unit held when another lease of the unit ends while a submission is live", async () => {
    const { ctx, f, ann } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    // A second lease of the same unit (the plan allows it only when a unit has parallel > 1).
    const grant = (id: string) => withTx(ctx.db, async (tx) => {
        await record(tx, "calc", "test", { type: "lease.granted", subject: id, data: {
            unit: "U-calc-0001", account: "A-x", session: "SE-x", seq: 2, baseCommit: f.head,
            hardDeadline: t.iso(3600), price: 10 } }, ctx.clock());
        await record(tx, "calc", "system", { type: "lease.expired", subject: id, data: {} }, ctx.clock());
    });
    await grant("L-second");
    expect(await leaseState(t, s.lease.id)).toBe("submitted");
    expect(await unitStatus(t, "U-calc-0001")).toBe("held");
});

it("expires on use a lease that is one second past its time, and takes the submit as a late submission", async () => {
    const { ctx, f, ann, advance } = t;
    const n = await takeUnit(t, ann);
    const { patchSha256 } = await storePatchForLease(ctx, n.lease.token, await f.makePatch(writeMul));
    advance(901);
    await expect(submit(ctx, n.lease.token, { patchSha256, baseCommit: f.head, localCheck: "passed" })).resolves.toMatchObject({ submission: expect.stringMatching(/^S-/) });
    expect(await leaseState(t, n.lease.id)).toBe("expired");
    expect((await ctx.db.query("SELECT data FROM ledger WHERE type = 'submission.created'")).rows[0].data).toMatchObject({ late: true });
});

it("refuses status with the session of another account", async () => {
    const { ctx, f, ann, bob } = t;
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    await expect(status(ctx, bob.id, s.session, {})).rejects.toMatchObject({ code: "session" });
});
