import type pg from "pg";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import { record } from "./ledger";
import { REPAIR_WINDOW_S } from "./limits";
import { lockProject } from "./stops";

const SYSTEM_ACTOR = "system";

/**
 * Opens the repair window of a rejected submission: the unit stays `held` for the author account until
 * `now + REPAIR_WINDOW_S`, and `next` gives it back to that account first. The caller holds the project lock.
 * A unit that is not `held` or that has a stop takes no window.
 */
export async function openRepair(
    ctx: Ctx,
    tx: pg.PoolClient,
    s: { id: string; unit: string; account: string },
    now: Date,
): Promise<void> {
    const unit = await tx.query("SELECT status, stop FROM units WHERE id = $1", [s.unit]);
    if (unit.rows[0]?.status !== "held" || unit.rows[0].stop !== "none") return;
    const until = new Date(now.getTime() + REPAIR_WINDOW_S * 1000);
    await record(
        tx,
        ctx.config.projectId,
        SYSTEM_ACTOR,
        { type: "unit.repair_opened", subject: s.unit, data: { account: s.account, submission: s.id, until: until.toISOString() } },
        now,
    );
}

/**
 * Ends each hold whose time passed (now: the repair windows). It records `unit.repair_closed` with the names of
 * the failures of the newest `REJECTED` verdict of the unit. It also records `unit.confirmed` (cause `time`) for each
 * `suspect` unit whose time passed. And it records `submission.stale` for each `waiting` submission whose time for a
 * human passed. Returns how many holds it ended. The caller holds the project lock.
 */
export async function closeDueHolds(ctx: Ctx, tx: pg.PoolClient, now: Date): Promise<number> {
    const due = await tx.query(
        "SELECT id FROM units WHERE project = $1 AND repair_until < $2 ORDER BY posted_seq FOR UPDATE",
        [ctx.config.projectId, now],
    );
    for (const { id } of due.rows) {
        const verdict = await tx.query(
            `SELECT v.failures FROM verdicts v JOIN submissions s ON s.id = v.submission
             WHERE s.unit = $1 AND v.class = 'REJECTED' ORDER BY v.created_seq DESC LIMIT 1`,
            [id],
        );
        const failures: { name: string }[] = verdict.rows[0]?.failures ?? [];
        await record(
            tx,
            ctx.config.projectId,
            SYSTEM_ACTOR,
            { type: "unit.repair_closed", subject: id, data: { tests: failures.map((failure) => failure.name) } },
            now,
        );
    }
    const suspect = await tx.query(
        "SELECT id FROM units WHERE project = $1 AND status = 'suspect' AND suspect_until < $2 ORDER BY posted_seq FOR UPDATE",
        [ctx.config.projectId, now],
    );
    for (const { id } of suspect.rows) {
        await record(tx, ctx.config.projectId, SYSTEM_ACTOR, { type: "unit.confirmed", subject: id, data: { cause: "time" } }, now);
    }
    const waiting = await tx.query(
        `SELECT s.id FROM submissions s JOIN units u ON u.id = s.unit
         WHERE u.project = $1 AND s.state = 'waiting' AND s.wait_until < $2 ORDER BY s.created_seq FOR UPDATE OF s`,
        [ctx.config.projectId, now],
    );
    for (const { id } of waiting.rows) {
        await record(tx, ctx.config.projectId, SYSTEM_ACTOR, { type: "submission.stale", subject: id, data: {} }, now);
    }
    return (due.rowCount ?? 0) + (suspect.rowCount ?? 0) + (waiting.rowCount ?? 0);
}

/** `closeDueHolds` in its own transaction. It takes the project lock first. Returns how many holds it ended. */
export async function sweepHolds(ctx: Ctx): Promise<number> {
    return withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        return closeDueHolds(ctx, tx, ctx.clock());
    });
}
