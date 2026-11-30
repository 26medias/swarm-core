import type pg from "pg";
import { CheckerStopped } from "./check/localChecker";
import type { VerdictRecord } from "./check/verdict";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import { record } from "./ledger";
import { maxApplyFileBytes, type CheckDefinition, type Manifest } from "./manifest";
import { judgeBaseRun, loadManifestAt } from "./units";
import { lockProject, partState, stopPart, stopUnitTx } from "./stops";
import { recordVerdict } from "./verdicts";

const SYSTEM_ACTOR = "system";
/** A submission with this many faults stays in `queued`, and the intake skips it. */
export const MAX_FAULTS = 2;

export type IntakeResult =
    | { kind: "idle" }
    | { kind: "checked"; submission: string; verdict: "ACCEPTED" | "REJECTED" }
    | { kind: "fault"; submission: string }
    | { kind: "superseded"; submission: string }
    | { kind: "stopped"; cause: "checker_fault" };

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

const isDiskLow = (result: VerdictRecord): boolean =>
    result.class === "FAULT" && result.failures.some((failure) => failure.name === "disk_low");

/** The result of `runCheck`: a result of the checker, or the news that the unit is obsolete on the base. */
type CheckOutcome = { kind: "result"; result: VerdictRecord } | { kind: "obsolete" } | { kind: "missing_input" };

/** Records `bundle.base_checked` (the cache of the run on the base) in its own transaction. */
async function cacheBaseCheck(
    ctx: Ctx,
    claimed: Claimed,
    bundleSha256: string,
    cls: "ACCEPTED" | "REJECTED",
    failedTests: string[],
): Promise<void> {
    await withTx(ctx.db, async (tx) => {
        await record(
            tx,
            ctx.config.projectId,
            SYSTEM_ACTOR,
            {
                type: "bundle.base_checked",
                subject: claimed.unit,
                data: { baseCommit: claimed.baseCommit, bundleSha256, class: cls, failedTests },
            },
            ctx.clock(),
        );
    });
}

/**
 * The run on the base (spec 11.4 rule 2) for a unit with `expect_on_base = fail`: the check of the unit on the
 * base commit of the submission with the bundle, judged with the table of the post of a unit. One run for each
 * pair of base commit and bundle: `base_checks` is the cache. Returns "ok" (the unit still fails on its base),
 * "obsolete" (it passes: the code of the unit is already there), or a `FAULT` result (a fault of the submission,
 * and no cache row). `CheckerStopped` goes to the caller.
 */
async function runOnBase(
    ctx: Ctx,
    claimed: Claimed,
    unit: Record<string, any>,
    bundle: Buffer | null,
    manifest: Manifest,
    check: CheckDefinition,
): Promise<"ok" | "obsolete" | VerdictRecord> {
    if (bundle !== null) {
        const cached = await ctx.db.query("SELECT class FROM base_checks WHERE base_commit = $1 AND bundle_sha256 = $2", [
            claimed.baseCommit,
            unit.bundle_sha256,
        ]);
        if (cached.rowCount) return cached.rows[0].class === "ACCEPTED" ? "obsolete" : "ok";
    }
    let run: VerdictRecord | null = null;
    if (bundle !== null) {
        try {
            const built = await ctx.repo.buildCommit(claimed.baseCommit, [bundle], `bundle of ${claimed.unit}`, {
                maxFileBytes: maxApplyFileBytes(manifest),
            });
            run = built.ok ? await ctx.checker.checkCommit({ commit: built.commit, check }) : exceptionFault();
        } catch (error) {
            if (error instanceof CheckerStopped) throw error;
            run = exceptionFault();
        }
    }
    // A full disk is not evidence about the patch: the caller handles it as a result of the check.
    if (run !== null && isDiskLow(run)) return run;
    const outcome = judgeBaseRun({ unitId: claimed.unit, expectOnBase: "fail", judgeRoot: manifest.judgeRoot, run });
    if (outcome.ok) {
        await cacheBaseCheck(ctx, claimed, unit.bundle_sha256, "REJECTED", outcome.baseCheck?.failedTests ?? []);
        return "ok";
    }
    if (outcome.code === "passes_on_base") {
        await cacheBaseCheck(ctx, claimed, unit.bundle_sha256, "ACCEPTED", []);
        return "obsolete";
    }
    // Any other outcome is not evidence about the patch, and it is not cached: it is a fault of the submission.
    return exceptionFault();
}

/** Runs the check of a claimed submission. It holds no transaction. */
async function runCheck(ctx: Ctx, claimed: Claimed): Promise<CheckOutcome> {
    const unit = (
        await ctx.db.query(
            "SELECT scope_write, check_id, bundle_sha256, expected_tests, expect_on_base FROM units WHERE id = $1",
            [claimed.unit],
        )
    ).rows[0];
    if (!unit) throw new Error(`intake: unit ${claimed.unit} is not in the projection`);
    const patch = await ctx.store.get(claimed.patchSha256);
    // A blob that is gone from the store is a fault of the hub, not of the author: `rejectMissingInput`.
    if (patch === null) {
        process.stderr.write(`intake: patch ${claimed.patchSha256} of ${claimed.id} is not in the store\n`);
        return { kind: "missing_input" };
    }
    const bundle = unit.bundle_sha256 ? await ctx.store.get(unit.bundle_sha256) : null;
    if (unit.bundle_sha256 && bundle === null) {
        process.stderr.write(`intake: bundle ${unit.bundle_sha256} of ${claimed.id} is not in the store\n`);
        return { kind: "missing_input" };
    }
    const manifest = await loadManifestAt(ctx, claimed.baseCommit);
    const check = Object.hasOwn(manifest.checks, unit.check_id) ? manifest.checks[unit.check_id] : undefined;
    if (!check) throw new Error(`intake: check ${unit.check_id} is not in the manifest at ${claimed.baseCommit}`);
    if (unit.expect_on_base === "fail") {
        const gate = await runOnBase(ctx, claimed, unit, bundle, manifest, check);
        if (gate === "obsolete") return { kind: "obsolete" };
        if (gate !== "ok") return { kind: "result", result: gate };
    }
    const result = await ctx.checker.checkSubmission({
        baseCommit: claimed.baseCommit,
        patch,
        bundle,
        unit: { id: claimed.unit, scopeWrite: unit.scope_write },
        manifest,
        check,
        expectedTests: unit.expected_tests,
    });
    return { kind: "result", result };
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

/** Records `submission.requeued` with the cause `restart` (no change of `fault_count`), only if the claim still holds. */
async function requeueRestart(ctx: Ctx, claimed: Claimed): Promise<void> {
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
}

/**
 * The patch or the bundle of the submission is not in the store. The author did not cause that, so the verdict is
 * `REJECTED` `resource` with `countsAgainstAccount` false (as the lander does for its own missing input). It is
 * not a fault of the check: no run, no fault count, and the intake does not stop.
 */
async function rejectMissingInput(ctx: Ctx, claimed: Claimed): Promise<IntakeResult> {
    const done = await withTx(ctx.db, async (tx) => {
        if (!(await stillCheckingLocked(ctx, tx, claimed))) return false;
        await recordVerdict(
            ctx,
            tx,
            claimed,
            {
                class: "REJECTED",
                reason: "resource",
                failures: [{ name: "intake_input" }],
                tests: [],
                logTail: "",
                runner: "intake",
                durationMs: 0,
            },
            { countsAgainstAccount: false },
        );
        return true;
    });
    return done ? { kind: "checked", submission: claimed.id, verdict: "REJECTED" } : { kind: "idle" };
}

/** The unit is obsolete on the base of the submission: it passes with no patch. Supersede, and block the unit. */
async function supersede(ctx: Ctx, claimed: Claimed): Promise<IntakeResult> {
    const done = await withTx(ctx.db, async (tx) => {
        if (!(await stillCheckingLocked(ctx, tx, claimed))) return false;
        await record(
            tx,
            ctx.config.projectId,
            SYSTEM_ACTOR,
            { type: "submission.superseded", subject: claimed.id, data: { cause: "obsolete" } },
            ctx.clock(),
        );
        await stopUnitTx(ctx, tx, SYSTEM_ACTOR, claimed.unit, { kind: "blocked", reason: "obsolete" });
        return true;
    });
    return done ? { kind: "superseded", submission: claimed.id } : { kind: "idle" };
}

/**
 * The fault rule (spec 8.3). The first fault puts the submission back in `queued`. At the second fault the
 * submission stays in `checking` while the check of the unit runs on its base commit alone (a crash then leaves
 * it in `checking`, and `requeueStuck` puts it back with the cause `restart`). A base that passes means the
 * checker is healthy, so the patch gets `REJECTED` `resource`. Any other result means the checker or the base
 * is broken: no blame for the patch, the intake stops, and the owner gets an alert.
 */
async function handleFault(ctx: Ctx, claimed: Claimed): Promise<IntakeResult> {
    if (claimed.faultCount + 1 < MAX_FAULTS) {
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
        return requeued ? { kind: "fault", submission: claimed.id } : { kind: "idle" };
    }
    let baseRun: VerdictRecord | null = null;
    try {
        const unit = (await ctx.db.query("SELECT check_id FROM units WHERE id = $1", [claimed.unit])).rows[0];
        const manifest = await loadManifestAt(ctx, claimed.baseCommit);
        const check = unit && Object.hasOwn(manifest.checks, unit.check_id) ? manifest.checks[unit.check_id] : undefined;
        if (check) baseRun = await ctx.checker.checkCommit({ commit: claimed.baseCommit, check });
    } catch (error) {
        if (error instanceof CheckerStopped) {
            await requeueRestart(ctx, claimed);
            return { kind: "idle" };
        }
        // An exception counts as a run that is not ACCEPTED.
        process.stderr.write(
            `intake: the run on the base of ${claimed.id} failed: ${error instanceof Error ? error.message : String(error)}\n`,
        );
    }
    if (baseRun !== null && isDiskLow(baseRun)) {
        await requeueRestart(ctx, claimed);
        return { kind: "idle" };
    }
    return withTx(ctx.db, async (tx): Promise<IntakeResult> => {
        if (!(await stillCheckingLocked(ctx, tx, claimed))) return { kind: "idle" };
        if (baseRun?.class === "ACCEPTED") {
            await recordVerdict(ctx, tx, claimed, {
                class: "REJECTED",
                reason: "resource",
                failures: [{ name: "fault_twice" }],
                tests: [],
                logTail: "",
                runner: "intake",
                durationMs: 0,
            });
            return { kind: "checked", submission: claimed.id, verdict: "REJECTED" };
        }
        await record(
            tx,
            ctx.config.projectId,
            SYSTEM_ACTOR,
            { type: "submission.requeued", subject: claimed.id, data: { cause: "checker_fault" } },
            ctx.clock(),
        );
        await stopPart(ctx, tx, SYSTEM_ACTOR, "intake", "checker_fault", { submission: claimed.id });
        return { kind: "stopped", cause: "checker_fault" };
    });
}

/**
 * Checks the oldest queued submission. The claim and the result are separate transactions; each check runs
 * between them with no transaction open.
 */
export async function processNextSubmission(ctx: Ctx): Promise<IntakeResult> {
    if ((await partState(ctx.db, ctx.config.projectId, "intake")).stopped) return { kind: "stopped", cause: "checker_fault" };
    const claimed = await claimNext(ctx);
    if (!claimed) return { kind: "idle" };
    let outcome: CheckOutcome;
    try {
        outcome = await runCheck(ctx, claimed);
    } catch (error) {
        if (error instanceof CheckerStopped) {
            // The hub stops, and the check did not finish. This is not a fault of the submission: it goes back
            // in `queued` with the cause `restart` (no change of `fault_count`), as after a stop of the hub.
            await requeueRestart(ctx, claimed);
            return { kind: "idle" };
        }
        // An exception counts as a fault, so the fault rule ends the retries.
        process.stderr.write(
            `intake: the check of ${claimed.id} failed: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        outcome = { kind: "result", result: exceptionFault() };
    }
    if (outcome.kind === "obsolete") return supersede(ctx, claimed);
    if (outcome.kind === "missing_input") return rejectMissingInput(ctx, claimed);
    const result = outcome.result;

    if (isDiskLow(result)) {
        // The disk of the hub is nearly full. This is not a fault of the submission: it goes back in `queued` with
        // the cause `restart` (no change of `fault_count`), and the next pass checks it again.
        await requeueRestart(ctx, claimed);
        return { kind: "idle" };
    }
    // A checker never gives INCONCLUSIVE (only the lander does). If one did, it is not a verdict: it counts as a fault.
    if (result.class === "FAULT" || result.class === "INCONCLUSIVE") return handleFault(ctx, claimed);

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
