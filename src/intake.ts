import type pg from "pg";
import { CheckerStopped } from "./check/localChecker";
import type { VerdictRecord } from "./check/verdict";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import { record } from "./ledger";
import { loadManifestAt } from "./units";
import { lockProject } from "./stops";
import { recordVerdict } from "./verdicts";

const SYSTEM_ACTOR = "system";
/** A submission with this many faults stays in `queued`, and the intake skips it. */
const MAX_FAULTS = 2;

export type IntakeResult =
    | { kind: "idle" }
    | { kind: "checked"; submission: string; verdict: "ACCEPTED" | "REJECTED" }
    | { kind: "fault"; submission: string };

interface Claimed {
    id: string;
    unit: string;
    account: string;
    patchSha256: string;
    baseCommit: string;
    faultCount: number;
    /** The seq of the `submission.checking` event of this claim. */
    checkingSeq: number;
}

/**
 * In one transaction: takes the oldest submission in `queued` with fewer than 2 faults, and records
 * `submission.checking`. Another session that runs at the same time takes another row.
 */
async function claimNext(ctx: Ctx): Promise<Claimed | null> {
    return withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        const found = await tx.query(
            `SELECT id, unit, account, patch_sha256, base_commit, fault_count
             FROM submissions
             WHERE state = 'queued' AND fault_count < $1
             ORDER BY created_seq
             LIMIT 1
             FOR UPDATE SKIP LOCKED`,
            [MAX_FAULTS],
        );
        if (!found.rowCount) return null;
        const row = found.rows[0];
        const checkingSeq = await record(
            tx,
            ctx.config.projectId,
            SYSTEM_ACTOR,
            { type: "submission.checking", subject: row.id, data: {} },
            ctx.clock(),
        );
        return {
            id: row.id,
            unit: row.unit,
            account: row.account,
            patchSha256: row.patch_sha256,
            baseCommit: row.base_commit,
            faultCount: row.fault_count,
            checkingSeq,
        };
    });
}

/** A `FAULT` for an exception of the check: the machine failed, not the patch. */
const exceptionFault = (): VerdictRecord => ({
    class: "FAULT",
    failures: [],
    tests: [],
    logTail: "",
    runner: "intake",
    durationMs: 0,
});

/** Runs the check of a claimed submission. It holds no transaction. */
async function runCheck(ctx: Ctx, claimed: Claimed): Promise<VerdictRecord> {
    const unit = (await ctx.db.query("SELECT scope_write, check_id, bundle_sha256, expected_tests FROM units WHERE id = $1", [claimed.unit]))
        .rows[0];
    if (!unit) throw new Error(`intake: unit ${claimed.unit} is not in the projection`);
    const patch = await ctx.store.get(claimed.patchSha256);
    if (patch === null) throw new Error(`intake: patch ${claimed.patchSha256} is not in the store`);
    const bundle = unit.bundle_sha256 ? await ctx.store.get(unit.bundle_sha256) : null;
    if (unit.bundle_sha256 && bundle === null) throw new Error(`intake: bundle ${unit.bundle_sha256} is not in the store`);
    const manifest = await loadManifestAt(ctx, claimed.baseCommit);
    const check = Object.hasOwn(manifest.checks, unit.check_id) ? manifest.checks[unit.check_id] : undefined;
    if (!check) throw new Error(`intake: check ${unit.check_id} is not in the manifest at ${claimed.baseCommit}`);
    return ctx.checker.checkSubmission({
        baseCommit: claimed.baseCommit,
        patch,
        bundle,
        unit: { id: claimed.unit, scopeWrite: unit.scope_write },
        manifest,
        check,
        expectedTests: unit.expected_tests,
    });
}

/**
 * Locks the row of the submission. Returns true only when the `submission.checking` event of this claim is
 * still the newest state event of the submission: the state is `checking`, and no later claim took it.
 */
async function stillChecking(tx: pg.PoolClient, claimed: Claimed): Promise<boolean> {
    const row = await tx.query("SELECT state, checking_seq FROM submissions WHERE id = $1 FOR UPDATE", [claimed.id]);
    return row.rows[0]?.state === "checking" && row.rows[0].checking_seq === claimed.checkingSeq;
}

/**
 * The first statements of each transaction of the intake that records a result: the project lock, and then
 * `stillChecking` (the row lock). LOCK ORDER: with the row lock first, a stop that holds the project lock and
 * cancels the submission deadlocks with this transaction.
 */
async function stillCheckingLocked(ctx: Ctx, tx: pg.PoolClient, claimed: Claimed): Promise<boolean> {
    await lockProject(tx, ctx.config.projectId);
    return stillChecking(tx, claimed);
}

/**
 * Checks the oldest queued submission. The claim and the result are two transactions; the check runs
 * between them with no transaction open.
 */
export async function processNextSubmission(ctx: Ctx): Promise<IntakeResult> {
    const claimed = await claimNext(ctx);
    if (!claimed) return { kind: "idle" };
    let result: VerdictRecord;
    try {
        result = await runCheck(ctx, claimed);
    } catch (error) {
        if (error instanceof CheckerStopped) {
            // The hub stops, and the check did not finish. This is not a fault of the submission: it goes back
            // in `queued` with the cause `restart` (no change of `fault_count`), as after a stop of the hub.
            await withTx(ctx.db, async (tx) => {
                if (!(await stillCheckingLocked(ctx, tx, claimed))) return;
                await record(
                    tx,
                    ctx.config.projectId,
                    SYSTEM_ACTOR,
                    { type: "submission.requeued", subject: claimed.id, data: { cause: "restart" } },
                    ctx.clock(),
                );
            });
            return { kind: "idle" };
        }
        // An exception counts as a fault, so the fault rule ends the retries.
        process.stderr.write(
            `intake: the check of ${claimed.id} failed: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        result = exceptionFault();
    }

    if (result.class === "FAULT" && result.failures.some((failure) => failure.name === "disk_low")) {
        // The disk of the hub is nearly full. This is not a fault of the submission: it goes back in `queued` with
        // the cause `restart` (no change of `fault_count`), and the next pass checks it again.
        await withTx(ctx.db, async (tx) => {
            if (!(await stillChecking(tx, claimed))) return;
            await record(
                tx,
                ctx.config.projectId,
                SYSTEM_ACTOR,
                { type: "submission.requeued", subject: claimed.id, data: { cause: "restart" } },
                ctx.clock(),
            );
        });
        return { kind: "idle" };
    }

    if (result.class === "FAULT") {
        const requeued = await withTx(ctx.db, async (tx) => {
            if (!(await stillCheckingLocked(ctx, tx, claimed))) return false;
            await record(
                tx,
                ctx.config.projectId,
                SYSTEM_ACTOR,
                { type: "submission.requeued", subject: claimed.id, data: { cause: "fault" } },
                ctx.clock(),
            );
            return true;
        });
        if (requeued && claimed.faultCount + 1 >= MAX_FAULTS) {
            process.stderr.write(`intake: submission ${claimed.id} had ${MAX_FAULTS} faults and stays in queued\n`);
        }
        return requeued ? { kind: "fault", submission: claimed.id } : { kind: "idle" };
    }

    const verdict = result.class;
    const recorded = await withTx(ctx.db, async (tx) => {
        // A requeue may have taken the submission while the check ran. Then this result is old.
        if (!(await stillCheckingLocked(ctx, tx, claimed))) return false;
        await recordVerdict(ctx, tx, claimed, { ...result, class: verdict });
        return true;
    });
    return recorded ? { kind: "checked", submission: claimed.id, verdict } : { kind: "idle" };
}

/**
 * Puts each submission in `checking` for more than `olderThanS` seconds back in `queued`, with cause
 * `restart` (this cause does not change `fault_count`). Returns how many it requeued.
 */
export async function requeueStuck(ctx: Ctx, olderThanS: number): Promise<number> {
    const now = ctx.clock();
    const cutoff = new Date(now.getTime() - olderThanS * 1000);
    return withTx(ctx.db, async (tx) => {
        const stuck = await tx.query(
            `SELECT id FROM submissions WHERE state = 'checking' AND state_since < $1
             ORDER BY created_seq FOR UPDATE SKIP LOCKED`,
            [cutoff],
        );
        for (const { id } of stuck.rows) {
            await record(
                tx,
                ctx.config.projectId,
                SYSTEM_ACTOR,
                { type: "submission.requeued", subject: id, data: { cause: "restart" } },
                now,
            );
        }
        return stuck.rowCount ?? 0;
    });
}
