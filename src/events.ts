import type pg from "pg";

/** One member for each kind of event. Each later task adds its members here. */
export type LedgerEvent = {
    type: "account.created";
    subject: string;
    data: { handle: string; role: "contributor" | "owner" };
};

export interface StoredEvent {
    seq: number;
    time: Date;
    project: string;
    type: string;
    actor: string;
    subject: string;
    data: unknown;
}

/**
 * Updates the projection tables for one event. A projection takes each time from the
 * event row or from the event data, and never from now().
 */
export async function applyEvent(tx: pg.PoolClient, event: StoredEvent): Promise<void> {
    switch (event.type) {
        case "account.created": {
            const data = event.data as Extract<LedgerEvent, { type: "account.created" }>["data"];
            await tx.query("INSERT INTO accounts (id, handle, role, created_seq) VALUES ($1, $2, $3, $4)", [
                event.subject,
                data.handle,
                data.role,
                event.seq,
            ]);
            break;
        }
    }
}
