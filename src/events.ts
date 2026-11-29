import type pg from "pg";

/** One member for each kind of event. Each later task adds its members here. */
export type LedgerEvent =
    | {
        type: "account.created";
        subject: string;
        data: { handle: string; role: "contributor" | "owner" };
    }
    | {
        type: "unit.posted";
        subject: string;
        data: {
            kind: "build";
            title: string;
            statement: string;
            interface: string;
            area: string;
            scopeWrite: string[];
            check: string;
            bundleSha256: string | null;
            expectOnBase: "fail" | "pass";
            level: "warmup" | "solid" | "hard" | "open";
            parallel: number;
            deps: string[];
            timeCapS: number;
            price: number;
        };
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
        case "unit.posted": {
            const data = event.data as Extract<LedgerEvent, { type: "unit.posted" }>["data"];
            await tx.query(
                `INSERT INTO units (id, project, kind, title, statement, interface, area, scope_write, check_id,
                                    bundle_sha256, expect_on_base, level, parallel, deps, time_cap_s, price,
                                    status, posted_seq)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'ready', $17)`,
                [
                    event.subject,
                    event.project,
                    data.kind,
                    data.title,
                    data.statement,
                    data.interface,
                    data.area,
                    data.scopeWrite,
                    data.check,
                    data.bundleSha256,
                    data.expectOnBase,
                    data.level,
                    data.parallel,
                    data.deps,
                    data.timeCapS,
                    data.price,
                    event.seq,
                ],
            );
            break;
        }
    }
}
