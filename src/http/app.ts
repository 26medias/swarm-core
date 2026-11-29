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
 * The status of an error of a lease route. The token is already good here, so a `lease` error
 * means that the lease is not active.
 */
function leaseErrorStatus(error: unknown): 409 | 413 | null {
    if (!(error instanceof DomainError)) return null;
    if (error.code === "too_large") return 413;
    if (error.code === "lease") return 409;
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
        if (Number.isFinite(declared) && declared > max) return c.text("too large", 413);
        const body = Buffer.from(await c.req.arrayBuffer());
        if (body.length > max) return c.text("too large", 413);
        try {
            const { patchSha256 } = await storePatchForLease(ctx, token, body);
            return c.json({ patch_sha256: patchSha256 });
        } catch (error) {
            const status = leaseErrorStatus(error);
            if (status === null) throw error;
            return c.text(error instanceof Error ? error.message : "error", status);
        }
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
