import type { Ctx } from "./ctx";
import { partState, type Part } from "./stops";

export interface QueueStatus {
    /** Units with no stop, by status. A status with no unit has no key. */
    units: Record<string, number>;
    /** Units with a stop, by kind. The three keys are always present. */
    stops: Record<string, number>;
    /** Submissions by state. A state with no submission has no key. */
    submissions: Record<string, number>;
    parts: Record<Part, { stopped: boolean; cause: string | null }>;
    /** The age in seconds of the oldest submission in the state `queued`, or null when there is none. */
    oldestQueuedS: number | null;
    /** The 20 newest alerts. Each one has a kind and typed data only: no free text of a contributor. */
    alerts: { kind: string; data: Record<string, unknown>; at: string }[];
}

const ALERT_LIMIT = 20;

/**
 * The state of the queue for a planner. It has counts and typed fields only. It never has text that a contributor
 * wrote (spec 14.3). A stopped unit keeps the status `ready` (spec 8.1 says it is not ready for work), so the units
 * are counted by status for the stop `none` only, and the stops are counted on their own.
 */
export async function queueStatus(ctx: Ctx): Promise<QueueStatus> {
    const project = ctx.config.projectId;
    const units: Record<string, number> = {};
    for (const row of (
        await ctx.db.query("SELECT status, count(*)::int AS n FROM units WHERE project = $1 AND stop = 'none' GROUP BY status", [project])
    ).rows) {
        units[row.status] = row.n;
    }
    const stops: Record<string, number> = { paused: 0, blocked: 0, withdrawn: 0 };
    for (const row of (
        await ctx.db.query("SELECT stop, count(*)::int AS n FROM units WHERE project = $1 AND stop <> 'none' GROUP BY stop", [project])
    ).rows) {
        stops[row.stop] = row.n;
    }
    // A submission has no project column: the hub serves one project, and the units tell which submissions are ours.
    const submissions: Record<string, number> = {};
    for (const row of (
        await ctx.db.query(
            `SELECT s.state, count(*)::int AS n FROM submissions s JOIN units u ON u.id = s.unit
             WHERE u.project = $1 GROUP BY s.state`,
            [project],
        )
    ).rows) {
        submissions[row.state] = row.n;
    }
    const oldest = await ctx.db.query(
        `SELECT min(s.state_since) AS since FROM submissions s JOIN units u ON u.id = s.unit
         WHERE u.project = $1 AND s.state = 'queued'`,
        [project],
    );
    const since: Date | null = oldest.rows[0].since;
    const oldestQueuedS = since === null ? null : Math.max(0, Math.floor((ctx.clock().getTime() - since.getTime()) / 1000));
    const alerts = (
        await ctx.db.query("SELECT kind, data, created_at FROM alerts WHERE project = $1 ORDER BY id DESC LIMIT $2", [project, ALERT_LIMIT])
    ).rows.map((row) => ({ kind: row.kind as string, data: row.data as Record<string, unknown>, at: (row.created_at as Date).toISOString() }));
    return {
        units,
        stops,
        submissions,
        parts: {
            issue: await partState(ctx.db, project, "issue"),
            intake: await partState(ctx.db, project, "intake"),
            lander: await partState(ctx.db, project, "lander"),
        },
        oldestQueuedS,
        alerts,
    };
}
