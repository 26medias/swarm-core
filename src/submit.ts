import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { VerdictRecord } from "./check/verdict";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import { resolveLease, takeInbox, useLease, type InboxItem } from "./desk";
import { DomainError } from "./errors";
import { record } from "./ledger";

export type SubmissionState = "queued" | "checking" | "accepted" | "landing" | "landed" | "rejected";

const MAX_LISTED = 20;
const UNIQUE_VIOLATION = "23505";

/** Stores the patch of a lease. It needs an active lease and renews it. */
export async function storePatchForLease(ctx: Ctx, token: string, bytes: Buffer): Promise<{ patchSha256: string }> {
    await useLease(ctx, token);
    return { patchSha256: await ctx.store.put(bytes) };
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
 * Hands in the patch of a lease. A repeated call with the same lease and patch returns the first
 * submission, also when the lease is now `submitted`. Another patch needs an active lease.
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

    try {
        await useLease(ctx, token);
    } catch (error) {
        // A call at the same instant may have submitted the lease after the check above.
        if (error instanceof DomainError && error.code === "lease") {
            const first = await existingReply(ctx, lease.account, lease.id, input.patchSha256);
            if (first) return first;
        }
        throw error;
    }
    if ((await ctx.store.get(input.patchSha256)) === null) throw new DomainError("patch", "the patch is not in the store");
    if (input.baseCommit !== lease.baseCommit) throw new DomainError("base", "the base commit is not the base of the lease");

    try {
        return await withTx(ctx.db, async (tx) => {
            // The lock makes two calls for one lease run one after the other.
            const locked = await tx.query("SELECT state FROM leases WHERE id = $1 FOR UPDATE", [lease.id]);
            const first = await findSubmission(tx, lease.id, input.patchSha256);
            if (first) return submitReply(tx, lease.account, first);
            if (locked.rows[0]?.state !== "active") throw new DomainError("lease", `the lease is ${locked.rows[0]?.state}`);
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
                    },
                },
                now,
            );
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
