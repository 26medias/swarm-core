import { Hono, type Context } from "hono";
import { authenticate } from "../accounts";
import { renderBoard } from "../board";
import type { Ctx } from "../ctx";
import { resolveLease, type LeaseRow } from "../desk";
import { DomainError } from "../errors";
import { createMcp } from "../mcp/handler";
import { bundleForLease, storePatchForLease } from "../submit";
import { loadManifestAt } from "../units";

const bearer = (c: Context): string | null => /^Bearer (.+)$/.exec(c.req.header("authorization") ?? "")?.[1] ?? null;

/** The token and the lease of the request when it is a good token for the lease `:id`, or null. */
async function leaseAuth(ctx: Ctx, c: Context): Promise<{ token: string; lease: LeaseRow } | null> {
    const token = bearer(c);
    if (token === null) return null;
    const lease = await resolveLease(ctx, token);
    return lease && lease.id === c.req.param("id") ? { token, lease } : null;
}

/**
 * The most bytes of a patch of the lease: `[limits] max_patch_bytes` of the manifest at the base commit of the lease.
 * The manifest never has more than the ceiling of the hub (`loadManifestAt` refuses it).
 */
async function patchLimit(ctx: Ctx, lease: LeaseRow): Promise<number> {
    return (await loadManifestAt(ctx, lease.baseCommit)).limits.maxPatchBytes;
}

/** The answer to a body that is too large. The hub closes the connection, so it reads no more of the body. */
const tooLarge = (c: Context) => c.text("too large", 413, { connection: "close" });

/**
 * The status of an error of a lease route. The token is already good here, so a `lease` error
 * means that the lease is not active, and `stopped` means that the lease is withdrawn.
 */
function leaseErrorStatus(error: unknown): 409 | 413 | 429 | 507 | null {
    if (!(error instanceof DomainError)) return null;
    if (error.code === "too_large") return 413;
    if (error.code === "upload_limit") return 429;
    if (error.code === "store_full") return 507;
    if (error.code === "lease" || error.code === "stopped") return 409;
    return null;
}

export function createApp(ctx: Ctx): Hono {
    const app = new Hono();
    const mcp = createMcp(ctx);

    app.get("/healthz", (c) => c.text("ok"));

    app.get("/board", async (c) => c.html(await renderBoard(ctx)));

    app.all("/mcp", async (c) => {
        const token = bearer(c);
        const account = token ? await authenticate(ctx, token) : null;
        if (!token || !account) return c.text("unauthorized", 401);
        return mcp.fetch(c.req.raw, { authInfo: { token, clientId: account.id, scopes: [], extra: { account } } });
    });

    app.put("/v1/leases/:id/patch", async (c) => {
        const auth = await leaseAuth(ctx, c);
        if (auth === null) return c.text("unauthorized", 401);
        const max = await patchLimit(ctx, auth.lease);
        const declared = Number(c.req.header("content-length"));
        if (Number.isFinite(declared) && declared > max) return tooLarge(c);
        // The body goes to a temporary file as it arrives: the hub never holds the whole patch in memory.
        const staged = await ctx.store.stage(c.req.raw.body, max);
        if (staged === null) return tooLarge(c);
        try {
            const { patchSha256 } = await storePatchForLease(ctx, auth.token, staged);
            return c.json({ patch_sha256: patchSha256 });
        } catch (error) {
            const status = leaseErrorStatus(error);
            if (status === null) throw error;
            return c.text(error instanceof Error ? error.message : "error", status);
        }
    });

    // The role check is here, in the route: a token of an account that is not an owner gets 403.
    app.put("/v1/owner/patches", async (c) => {
        const token = bearer(c);
        const account = token ? await authenticate(ctx, token) : null;
        if (account === null) return c.text("unauthorized", 401);
        if (account.role !== "owner") return c.text("forbidden", 403);
        const max = ctx.config.maxPatchBytes;
        const declared = Number(c.req.header("content-length"));
        if (Number.isFinite(declared) && declared > max) return tooLarge(c);
        const staged = await ctx.store.stage(c.req.raw.body, max);
        if (staged === null) return tooLarge(c);
        // The store is content-addressed: a second put of the same bytes gives the same hash. No event.
        try {
            await staged.commit();
        } finally {
            await staged.discard();
        }
        return c.json({ patch_sha256: staged.sha256 });
    });

    app.get("/v1/leases/:id/bundle", async (c) => {
        const auth = await leaseAuth(ctx, c);
        if (auth === null) return c.text("unauthorized", 401);
        try {
            const bundle = await bundleForLease(ctx, auth.token);
            if (bundle === null) return c.text("no bundle", 404);
            return c.body(new Uint8Array(bundle), 200, { "content-type": "application/octet-stream" });
        } catch (error) {
            const status = leaseErrorStatus(error);
            if (status === null) throw error;
            return c.text(error instanceof Error ? error.message : "error", status);
        }
    });

    app.onError((error, c) => {
        console.error(error);
        return c.text("internal", 500);
    });

    return app;
}
