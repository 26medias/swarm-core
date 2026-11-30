import { afterEach, beforeEach, expect, it } from "vitest";
import { beat, join, next } from "../src/desk";
import { landerState, landNext } from "../src/lander";
import { withTx } from "../src/db";
import { lockProject, resumePart, resumeUnit, stopPart, stopUnit } from "../src/stops";
import { rebuildProjections } from "../src/ledger";
import { updateUnit } from "../src/units";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { pushForeignCommit } from "./helpers/repo";
import { alertKinds, joinInput, takeUnit, unitRow } from "./helpers/scenario";

let t: TestCtx;
beforeEach(async () => { t = await testCtx(); await t.postFixtureUnits(); });
afterEach(async () => { await t.drop(); });

it("stops all new leases at once with the issue switch, and gives work again after a resume", async () => {
    const { ctx, ann, bob, owner } = t;
    const a = await takeUnit(t, ann);
    await withTx(ctx.db, async (tx) => { await lockProject(tx, ctx.config.projectId); await stopPart(ctx, tx, owner.id, "issue", "owner_stop"); });
    const jb = await join(ctx, bob.id, joinInput);
    expect(await next(ctx, bob.id, jb.session, {})).toMatchObject({ kind: "none", reason: "stopped", retryAfterS: 300 });
    expect(await beat(ctx, a.lease.token)).toHaveProperty("expiresAt");
    await resumePart(ctx, owner.id, "issue");
    expect(await next(ctx, bob.id, jb.session, {})).toMatchObject({ kind: "unit" });
});

it("alerts the owner when the lander stops on a foreign commit, and lets only an owner resume it", async () => {
    const { ctx, f, ann, owner } = t;
    await landerState(ctx);
    await pushForeignCommit(f);
    expect(await landNext(ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    expect(await alertKinds(t)).toEqual(["lander_stopped"]);
    await expect(resumePart(ctx, ann.id, "lander")).rejects.toMatchObject({ code: "role" });
    await resumePart(ctx, owner.id, "lander");
    expect(await landerState(ctx)).toMatchObject({ stopped: false, knownHead: await ctx.repo.headOfMain() });
});

it("lets the owner update a paused unit with a new bundle, and resume it", async () => {
    const { ctx, owner } = t;
    const sub94 = Buffer.from(`export const tests = { "sub 9 4": { args: ["sub", "9", "4"], expected: "5" } };\n`);
    await expect(updateUnit(ctx, owner.id, "U-calc-0002", { title: "x" })).rejects.toMatchObject({ code: "state" });
    await stopUnit(ctx, owner.id, "U-calc-0002", { kind: "paused" });
    const r = await updateUnit(ctx, owner.id, "U-calc-0002", { title: "Add the sub operation, v2" }, [{ name: "sub.test.mjs", content: sub94 }]);
    expect(r.expectedTests).toEqual(["tests/units/U-calc-0002/sub.test.mjs::sub 9 4"]);
    await resumeUnit(ctx, owner.id, "U-calc-0002");
    expect(await unitRow(t, "U-calc-0002")).toMatchObject({ title: "Add the sub operation, v2", stop: "none",
        expected_tests: ["tests/units/U-calc-0002/sub.test.mjs::sub 9 4"] });
    const live = await unitRow(t, "U-calc-0002");
    await rebuildProjections(ctx.db);
    expect(await unitRow(t, "U-calc-0002")).toEqual(live);
});
