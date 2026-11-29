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
export async function applyEvent(_tx: pg.PoolClient, event: StoredEvent): Promise<void> {
    switch (event.type) {
        case "account.created":
            break;
    }
}
