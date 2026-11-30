import { Hono, type Context } from "hono";
import { authenticate } from "../accounts";
import { renderBoard } from "../board";
import type { Ctx } from "../ctx";
import { resolveLease } from "../desk";
import { DomainError } from "../errors";
import { createMcp } from "../mcp/handler";
import { bundleForLease, storePatchForLease } from "../submit";

const bearer = (c: Context): string | null => /^Bearer (.+)$/.exec(c.req.header("authorization") ?? "")?.[1] ?? null;

/** The token of the request when it is a good token for the lease `:id`, or null. */
async function leaseToken(ctx: Ctx, c: Context): Promise<string | null> {
    const token = bearer(c);
    if (token === null) return null;
    const lease = await resolveLease(ctx, token);
    return lease && lease.id === c.req.param("id") ? token : null;
}

/**
 * Reads the body of a request and counts the bytes as they arrive. When the count passes `max`, it stops the
 * read and returns null: the rest of the body is not read. A body with no content length is read this way too.
 */
async function readBodyUpTo(request: Request, max: number): Promise<Buffer | null> {
    if (request.body === null) return Buffer.alloc(0);
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) return Buffer.concat(chunks, total);
        total += value.byteLength;
        if (total > max) {
            await reader.cancel().catch(() => {});
            return null;
        }
        chunks.push(value);
    }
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
        const token = await leaseToken(ctx, c);
        if (token === null) return c.text("unauthorized", 401);
        const max = ctx.config.maxPatchBytes;
        const declared = Number(c.req.header("content-length"));
        if (Number.isFinite(declared) && declared > max) return tooLarge(c);
        const body = await readBodyUpTo(c.req.raw, max);
        if (body === null) return tooLarge(c);
        try {
            const { patchSha256 } = await storePatchForLease(ctx, token, body);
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
        const body = await readBodyUpTo(c.req.raw, max);
        if (body === null) return tooLarge(c);
        // The store is content-addressed: a second put of the same bytes gives the same hash. No event.
        return c.json({ patch_sha256: await ctx.store.put(body) });
    });

    app.get("/v1/leases/:id/bundle", async (c) => {
        const token = await leaseToken(ctx, c);
        if (token === null) return c.text("unauthorized", 401);
        try {
            const bundle = await bundleForLease(ctx, token);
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
