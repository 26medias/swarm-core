import { Hono, type Context } from "hono";
import { authenticate } from "../accounts";
import { renderBoard } from "../board";
import type { Ctx } from "../ctx";
import { resolveLease, type LeaseRow } from "../desk";
import { DomainError } from "../errors";
import { createMcp } from "../mcp/handler";
import { bundleForLease, storedBytes, storePatchForLease } from "../submit";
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

/** The header of an answer that the hub gives before it reads the body: the hub closes the connection. */
const CLOSE = { connection: "close" } as const;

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

/**
 * What the lease route may stream to temporary files at one time (in this process). `stage` writes the whole body before
 * `storePatchForLease` checks the quotas, so the route must limit the bytes in the open uploads first:
 * one open upload for each lease, and in all at most the free part of the store.
 */
class UploadGate {
    private readonly leases = new Set<string>();
    private bytes = 0;

    /** Takes a place for the lease, or returns null when the lease has an open upload. */
    enter(lease: string): boolean {
        if (this.leases.has(lease)) return false;
        this.leases.add(lease);
        return true;
    }

    leave(lease: string): void {
        this.leases.delete(lease);
    }

    get openBytes(): number {
        return this.bytes;
    }

    reserve(bytes: number): void {
        this.bytes += bytes;
    }

    release(bytes: number): void {
        this.bytes -= bytes;
    }
}

/** The bytes that the uploads of the lease hold (the quota of the lease counts them). */
async function leaseBytes(ctx: Ctx, lease: string): Promise<number> {
    const own = await ctx.db.query("SELECT coalesce(sum(bytes), 0) AS b FROM uploads WHERE lease = $1", [lease]);
    return Number(own.rows[0].b);
}

export function createApp(ctx: Ctx): Hono {
    const app = new Hono();
    const mcp = createMcp(ctx);
    const gate = new UploadGate();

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
        // A lease that is not active gets its answer before the hub reads the body.
        if (auth.lease.state !== "active") {
            return c.text(auth.lease.state === "withdrawn" ? "stopped: the lease is withdrawn" : `lease: the lease is ${auth.lease.state}`, 409, CLOSE);
        }
        const max = await patchLimit(ctx, auth.lease);
        const declared = Number(c.req.header("content-length"));
        if (Number.isFinite(declared) && declared > max) return tooLarge(c);
        // The body goes to a temporary file as it arrives: the hub never holds the whole patch in memory. The
        // temporary files of the open uploads stay inside the quota of the lease and the free part of the store.
        if (!gate.enter(auth.lease.id)) return c.text("upload_limit: this lease has an upload that is still open", 429, CLOSE);
        let reserved = 0;
        try {
            const leaseLeft = ctx.config.maxLeaseUploadBytes - (await leaseBytes(ctx, auth.lease.id));
            if (leaseLeft <= 0) return c.text(`upload_limit: a lease can upload at most ${ctx.config.maxLeaseUploadBytes} bytes`, 429, CLOSE);
            // A blob that the store already has adds no bytes, so the hub cannot tell before the end of the body
            // whether the store has room. The temporary files are limited instead: the stored blobs and the open
            // uploads together stay inside `maxStoreBytes`. A body over its part is hashed and not written; it passes
            // only if the store already has its bytes (`StagedBlob.commit`), else it gets 507.
            const cap = Math.min(max, leaseLeft);
            const room = Math.max(0, ctx.config.maxStoreBytes - (await storedBytes(ctx.db)) - gate.openBytes);
            const soft = Math.min(cap, room);
            gate.reserve(soft);
            reserved = soft;
            const staged = await ctx.store.stage(c.req.raw.body, cap, soft);
            if (staged === null) {
                if (cap === max) return tooLarge(c);
                return c.text(`upload_limit: a lease can upload at most ${ctx.config.maxLeaseUploadBytes} bytes`, 429, CLOSE);
            }
            try {
                const { patchSha256 } = await storePatchForLease(ctx, auth.token, staged);
                return c.json({ patch_sha256: patchSha256 });
            } catch (error) {
                const status = leaseErrorStatus(error);
                if (status === null) throw error;
                return c.text(error instanceof Error ? error.message : "error", status);
            }
        } finally {
            gate.release(reserved);
            gate.leave(auth.lease.id);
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
