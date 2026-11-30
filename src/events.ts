import type pg from "pg";
import type { VerdictRecord } from "./check/verdict";
import type { Failure } from "./check/verdict";
import type { Capabilities, ReleaseReason } from "./desk";
import type { PathClass } from "./guard";
import { LIVE_SUBMISSION_STATES } from "./states";
import type { BlockReason } from "./stops";

/** One member for each kind of event. Each later task adds its members here. */
export type LedgerEvent =
    | {
        type: "account.created";
        subject: string;
        data: { handle: string; role: "contributor" | "planner" | "owner" };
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
            expectedTests: string[];
            expectOnBase: "fail" | "pass";
            level: "warmup" | "solid" | "hard" | "open";
            parallel: number;
            deps: string[];
            timeCapS: number;
            price: number;
        };
    }
    | {
        type: "bundle.base_checked";
        subject: string;
        data: { baseCommit: string; bundleSha256: string; class: "ACCEPTED" | "REJECTED"; failedTests: string[] };
    }
    | {
        type: "session.joined";
        subject: string;
        data: { account: string; capabilities: Capabilities; clientName: string; modelName: string };
    }
    | {
        type: "lease.granted";
        subject: string;
        data: {
            unit: string;
            account: string;
            session: string;
            seq: number;
            baseCommit: string;
            hardDeadline: string;
            price: number;
            /** True for a lease that the desk gave to the author of a rejected patch inside the repair window. */
            repair?: boolean;
        };
    }
    | { type: "lease.released"; subject: string; data: { reason: ReleaseReason } }
    | { type: "lease.expired"; subject: string; data: Record<string, never> }
    | {
        type: "submission.created";
        subject: string;
        data: {
            unit: string;
            lease: string;
            account: string;
            patchSha256: string;
            baseCommit: string;
            localCheck: "passed" | "failed" | "not_run";
            /** True for a submission on an expired lease (spec 10 rule 6). */
            late?: boolean;
        };
    }
    | { type: "lease.submitted"; subject: string; data: { submission: string } }
    | { type: "submission.checking"; subject: string; data: Record<string, never> }
    | {
        type: "verdict.recorded";
        subject: string;
        /** No log tail: it is output of the project code. It goes to the operational table `check_logs`. */
        data: Omit<VerdictRecord, "class" | "logTail"> & {
            class: "ACCEPTED" | "REJECTED" | "INCONCLUSIVE";
            /** False for a verdict of the hub that is not a fault of the author (a missing input of the lander). */
            countsAgainstAccount: boolean;
        };
    }
    | {
        type: "check.flaked";
        subject: string;
        /** `subject` is the commit. `tests` are the failed tests of the first result. `suspect` is the submission. */
        data: { tests: string[]; submissions: string[]; suspect: string };
    }
    | {
        type: "submission.requeued";
        subject: string;
        data: { cause: "fault" | "restart" | "checker_fault" } | { cause: "base_moved"; baseCommit: string };
    }
    | { type: "submission.superseded"; subject: string; data: { cause: "obsolete" } }
    | { type: "submission.waiting"; subject: string; data: { cause: "needs_review"; until: string } }
    | { type: "submission.stale"; subject: string; data: Record<string, never> }
    | { type: "submission.landing"; subject: string; data: Record<string, never> }
    | { type: "submission.landing_aborted"; subject: string; data: Record<string, never> }
    | { type: "submission.landed"; subject: string; data: { commit: string } }
    | { type: "unit.landed"; subject: string; data: { submission: string; commit: string } }
    | { type: "unit.reverted"; subject: string; data: { change: string | null; commit: string } }
    | { type: "unit.suspect"; subject: string; data: { revertedUnit: string; until: string } }
    | { type: "unit.confirmed"; subject: string; data: { cause: "owner" | "time" } }
    | {
        type: "unit.stopped";
        subject: string;
        data: { stop: "paused" | "blocked" | "withdrawn"; reason: BlockReason | null; leases: string[]; submissions: string[] };
    }
    | { type: "unit.resumed"; subject: string; data: Record<string, never> }
    | { type: "unit.repair_opened"; subject: string; data: { account: string; submission: string; until: string } }
    | { type: "unit.repair_closed"; subject: string; data: { tests: string[] } }
    | {
        type: "unit.updated";
        subject: string;
        data: Omit<Extract<LedgerEvent, { type: "unit.posted" }>["data"], "kind">;
    }
    | { type: "project.stopped"; subject: string; data: { part: "issue" | "intake"; cause: string } }
    | { type: "project.resumed"; subject: string; data: { part: "issue" | "intake" | "lander" } }
    | {
        type: "project.lander_stopped";
        subject: string;
        data: { cause: "foreign_commit" | "base_fails"; commit: string };
    }
    | {
        type: "change.created";
        subject: string;
        data: {
            kind: "owner" | "revert";
            account: string;
            patchSha256: string;
            baseCommit: string;
            title: string;
            revertsUnit: string | null;
            reason: string | null;
            pathClass: PathClass;
        };
    }
    | { type: "change.landing"; subject: string; data: Record<string, never> }
    | { type: "change.landing_aborted"; subject: string; data: Record<string, never> }
    | { type: "change.landed"; subject: string; data: { commit: string } }
    | {
        type: "change.rejected";
        subject: string;
        data: { reason: "does_not_apply" | "test_failed" | "resource" | "public"; failures: Failure[] };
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
                                    status, posted_seq, expected_tests)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'ready', $17, $18)`,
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
                    data.expectedTests ?? [],
                ],
            );
            break;
        }
        case "bundle.base_checked": {
            const data = event.data as Extract<LedgerEvent, { type: "bundle.base_checked" }>["data"];
            await tx.query(
                `INSERT INTO base_checks (base_commit, bundle_sha256, class, failed_tests, seq)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (base_commit, bundle_sha256) DO NOTHING`,
                [data.baseCommit, data.bundleSha256, data.class, JSON.stringify(data.failedTests), event.seq],
            );
            break;
        }
        case "session.joined": {
            const data = event.data as Extract<LedgerEvent, { type: "session.joined" }>["data"];
            await tx.query(
                `INSERT INTO sessions (id, account, client_name, model_name, capabilities, joined_at, created_seq)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                [
                    event.subject,
                    data.account,
                    data.clientName,
                    data.modelName,
                    JSON.stringify(data.capabilities),
                    event.time,
                    event.seq,
                ],
            );
            break;
        }
        case "lease.granted": {
            const data = event.data as Extract<LedgerEvent, { type: "lease.granted" }>["data"];
            await tx.query(
                `INSERT INTO leases (id, unit, account, session, seq, state, base_commit, granted_at, hard_deadline,
                                     price, granted_seq)
                 VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $8, $9, $10)`,
                [
                    event.subject,
                    data.unit,
                    data.account,
                    data.session,
                    data.seq,
                    data.baseCommit,
                    event.time,
                    data.hardDeadline,
                    data.price,
                    event.seq,
                ],
            );
            await tx.query(
                "UPDATE units SET status = 'held', next_lease_seq = $2, repair_account = NULL, repair_until = NULL WHERE id = $1",
                [data.unit, data.seq + 1],
            );
            break;
        }
        case "lease.released": {
            const data = event.data as Extract<LedgerEvent, { type: "lease.released" }>["data"];
            await endLease(tx, event.subject, "released", data.reason);
            break;
        }
        case "lease.expired": {
            await endLease(tx, event.subject, "expired", "expired");
            break;
        }
        case "submission.created": {
            const data = event.data as Extract<LedgerEvent, { type: "submission.created" }>["data"];
            await tx.query(
                `INSERT INTO submissions (id, unit, lease, account, patch_sha256, base_commit, state, state_since,
                                          created_seq)
                 VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7, $8)`,
                [event.subject, data.unit, data.lease, data.account, data.patchSha256, data.baseCommit, event.time, event.seq],
            );
            // A late submission on an expired lease takes a `ready` unit back (spec 10 rule 6).
            await tx.query("UPDATE units SET status = 'held' WHERE id = $1 AND status = 'ready'", [data.unit]);
            break;
        }
        case "lease.submitted": {
            // The unit stays `held`: nothing changes in `units`.
            await tx.query("UPDATE leases SET state = 'submitted' WHERE id = $1 AND state = 'active'", [event.subject]);
            break;
        }
        case "submission.checking": {
            await tx.query("UPDATE submissions SET state = 'checking', state_since = $2, checking_seq = $3 WHERE id = $1", [
                event.subject,
                event.time,
                event.seq,
            ]);
            break;
        }
        case "verdict.recorded": {
            const data = event.data as Extract<LedgerEvent, { type: "verdict.recorded" }>["data"];
            await tx.query(
                `INSERT INTO verdicts (submission, class, reason, guard_code, failures, tests, runner,
                                       duration_ms, path_class, counts_against_account, created_seq)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
                [
                    event.subject,
                    data.class,
                    data.reason ?? null,
                    data.guardCode ?? null,
                    JSON.stringify(data.failures),
                    JSON.stringify(data.tests),
                    data.runner,
                    data.durationMs,
                    data.pathClass ?? null,
                    data.countsAgainstAccount ?? true, // an event from before Task 10 has no such field
                    event.seq,
                ],
            );
            // A rejection does not free the unit: `unit.repair_opened` (the repair window) follows it.
            await tx.query("UPDATE submissions SET state = $2, state_since = $3 WHERE id = $1", [
                event.subject,
                data.class === "ACCEPTED" ? "accepted" : data.class === "INCONCLUSIVE" ? "unstable" : "rejected",
                event.time,
            ]);
            break;
        }
        case "check.flaked": {
            const data = event.data as Extract<LedgerEvent, { type: "check.flaked" }>["data"];
            for (const test of new Set(data.tests)) {
                await tx.query(
                    `INSERT INTO flakes (test_id, count, last_seq) VALUES ($1, 1, $2)
                     ON CONFLICT (test_id) DO UPDATE SET count = flakes.count + 1, last_seq = $2`,
                    [test, event.seq],
                );
            }
            await tx.query("UPDATE submissions SET inconclusive_count = inconclusive_count + 1 WHERE id = $1", [data.suspect]);
            break;
        }
        case "submission.requeued": {
            const data = event.data as Extract<LedgerEvent, { type: "submission.requeued" }>["data"];
            await tx.query(
                `UPDATE submissions
                 SET state = 'queued', state_since = $2, fault_count = CASE WHEN $5::boolean THEN 0 ELSE fault_count + $3 END,
                     base_commit = COALESCE($4, base_commit)
                 WHERE id = $1`,
                [
                    event.subject,
                    event.time,
                    data.cause === "fault" ? 1 : 0,
                    data.cause === "base_moved" ? data.baseCommit : null,
                    data.cause === "checker_fault",
                ],
            );
            break;
        }
        case "submission.superseded": {
            await tx.query("UPDATE submissions SET state = 'superseded', state_since = $2 WHERE id = $1", [
                event.subject,
                event.time,
            ]);
            break;
        }
        case "submission.waiting": {
            const data = event.data as Extract<LedgerEvent, { type: "submission.waiting" }>["data"];
            // The submission waits for a human. It comes from `accepted`, or from `landing` (the last read of the lander).
            await tx.query(
                `UPDATE submissions SET state = 'waiting', state_since = $2, wait_until = $3
                 WHERE id = $1 AND state IN ('accepted', 'landing')`,
                [event.subject, event.time, data.until],
            );
            break;
        }
        case "submission.stale": {
            // The hold ends. The unit is `ready` again when no lease and no live submission holds it.
            const stale = await tx.query(
                `UPDATE submissions SET state = 'stale', state_since = $2, wait_until = NULL
                 WHERE id = $1 AND state = 'waiting' RETURNING unit`,
                [event.subject, event.time],
            );
            if (!stale.rowCount) break;
            await tx.query(
                `UPDATE units
                 SET dead = dead || $2::jsonb,
                     status = CASE WHEN status = 'held'
                                    AND NOT EXISTS (SELECT 1 FROM leases WHERE unit = $1 AND state = 'active')
                                    AND NOT EXISTS (SELECT 1 FROM submissions WHERE unit = $1
                                                    AND state = ANY($3::text[]))
                                   THEN 'ready' ELSE status END
                 WHERE id = $1`,
                [stale.rows[0].unit, JSON.stringify([{ reason: "stale" }]), [...LIVE_SUBMISSION_STATES]],
            );
            break;
        }
        case "submission.landing": {
            await tx.query("UPDATE submissions SET state = 'landing', state_since = $2, wait_until = NULL WHERE id = $1", [
                event.subject,
                event.time,
            ]);
            break;
        }
        case "submission.landing_aborted": {
            await tx.query(
                "UPDATE submissions SET state = 'accepted', state_since = $2 WHERE id = $1 AND state = 'landing'",
                [event.subject, event.time],
            );
            break;
        }
        case "submission.landed": {
            await tx.query("UPDATE submissions SET state = 'landed', state_since = $2 WHERE id = $1", [
                event.subject,
                event.time,
            ]);
            break;
        }
        case "unit.landed": {
            const data = event.data as Extract<LedgerEvent, { type: "unit.landed" }>["data"];
            await tx.query("UPDATE units SET status = 'landed', landed_commit = $2 WHERE id = $1", [event.subject, data.commit]);
            break;
        }
        case "unit.reverted": {
            await tx.query("UPDATE units SET status = 'reverted', suspect_until = NULL WHERE id = $1", [event.subject]);
            break;
        }
        case "unit.suspect": {
            const data = event.data as Extract<LedgerEvent, { type: "unit.suspect" }>["data"];
            await tx.query("UPDATE units SET status = 'suspect', suspect_until = $2 WHERE id = $1", [event.subject, data.until]);
            break;
        }
        case "unit.confirmed": {
            await tx.query("UPDATE units SET status = 'landed', suspect_until = NULL WHERE id = $1", [event.subject]);
            break;
        }
        case "unit.stopped": {
            const data = event.data as Extract<LedgerEvent, { type: "unit.stopped" }>["data"];
            // The holds end, so a `held` unit becomes `ready` and the scope lock ends.
            await tx.query(
                `UPDATE units
                 SET stop = $2, stop_reason = $3, status = CASE WHEN status = 'held' THEN 'ready' ELSE status END,
                     repair_account = NULL, repair_until = NULL
                 WHERE id = $1`,
                [event.subject, data.stop, data.reason],
            );
            await tx.query("UPDATE leases SET state = 'withdrawn' WHERE id = ANY($1::text[]) AND state = 'active'", [data.leases]);
            await tx.query(
                `UPDATE submissions SET state = 'cancelled', state_since = $2
                 WHERE id = ANY($1::text[]) AND state = ANY($3::text[])`,
                [data.submissions, event.time, [...LIVE_SUBMISSION_STATES]],
            );
            break;
        }
        case "unit.resumed": {
            await tx.query("UPDATE units SET stop = 'none', stop_reason = NULL WHERE id = $1", [event.subject]);
            break;
        }
        case "unit.repair_opened": {
            const data = event.data as Extract<LedgerEvent, { type: "unit.repair_opened" }>["data"];
            await tx.query("UPDATE units SET repair_account = $2, repair_until = $3 WHERE id = $1", [
                event.subject,
                data.account,
                data.until,
            ]);
            break;
        }
        case "unit.repair_closed": {
            const data = event.data as Extract<LedgerEvent, { type: "unit.repair_closed" }>["data"];
            // The hold ends. The unit is `ready` again when no lease and no live submission holds it.
            await tx.query(
                `UPDATE units
                 SET repair_account = NULL, repair_until = NULL, dead = dead || $2::jsonb,
                     status = CASE WHEN status = 'held'
                                    AND NOT EXISTS (SELECT 1 FROM leases WHERE unit = $1 AND state = 'active')
                                    AND NOT EXISTS (SELECT 1 FROM submissions WHERE unit = $1
                                                    AND state = ANY($3::text[]))
                                   THEN 'ready' ELSE status END
                 WHERE id = $1`,
                [event.subject, JSON.stringify([{ reason: "rejected", tests: data.tests }]), [...LIVE_SUBMISSION_STATES]],
            );
            break;
        }
        case "unit.updated": {
            const data = event.data as Extract<LedgerEvent, { type: "unit.updated" }>["data"];
            await tx.query(
                `UPDATE units
                 SET title = $2, statement = $3, interface = $4, area = $5, scope_write = $6, check_id = $7,
                     bundle_sha256 = $8, expected_tests = $9, expect_on_base = $10, level = $11, parallel = $12,
                     deps = $13, time_cap_s = $14, price = $15
                 WHERE id = $1`,
                [
                    event.subject,
                    data.title,
                    data.statement,
                    data.interface,
                    data.area,
                    data.scopeWrite,
                    data.check,
                    data.bundleSha256,
                    data.expectedTests,
                    data.expectOnBase,
                    data.level,
                    data.parallel,
                    data.deps,
                    data.timeCapS,
                    data.price,
                ],
            );
            break;
        }
        case "change.created": {
            const data = event.data as Extract<LedgerEvent, { type: "change.created" }>["data"];
            await tx.query(
                `INSERT INTO changes (id, kind, account, patch_sha256, base_commit, title, reverts_unit, reason,
                                      path_class, state, created_seq)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'accepted', $10)`,
                [
                    event.subject,
                    data.kind,
                    data.account,
                    data.patchSha256,
                    data.baseCommit,
                    data.title,
                    data.revertsUnit,
                    data.reason,
                    data.pathClass,
                    event.seq,
                ],
            );
            break;
        }
        case "change.landing": {
            await tx.query("UPDATE changes SET state = 'landing' WHERE id = $1", [event.subject]);
            break;
        }
        case "change.landing_aborted": {
            await tx.query("UPDATE changes SET state = 'accepted' WHERE id = $1 AND state = 'landing'", [event.subject]);
            break;
        }
        case "change.landed": {
            const data = event.data as Extract<LedgerEvent, { type: "change.landed" }>["data"];
            await tx.query("UPDATE changes SET state = 'landed', commit = $2 WHERE id = $1", [event.subject, data.commit]);
            break;
        }
        case "change.rejected": {
            await tx.query("UPDATE changes SET state = 'rejected' WHERE id = $1", [event.subject]);
            break;
        }
        case "project.stopped":
        case "project.resumed": {
            // `hub_switches` and `lander_state` are operational tables. The caller writes them next to `record()`.
            break;
        }
        case "project.lander_stopped": {
            // `lander_state` is an operational table. The lander writes it next to `record()`.
            break;
        }
    }
}

/**
 * Ends an active lease. The unit goes back to `ready` when it has no other active lease and no live
 * submission (`queued`, `checking`, `accepted`, or `landing`), and its `dead` list gets a typed record.
 */
async function endLease(tx: pg.PoolClient, leaseId: string, state: "released" | "expired", reason: string): Promise<void> {
    const ended = await tx.query("UPDATE leases SET state = $2 WHERE id = $1 AND state = 'active' RETURNING unit", [
        leaseId,
        state,
    ]);
    if (!ended.rowCount) return;
    await tx.query(
        `UPDATE units
         SET dead = dead || $2::jsonb,
             status = CASE WHEN status = 'held'
                            AND NOT EXISTS (SELECT 1 FROM leases WHERE unit = $1 AND state = 'active')
                            AND NOT EXISTS (SELECT 1 FROM submissions WHERE unit = $1
                                            AND state = ANY($3::text[]))
                           THEN 'ready' ELSE status END
         WHERE id = $1`,
        [ended.rows[0].unit, JSON.stringify([{ reason }]), [...LIVE_SUBMISSION_STATES]],
    );
}
