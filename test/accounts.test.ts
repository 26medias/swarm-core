import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { authenticate, createAccount } from "../src/accounts";
import { readEvents, rebuildProjections } from "../src/ledger";
import { testCtx, type TestCtx } from "./helpers/ctx";

let t: TestCtx;
beforeEach(async () => { t = await testCtx(); });
afterEach(async () => { await t.drop(); });

it("creates an account and authenticates its token", async () => {
    const { ctx } = t;
    const { id, token } = await createAccount(ctx, { handle: "eve", role: "contributor" });
    expect(id).toMatch(/^A-/);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect((await authenticate(ctx, token))?.handle).toBe("eve");
    expect(await authenticate(ctx, "0".repeat(64))).toBeNull();
});

it("keeps the token and its hash out of the ledger", async () => {
    const { ctx } = t;
    const { token } = await createAccount(ctx, { handle: "fay", role: "contributor" });
    const sha = createHash("sha256").update(token).digest("hex");
    const dump = JSON.stringify(await readEvents(ctx.db));
    expect(dump).not.toContain(token);
    expect(dump).not.toContain(sha);
});

it("refuses a bad handle and a second account with the same handle, with a domain error", async () => {
    const { ctx } = t;
    await expect(createAccount(ctx, { handle: "Ann Smith", role: "contributor" })).rejects.toMatchObject({ code: "handle" });
    await createAccount(ctx, { handle: "gus", role: "contributor" });
    await expect(createAccount(ctx, { handle: "gus", role: "contributor" })).rejects.toMatchObject({ code: "exists" });
});

it("rebuilds the accounts projection from the ledger and keeps the credentials", async () => {
    const { ctx } = t;
    const { token } = await createAccount(ctx, { handle: "dan", role: "owner" });
    await ctx.db.query("DELETE FROM accounts");
    expect(await authenticate(ctx, token)).toBeNull();
    await rebuildProjections(ctx.db);
    expect(await authenticate(ctx, token)).toMatchObject({ handle: "dan", role: "owner" });
});

it("refuses a role that is not contributor or owner", async () => {
    const { ctx } = t;
    await expect(createAccount(ctx, { handle: "yan", role: "admin" as any })).rejects.toMatchObject({ code: "role" });
    await expect(createAccount(ctx, { handle: "yan", role: undefined as any })).rejects.toMatchObject({ code: "role" });
    await expect(createAccount(ctx, { handle: "yan", role: "toString" as any })).rejects.toMatchObject({ code: "role" });
    expect((await ctx.db.query("SELECT 1 FROM accounts WHERE handle = 'yan'")).rowCount).toBe(0);
    expect((await ctx.db.query("SELECT 1 FROM credentials")).rowCount).toBe(4);                  // the 4 accounts of the fixture only
});

it("stores the role of each account, and keeps it after a rebuild", async () => {
    const { ctx, owner, ann } = t;
    expect(await authenticate(ctx, owner.token)).toMatchObject({ role: "owner" });
    expect(await authenticate(ctx, ann.token)).toMatchObject({ role: "contributor" });
    await rebuildProjections(ctx.db);
    expect(await authenticate(ctx, owner.token)).toMatchObject({ role: "owner" });
    expect(await authenticate(ctx, ann.token)).toMatchObject({ role: "contributor" });
});
