import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { VerdictRecord } from "./check/verdict";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import { resolveLease, takeInbox, useLease, type InboxItem, type LeaseRow } from "./desk";
import { DomainError } from "./errors";
import { record } from "./ledger";
import { maxApplyFileBytes } from "./manifest";
import type { StagedBlob } from "./patchStore";
import { scopesOverlap } from "./scope";
import { lockProject } from "./stops";
import { loadManifestAt } from "./units";

export type SubmissionState =
    | "queued" | "checking" | "accepted" | "waiting" | "landing" | "landed"
    | "rejected" | "cancelled" | "superseded" | "stale" | "unstable";

const MAX_LISTED = 20;
const UNIQUE_VIOLATION = "23505";

/**
 * The key of the advisory lock of the patch store. An upload and a removal of blobs hold it, so a removal never
 * deletes a blob that an upload stores at the same time. The schema is in the key, as for the lander lock.
 */
const STORE_LOCK = "hashtext('swarm.store:' || current_schema())";

/** The bytes of the uploaded blobs that count against the limit of the store (the blobs of finished submissions do not). */
export async function storedBytes(db: pg.Pool | pg.PoolClient): Promise<number> {
    const result = await db.query(
        `SELECT coalesce(sum(bytes), 0) AS b
         FROM (SELECT DISTINCT ON (patch_sha256) patch_sha256, bytes FROM uploads) AS blobs
         WHERE NOT EXISTS (SELECT 1 FROM submissions s
                           WHERE s.patch_sha256 = blobs.patch_sha256 AND s.state IN ('landed', 'rejected'))`,
    );
    return Number(result.rows[0].b);
}

/**
 * Stores the patch of a lease. It needs an active lease and renews it. The operational table `uploads` keeps
 * one row for each blob of the lease. A lease can upload at most `maxLeaseUploads` blobs and
 * `maxLeaseUploadBytes` bytes (DomainError `upload_limit`). All uploaded blobs together can hold at most
 * `maxStoreBytes` bytes (DomainError `store_full`). A blob of a `landed` or `rejected` submission does not count.
 * The same bytes again for the same lease count one time.
 * The patch is the bytes, or a blob that the caller streamed to a temporary file (`PatchStore.stage`). A staged blob
 * goes into the store only when every check passes. In each other case the function removes its temporary file.
 */
export async function storePatchForLease(ctx: Ctx, token: string, patch: Buffer | StagedBlob): Promise<{ patchSha256: string }> {
    const staged = Buffer.isBuffer(patch) ? undefined : patch;
    try {
        return await storeForLease(ctx, token, patch, staged);
    } finally {
        await staged?.discard();
    }
}

async function storeForLease(ctx: Ctx, token: string, patch: Buffer | StagedBlob, staged: StagedBlob | undefined): Promise<{ patchSha256: string }> {
    const lease = await useLease(ctx, token);
    const sha = Buffer.isBuffer(patch) ? createHash("sha256").update(patch).digest("hex") : patch.sha256;
    const size = Buffer.isBuffer(patch) ? patch.length : patch.bytes;
    const { maxLeaseUploads, maxLeaseUploadBytes, maxStoreBytes } = ctx.config;
    await withTx(ctx.db, async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(${STORE_LOCK})`);
        const known = await tx.query("SELECT 1 FROM uploads WHERE lease = $1 AND patch_sha256 = $2", [lease.id, sha]);
        if (!known.rowCount) {
            const own = (await tx.query("SELECT count(*) AS n, coalesce(sum(bytes), 0) AS b FROM uploads WHERE lease = $1", [lease.id])).rows[0];
            if (own.n + 1 > maxLeaseUploads) {
                throw new DomainError("upload_limit", `a lease can upload at most ${maxLeaseUploads} patches`);
            }
            if (own.b + size > maxLeaseUploadBytes) {
                throw new DomainError("upload_limit", `a lease can upload at most ${maxLeaseUploadBytes} bytes`);
            }
            const stored = await tx.query("SELECT 1 FROM uploads WHERE patch_sha256 = $1 LIMIT 1", [sha]);
            if (!stored.rowCount) {
                // The blob of a landed or rejected submission stays on disk as the record of the check. It does
                // not count against the limit.
                const total = await storedBytes(tx);
                if (total + size > maxStoreBytes) {
                    throw new DomainError("store_full", `the patch store holds at most ${maxStoreBytes} bytes`);
                }
            }
            await tx.query("INSERT INTO uploads (lease, patch_sha256, bytes, created_at) VALUES ($1, $2, $3, $4)", [
                lease.id,
                sha,
                size,
                ctx.clock(),
            ]);
        }
        if (staged !== undefined) await staged.commit();
        else await ctx.store.put(patch as Buffer);
    });
    return { patchSha256: sha };
}

/**
 * Removes the blobs of each lease that ended (submitted, released, expired, or withdrawn): each upload row of such
 * a lease that no submission of the lease references goes, and its blob goes when nothing else uses it (no other
 * upload row, no submission, and no unit bundle). A blob that a submission references is never removed. An
 * `expired` lease can still submit (spec 10 rule 6, the late path), so its blobs wait until that path is closed
 * for good: a lease of the unit with a higher `seq` exists, the unit has the stop `withdrawn`, or the unit is
 * `landed`, `suspect`, or `reverted`. A `paused` or `blocked` unit does not close it: the stop can end. Returns how many blobs it removed. The worker calls it in each pass.
 */
export async function removeEndedUploads(ctx: Ctx): Promise<number> {
    return withTx(ctx.db, async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(${STORE_LOCK})`);
        const ended = await tx.query(
            `DELETE FROM uploads u
             USING leases l
             WHERE l.id = u.lease AND l.state <> 'active'
               AND (l.state <> 'expired'
                    OR EXISTS (SELECT 1 FROM leases newer WHERE newer.unit = l.unit AND newer.seq > l.seq)
                    OR EXISTS (SELECT 1 FROM units un WHERE un.id = l.unit
                               AND (un.stop = 'withdrawn' OR un.status IN ('landed', 'suspect', 'reverted'))))
               AND NOT EXISTS (SELECT 1 FROM submissions s WHERE s.lease = u.lease AND s.patch_sha256 = u.patch_sha256)
             RETURNING u.patch_sha256`,
        );
        let removed = 0;
        for (const sha of new Set<string>(ended.rows.map((row) => row.patch_sha256))) {
            const used = await tx.query(
                `SELECT 1 FROM uploads WHERE patch_sha256 = $1
                 UNION ALL SELECT 1 FROM submissions WHERE patch_sha256 = $1
                 UNION ALL SELECT 1 FROM units WHERE bundle_sha256 = $1
                 LIMIT 1`,
                [sha],
            );
            if (!used.rowCount && (await ctx.store.remove(sha))) removed += 1;
        }
        return removed;
    });
}

/** The judge bundle of the unit of a lease, or null when the unit has none. It needs an active lease and renews it. */
export async function bundleForLease(ctx: Ctx, token: string): Promise<Buffer | null> {
    const lease = await useLease(ctx, token);
    const unit = await ctx.db.query("SELECT bundle_sha256 FROM units WHERE id = $1", [lease.unit]);
    const sha = unit.rows[0]?.bundle_sha256;
    return sha ? ctx.store.get(sha) : null;
}

type SubmitReply = { submission: string; queuePosition: number; inbox: InboxItem[] };

async function findSubmission(db: pg.Pool | pg.PoolClient, lease: string, patchSha256: string) {
    const found = await db.query("SELECT id, created_seq FROM submissions WHERE lease = $1 AND patch_sha256 = $2", [
        lease,
        patchSha256,
    ]);
    return found.rows[0] as { id: string; created_seq: number } | undefined;
}

/** The reply of `submit`: the count of older submissions in `queued` or `checking`, plus 1. */
async function submitReply(tx: pg.PoolClient, accountId: string, found: { id: string; created_seq: number }): Promise<SubmitReply> {
    const older = await tx.query(
        "SELECT count(*) AS n FROM submissions WHERE created_seq < $1 AND state IN ('queued', 'checking')",
        [found.created_seq],
    );
    return { submission: found.id, queuePosition: older.rows[0].n + 1, inbox: await takeInbox(tx, accountId) };
}

async function existingReply(ctx: Ctx, accountId: string, lease: string, patchSha256: string): Promise<SubmitReply | null> {
    return withTx(ctx.db, async (tx) => {
        const found = await findSubmission(tx, lease, patchSha256);
        return found ? submitReply(tx, accountId, found) : null;
    });
}

/**
 * The checks of the late path, in the transaction of the submit. The caller holds the project lock. It locks the
 * row of the unit, and refuses when the unit has a stop (`stopped`), when a lease of the unit with a higher `seq`
 * exists or the unit is not `ready` (`superseded`), or when a `held` unit has an overlapping scope (`scope`:
 * while the lease was expired, another unit can have taken the scope, and two holds never overlap, spec 8.1).
 * A repeated call for a submission that exists is not refused: the caller returns the first submission.
 */
async function lockLateUnit(tx: pg.PoolClient, lease: LeaseRow, patchSha256: string): Promise<void> {
    const unit = (await tx.query("SELECT project, status, stop, scope_write FROM units WHERE id = $1 FOR UPDATE", [lease.unit])).rows[0];
    if (await findSubmission(tx, lease.id, patchSha256)) return;
    if (unit.stop !== "none") throw new DomainError("stopped", `the unit has the stop ${unit.stop}`);
    const newer = await tx.query("SELECT 1 FROM leases WHERE unit = $1 AND seq > $2 LIMIT 1", [lease.unit, lease.seq]);
    if (newer.rowCount) throw new DomainError("superseded", "a newer lease of the unit exists");
    if (unit.status !== "ready") throw new DomainError("superseded", `the unit is ${unit.status}`);
    const held = await tx.query("SELECT scope_write FROM units WHERE project = $1 AND status = 'held' AND id <> $2", [
        unit.project,
        lease.unit,
    ]);
    if (held.rows.some((row) => scopesOverlap(unit.scope_write, row.scope_write))) {
        throw new DomainError("scope", "another unit holds an overlapping scope");
    }
}

/**
 * Hands in the patch of a lease. A repeated call with the same lease and patch returns the first
 * submission, also when the lease is now `submitted`. Another patch needs an active lease, or an `expired`
 * lease whose unit nobody took (the late path, spec 10 rule 6; `lockLateUnit` says when it refuses).
 */
export async function submit(
    ctx: Ctx,
    token: string,
    input: { patchSha256: string; baseCommit: string; localCheck: "passed" | "failed" | "not_run" },
): Promise<SubmitReply> {
    const lease = await resolveLease(ctx, token);
    if (!lease) throw new DomainError("lease", "bad token");
    const again = await existingReply(ctx, lease.account, lease.id, input.patchSha256);
    if (again) return again;

    let late = false;
    try {
        await useLease(ctx, token);
    } catch (error) {
        if (!(error instanceof DomainError) || error.code !== "lease") throw error;
        // A call at the same instant may have submitted the lease after the check above.
        const first = await existingReply(ctx, lease.account, lease.id, input.patchSha256);
        if (first) return first;
        // An expired lease can still submit when no other agent took the unit (spec 10 rule 6). `useLease` may have
        // expired the lease in this call, so read it again.
        if ((await resolveLease(ctx, token))?.state !== "expired") throw error;
        late = true;
    }
    // The existence check does not read the patch: it can have 200 MB.
    if (!(await ctx.store.has(input.patchSha256))) throw new DomainError("patch", "the patch is not in the store");
    if (input.baseCommit !== lease.baseCommit) throw new DomainError("base", "the base commit is not the base of the lease");
    // The late path checks that the patch applies on the base of the lease. No transaction is open here.
    if (late) {
        const patch = await ctx.store.get(input.patchSha256);
        if (patch === null) throw new DomainError("patch", "the patch is not in the store");
        const manifest = await loadManifestAt(ctx, lease.baseCommit);
        const built = await ctx.repo.buildCommit(lease.baseCommit, [patch], "late submission", { maxFileBytes: maxApplyFileBytes(manifest) });
        if (!built.ok && built.fault) throw new Error("the hub could not apply the patch (a fault of the hub, not of the patch)");
        if (!built.ok) {
            throw built.tooLarge
                ? new DomainError("too_large", "the patch needs more memory or file space than the limits allow")
                : new DomainError("does_not_apply", "the patch does not apply on the base of the lease");
        }
    }

    try {
        return await withTx(ctx.db, async (tx) => {
            // The project lock comes first (the lock order). A stop holds it, so a stop and a submit never cross.
            await lockProject(tx, ctx.config.projectId);
            if (late) await lockLateUnit(tx, lease, input.patchSha256);
            // The row lock makes two calls for one lease run one after the other.
            const locked = await tx.query("SELECT state FROM leases WHERE id = $1 FOR UPDATE", [lease.id]);
            const first = await findSubmission(tx, lease.id, input.patchSha256);
            if (first) return submitReply(tx, lease.account, first);
            // The patch must be a blob that THIS lease uploaded: the store is shared, so a hash of a blob of another
            // lease is not a patch of this lease (and a cleanup of that lease would remove the blob).
            const own = await tx.query("SELECT 1 FROM uploads WHERE lease = $1 AND patch_sha256 = $2", [lease.id, input.patchSha256]);
            if (!own.rowCount) throw new DomainError("patch", "the patch was not uploaded under this lease");
            if (locked.rows[0]?.state === "withdrawn") throw new DomainError("stopped", "the lease is withdrawn");
            if (locked.rows[0]?.state !== (late ? "expired" : "active")) {
                throw new DomainError("lease", `the lease is ${locked.rows[0]?.state}`);
            }
            const id = `S-${randomUUID()}`;
            const now = ctx.clock();
            const seq = await record(
                tx,
                ctx.config.projectId,
                lease.account,
                {
                    type: "submission.created",
                    subject: id,
                    data: {
                        unit: lease.unit,
                        lease: lease.id,
                        account: lease.account,
                        patchSha256: input.patchSha256,
                        baseCommit: input.baseCommit,
                        localCheck: input.localCheck,
                        late,
                    },
                },
                now,
            );
            // The projection changes only an `active` lease, so a late submission leaves its lease `expired`.
            await record(
                tx,
                ctx.config.projectId,
                lease.account,
                { type: "lease.submitted", subject: lease.id, data: { submission: id } },
                now,
            );
            return submitReply(tx, lease.account, { id, created_seq: seq });
        });
    } catch (error) {
        // Two calls at the same instant: the insert of the second one failed and withTx rolled it back.
        if ((error as { code?: string }).code !== UNIQUE_VIOLATION) throw error;
        const again = await existingReply(ctx, lease.account, lease.id, input.patchSha256);
        if (again) return again;
        throw error;
    }
}

function toVerdict(row: Record<string, any>): VerdictRecord {
    return {
        class: row.v_class,
        ...(row.v_reason ? { reason: row.v_reason } : {}),
        ...(row.v_guard_code ? { guardCode: row.v_guard_code } : {}),
        failures: row.v_failures,
        tests: row.v_tests,
        logTail: row.v_log_tail ?? "",
        runner: row.v_runner,
        durationMs: row.v_duration_ms,
        ...(row.v_path_class ? { pathClass: row.v_path_class } : {}),
    };
}

/** The submissions of the account, newest first, or the one that `submissionId` names. */
export async function status(
    ctx: Ctx,
    accountId: string,
    sessionId: string,
    input: { submissionId?: string },
): Promise<{
    submissions: { id: string; unit: string; state: SubmissionState; verdict: VerdictRecord | null }[];
    inbox: InboxItem[];
}> {
    return withTx(ctx.db, async (tx) => {
        const session = await tx.query("SELECT account FROM sessions WHERE id = $1", [sessionId]);
        if (!session.rowCount || session.rows[0].account !== accountId) throw new DomainError("session");
        const rows = await tx.query(
            `SELECT s.id, s.unit, s.state,
                    v.class AS v_class, v.reason AS v_reason, v.guard_code AS v_guard_code,
                    v.failures AS v_failures, v.tests AS v_tests, c.log_tail AS v_log_tail,
                    v.runner AS v_runner, v.duration_ms AS v_duration_ms,
                    v.path_class AS v_path_class
             FROM submissions s
             LEFT JOIN LATERAL (
                 SELECT * FROM verdicts WHERE submission = s.id ORDER BY created_seq DESC LIMIT 1
             ) v ON true
             -- The log tail is not in the ledger: it is in the operational table check_logs.
             LEFT JOIN check_logs c ON c.verdict_seq = v.created_seq
             WHERE s.account = $1 AND ($2::text IS NULL OR s.id = $2)
             ORDER BY s.created_seq DESC
             LIMIT $3`,
            [accountId, input.submissionId ?? null, MAX_LISTED],
        );
        return {
            submissions: rows.rows.map((row) => ({
                id: row.id,
                unit: row.unit,
                state: row.state,
                verdict: row.v_class ? toVerdict(row) : null,
            })),
            inbox: await takeInbox(tx, accountId),
        };
    });
}
