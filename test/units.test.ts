import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { rebuildProjections } from "../src/ledger";
import { postUnit, type UnitSpec } from "../src/units";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { projectionRows, wipeProjections } from "./helpers/scenario";

let t: TestCtx;
beforeEach(async () => { t = await testCtx(); });
afterEach(async () => { await t.drop(); });

it("stores a blob by its hash and enforces the size limit", async () => {
    const { ctx } = t;
    const sha = await ctx.store.put(Buffer.from("hello"));
    expect(sha).toBe(createHash("sha256").update("hello").digest("hex"));
    expect((await ctx.store.get(sha))?.toString()).toBe("hello");
    expect(await ctx.store.get("0".repeat(64))).toBeNull();
    expect(await ctx.store.get("../../etc/passwd")).toBeNull();
    await expect(ctx.store.put(Buffer.alloc(1048577))).rejects.toMatchObject({ code: "too_large" });
});

it("posts a unit with a bundle that only adds files in the directory of the unit", async () => {
    const { ctx, f, owner, unit1, mulTest } = t;
    const r = await postUnit(ctx, owner.id, unit1, [{ name: "mul.test.mjs", content: mulTest }]);
    expect(r.bundleSha256).toMatch(/^[0-9a-f]{64}$/);
    const row = (await ctx.db.query("SELECT * FROM units WHERE id = 'U-calc-0001'")).rows[0];
    expect(row).toMatchObject({ status: "ready", stop: "none", price: 10, scope_write: ["src/ops/mul.mjs"], time_cap_s: 3600 });
    const built = await ctx.repo.buildCommit(f.head, [(await ctx.store.get(r.bundleSha256!))!], "t");
    if (!built.ok) throw new Error("bundle must apply");
    expect((await ctx.repo.diffPaths(f.head, built.commit)).map((p) => [p.path, p.status]))
        .toEqual([["tests/units/U-calc-0001/mul.test.mjs", "A"]]);
    expect(await ctx.repo.headOfMain()).toBe(f.head);
    expect(await ctx.repo.readFile(f.head, "tests/units/U-calc-0001/mul.test.mjs")).toBeNull();
});

it.each([
    [{ id: "calc-1" }, "id"],
    [{ title: "" }, "title"],
    [{ statement: "" }, "statement"],
    [{ interface: "" }, "interface"],
    [{ scopeWrite: [] }, "scope"],
    [{ scopeWrite: ["tests/base/"] }, "scope"],
    [{ scopeWrite: ["swarm/"] }, "scope"],
    [{ scopeWrite: ["src/../x"] }, "scope"],
    [{ check: "nope" }, "check"],
    [{ parallel: 2 }, "parallel"],
])("refuses a unit with %j", async (over, code) => {
    const { ctx, owner, unit2 } = t;
    await expect(postUnit(ctx, owner.id, { ...unit2, ...over } as UnitSpec, [])).rejects.toMatchObject({ code });
});

it("refuses a bundle file name that leaves the directory, and a second post of an id", async () => {
    const { ctx, owner, unit1, unit2, mulTest } = t;
    await expect(postUnit(ctx, owner.id, unit2, [{ name: "../x.mjs", content: mulTest }])).rejects.toMatchObject({ code: "bundle" });
    await postUnit(ctx, owner.id, unit1, []);
    await expect(postUnit(ctx, owner.id, unit1, [])).rejects.toMatchObject({ code: "exists" });
});

it("rebuilds the units projection from the ledger", async () => {
    const { ctx, postFixtureUnits } = t;
    await postFixtureUnits();
    const before = await projectionRows(t);
    expect(before.units.map((r) => r.id)).toEqual(["U-calc-0001", "U-calc-0002", "U-calc-0003"]);
    expect(before.units[2]).toMatchObject({ bundle_sha256: null, expect_on_base: "pass", scope_write: ["src/ops/"] });
    expect(before.accounts.length).toBe(4);
    await wipeProjections(t);
    expect((await projectionRows(t)).units).toEqual([]);
    await rebuildProjections(ctx.db);
    expect(await projectionRows(t)).toEqual(before);
});

it("does not read a file outside the patch directory, also when the file exists", async () => {
    const { ctx } = t;
    await ctx.store.put(Buffer.from("x"));              // makes the directory `patches`
    await writeFile(path.join(ctx.config.dataDir, "outside.txt"), "secret");
    expect(await ctx.store.get("../outside.txt")).toBeNull();
    expect(await ctx.store.get("../".repeat(10) + "etc/passwd")).toBeNull();
    expect(await ctx.store.get("/etc/passwd")).toBeNull();
});

it.each([".", "..", "a/b", "a\\b", "a\0b", "", " ", "x".repeat(101), "-n\n"])("refuses the bundle file name %j", async (name) => {
    const { ctx, owner, unit2, subTest } = t;
    await expect(postUnit(ctx, owner.id, unit2, [{ name, content: subTest }])).rejects.toMatchObject({ code: "bundle" });
    expect((await ctx.db.query("SELECT 1 FROM units")).rowCount).toBe(0);
});

it("accepts a bundle file name with letters, digits, dot, underscore and minus", async () => {
    const { ctx, owner, unit2, subTest } = t;
    await postUnit(ctx, owner.id, unit2, [{ name: "sub_1-a.test.mjs", content: subTest }]);
    expect((await ctx.db.query("SELECT 1 FROM units")).rowCount).toBe(1);
});

it("refuses a check named like a property of Object.prototype", async () => {
    const { ctx, owner, unit3 } = t;
    await expect(postUnit(ctx, owner.id, { ...unit3, check: "toString" }, [])).rejects.toMatchObject({ code: "check" });
    await expect(postUnit(ctx, owner.id, { ...unit3, check: "__proto__" }, [])).rejects.toMatchObject({ code: "check" });
});
