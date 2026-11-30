import type pg from "pg";
import { withTx } from "./db";
import { applyEvent, type LedgerEvent, type StoredEvent } from "./events";

export type { StoredEvent };

/** The projection tables. A rebuild empties them. Each later task adds its tables here. */
export const PROJECTION_TABLES: string[] = ["accounts", "units", "sessions", "leases", "submissions", "verdicts", "base_checks", "flakes", "changes"];

/**
 * Appends one event to the ledger with the time `at`, updates the projections in the same
 * transaction, and returns the seq of the new row.
 */
export async function record(
    tx: pg.PoolClient,
    project: string,
    actor: string,
    event: LedgerEvent,
    at: Date,
): Promise<number> {
    const result = await tx.query(
        `INSERT INTO ledger (time, project, type, actor, subject, data)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING seq, time, project, type, actor, subject, data`,
        [at, project, event.type, actor, event.subject, JSON.stringify(event.data)],
    );
    const stored: StoredEvent = result.rows[0];
    await applyEvent(tx, stored);
    return stored.seq;
}

export async function readEvents(
    db: pg.Pool,
    opts: { afterSeq?: number; limit?: number } = {},
): Promise<StoredEvent[]> {
    const result = await db.query(
        "SELECT seq, time, project, type, actor, subject, data FROM ledger WHERE seq > $1 ORDER BY seq LIMIT $2",
        [opts.afterSeq ?? 0, opts.limit ?? null],
    );
    return result.rows;
}

/**
 * In one transaction: empties each projection table, then replays the ledger in seq order.
 * The transaction first takes a SHARE lock of the ledger, so no event is recorded during the rebuild
 * (a call that records an event waits). It also waits for each write to the ledger that is open now.
 */
export async function rebuildProjections(db: pg.Pool): Promise<void> {
    await withTx(db, async (tx) => {
        await tx.query("LOCK TABLE ledger IN SHARE MODE");
        for (const table of PROJECTION_TABLES) {
            await tx.query(`DELETE FROM ${tx.escapeIdentifier(table)}`);
        }
        const result = await tx.query(
            "SELECT seq, time, project, type, actor, subject, data FROM ledger ORDER BY seq",
        );
        for (const row of result.rows) {
            await applyEvent(tx, row);
        }
    });
}
