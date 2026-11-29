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
    const { id, token } = await createAccount(ctx, { handle: "ann", role: "contributor" });
    expect(id).toMatch(/^A-/);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect((await authenticate(ctx, token))?.handle).toBe("ann");
    expect(await authenticate(ctx, "0".repeat(64))).toBeNull();
});

it("keeps the token and its hash out of the ledger", async () => {
    const { ctx } = t;
    const { token } = await createAccount(ctx, { handle: "bob", role: "contributor" });
    const sha = createHash("sha256").update(token).digest("hex");
    const dump = JSON.stringify(await readEvents(ctx.db));
    expect(dump).not.toContain(token);
    expect(dump).not.toContain(sha);
});

it("refuses a bad handle and a second account with the same handle, with a domain error", async () => {
    const { ctx } = t;
    await expect(createAccount(ctx, { handle: "Ann Smith", role: "contributor" })).rejects.toMatchObject({ code: "handle" });
    await createAccount(ctx, { handle: "cat", role: "contributor" });
    await expect(createAccount(ctx, { handle: "cat", role: "contributor" })).rejects.toMatchObject({ code: "exists" });
});

it("rebuilds the accounts projection from the ledger and keeps the credentials", async () => {
    const { ctx } = t;
    const { token } = await createAccount(ctx, { handle: "dan", role: "owner" });
    await ctx.db.query("DELETE FROM accounts");
    expect(await authenticate(ctx, token)).toBeNull();
    await rebuildProjections(ctx.db);
    expect(await authenticate(ctx, token)).toMatchObject({ handle: "dan", role: "owner" });
});
