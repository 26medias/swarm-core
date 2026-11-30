import type pg from "pg";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import { DomainError } from "./errors";
import { record } from "./ledger";
import { LIVE_SUBMISSION_STATES } from "./states";

export type BlockReason = "needs_decision" | "missing_dependency" | "obsolete" | "check_unstable" | "dependency_reverted";
export type Stop = { kind: "paused" } | { kind: "blocked"; reason: BlockReason } | { kind: "withdrawn" };

/** A unit in one of these statuses takes no stop. */
const FINAL_STATUSES: readonly string[] = ["landed", "suspect", "reverted"];

/**
 * Takes the advisory lock of the project for the rest of the transaction. LOCK ORDER: each transaction that can
 * record a verdict, a stop, or a hold calls this as its FIRST statement, before any row lock. A row lock and then
 * this lock, against this lock and then an update of that row, in another transaction, deadlock.
 */
export async function lockProject(tx: pg.PoolClient, project: string): Promise<void> {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [project]);
}

async function readUnit(ctx: Ctx, tx: pg.PoolClient, unitId: string): Promise<Record<string, any>> {
    const found = await tx.query("SELECT id, project, status, stop, stop_reason FROM units WHERE id = $1", [unitId]);
    if (!found.rowCount || found.rows[0].project !== ctx.config.projectId) throw new DomainError("id", "unknown unit");
    return found.rows[0];
}

/**
 * Puts a stop on a unit. The caller holds the project lock. A unit that is `landed`, `suspect`, or `reverted`, or
 * that has the stop `withdrawn`, gives DomainError("state"). The same stop with the same reason records nothing.
 * Else it records `unit.stopped` with the active leases and the live submissions of the unit, and tells each
 * account of the two lists in the inbox.
 */
export async function stopUnitTx(ctx: Ctx, tx: pg.PoolClient, actor: string, unitId: string, stop: Stop): Promise<void> {
    const unit = await readUnit(ctx, tx, unitId);
    if (FINAL_STATUSES.includes(unit.status) || unit.stop === "withdrawn") {
        throw new DomainError("state", `the unit is ${unit.status} with the stop ${unit.stop}`);
    }
    const reason = stop.kind === "blocked" ? stop.reason : null;
    if (unit.stop === stop.kind && unit.stop_reason === reason) return;
    const leases = await tx.query("SELECT id, account FROM leases WHERE unit = $1 AND state = 'active' ORDER BY id", [unitId]);
    const submissions = await tx.query(
        "SELECT id, account FROM submissions WHERE unit = $1 AND state = ANY($2::text[]) ORDER BY created_seq",
        [unitId, [...LIVE_SUBMISSION_STATES]],
    );
    await record(
        tx,
        ctx.config.projectId,
        actor,
        {
            type: "unit.stopped",
            subject: unitId,
            data: {
                stop: stop.kind,
                reason,
                leases: leases.rows.map((row) => row.id),
                submissions: submissions.rows.map((row) => row.id),
            },
        },
        ctx.clock(),
    );
    const accounts = new Set<string>([...leases.rows, ...submissions.rows].map((row) => row.account));
    for (const account of [...accounts].sort()) {
        // The inbox is not a projection: a rebuild does not touch it.
        await tx.query("INSERT INTO inbox (account, kind, data) VALUES ($1, 'notice', $2)", [
            account,
            JSON.stringify({ unit: unitId, stop: stop.kind, reason }),
        ]);
    }
}

/** `stopUnitTx` in its own transaction. It takes the project lock first. */
export async function stopUnit(ctx: Ctx, actor: string, unitId: string, stop: Stop): Promise<void> {
    await withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        await stopUnitTx(ctx, tx, actor, unitId, stop);
    });
}

/**
 * Ends the stop of a unit. A unit with no stop, or with the stop `withdrawn`, gives DomainError("state"). A
 * blocked stop ends only here: the end of each cause is an action of the owner.
 */
export async function resumeUnit(ctx: Ctx, actor: string, unitId: string): Promise<void> {
    await withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        const unit = await readUnit(ctx, tx, unitId);
        if (unit.stop === "none" || unit.stop === "withdrawn") throw new DomainError("state", `the unit has the stop ${unit.stop}`);
        await record(tx, ctx.config.projectId, actor, { type: "unit.resumed", subject: unitId, data: {} }, ctx.clock());
    });
}
