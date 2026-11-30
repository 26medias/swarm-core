import type pg from "pg";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import { DomainError } from "./errors";
import { applyRevertEffects } from "./changes";
import { record } from "./ledger";
import { LANDER_LOCK, stopLander } from "./lander";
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

export type Part = "issue" | "intake" | "lander";

/** The roles that may resume each part. Stage 1 has no `planner` account yet, so only an owner resumes. */
const RESUME_ROLES: Record<Part, readonly string[]> = {
    issue: ["planner", "owner"],
    intake: ["planner", "owner"],
    lander: ["owner"],
};

/** The state of a switch. A part with no row is not stopped. */
export async function partState(
    db: pg.Pool | pg.PoolClient,
    project: string,
    part: Part,
): Promise<{ stopped: boolean; cause: string | null }> {
    const found =
        part === "lander"
            ? await db.query("SELECT stopped, cause FROM lander_state WHERE project = $1", [project])
            : await db.query("SELECT stopped, cause FROM hub_switches WHERE project = $1 AND part = $2", [project, part]);
    if (!found.rowCount) return { stopped: false, cause: null };
    return { stopped: found.rows[0].stopped, cause: found.rows[0].cause };
}

/**
 * Stops one part of the hub. The caller holds the project lock. `issue` and `intake` write `hub_switches` and
 * record `project.stopped`; a part that is already stopped records nothing. `lander` goes through `stopLander`
 * (the event `project.lander_stopped` and `lander_state`). `intake` and `lander` also alert the owner, one
 * time for each stop (not again while the part stays stopped).
 */
export async function stopPart(
    ctx: Ctx,
    tx: pg.PoolClient,
    actor: string,
    part: Part,
    cause: string,
    data: Record<string, unknown> = {},
): Promise<void> {
    const project = ctx.config.projectId;
    if (part === "lander") {
        // The row of `lander_state` starts with the head of `main`, as `loadState` does.
        await tx.query("INSERT INTO lander_state (project, known_head) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
            project,
            await ctx.repo.headOfMain(),
        ]);
        const was = await tx.query("SELECT stopped FROM lander_state WHERE project = $1 FOR UPDATE", [project]);
        await stopLander(ctx, tx, cause as Parameters<typeof stopLander>[2], String(data.commit ?? ""), actor);
        if (was.rows[0].stopped !== true) await alert(ctx, tx, "lander_stopped", { cause, ...data });
        return;
    }
    const was = await tx.query("SELECT stopped FROM hub_switches WHERE project = $1 AND part = $2 FOR UPDATE", [project, part]);
    if (was.rows[0]?.stopped === true) return;
    await tx.query(
        `INSERT INTO hub_switches (project, part, stopped, cause) VALUES ($1, $2, true, $3)
         ON CONFLICT (project, part) DO UPDATE SET stopped = true, cause = $3`,
        [project, part, cause],
    );
    await record(tx, project, actor, { type: "project.stopped", subject: project, data: { part, cause } }, ctx.clock());
    if (part === "intake") await alert(ctx, tx, "intake_stopped", { cause, ...data });
}

/** An alert is not a projection: a rebuild does not touch it. */
async function alert(ctx: Ctx, tx: pg.PoolClient, kind: string, data: Record<string, unknown>): Promise<void> {
    await tx.query("INSERT INTO alerts (project, kind, data, created_at) VALUES ($1, $2, $3, $4)", [
        ctx.config.projectId,
        kind,
        JSON.stringify(data),
        ctx.clock(),
    ]);
}

/**
 * Ends the stop of a part. It reads the role of the account: `issue` and `intake` need `planner` or `owner`,
 * `lander` needs `owner`, else DomainError("role"). A part that is not stopped records nothing (the resume of
 * the lander moves `known_head`, so it must not run on a lander that is not stopped). The resume of the lander
 * accepts each commit that is on `main` now: `known_head` becomes the head of `main`. First it reads the commits
 * from `lander_state.stopped_from` (not from `known_head`: `reconcile` moved it when the lander stopped) and applies
 * the effects of a revert, with no change, for each `Swarm-Reverts` trailer that names a unit that is `landed` or
 * `suspect`. A human who resumes the lander accepts the push and its revert. Then it clears `stopped_from`. It all
 * runs in one transaction, with the project lock first.
 */
export async function resumePart(ctx: Ctx, accountId: string, part: Part): Promise<void> {
    const project = ctx.config.projectId;
    await withTx(ctx.db, async (tx) => {
        await lockProject(tx, project);
        const account = await tx.query("SELECT role FROM accounts WHERE id = $1", [accountId]);
        if (!account.rowCount || !RESUME_ROLES[part].includes(account.rows[0].role)) {
            throw new DomainError("role", `the role of the account cannot resume ${part}`);
        }
        if (!(await partState(tx, project, part)).stopped) return;
        if (part === "lander") {
            // The lock order holds: the project lock first. The lander lock is only tried, never waited for.
            const free = await tx.query(`SELECT pg_try_advisory_xact_lock(${LANDER_LOCK}) AS ok`, [project]);
            if (!free.rows[0].ok) throw new DomainError("busy", "a lander pass runs now; call owner_resume again");
            const from: string | null = (await tx.query("SELECT stopped_from FROM lander_state WHERE project = $1", [project])).rows[0].stopped_from;
            let known = await ctx.repo.headOfMain();
            // After a rewrite of `main`, `from` is a commit that is not on `main`, and a new clone may not have it.
            // It has no range to read: the owner accepts the new `main` as it is.
            if (from !== null && (await ctx.repo.isOnMain(from))) {
                const commits = await ctx.repo.trailersSince(from);
                for (const { commit, trailers } of commits) {
                    const reverted = trailers["Swarm-Reverts"];
                    if (reverted !== undefined) await applyRevertEffects(ctx, tx, accountId, reverted, null, commit);
                }
                // The head can move while this runs: a commit that was not read must stay after `known_head`.
                if (commits.length > 0) known = commits[commits.length - 1].commit;
            }
            await tx.query(
                "UPDATE lander_state SET stopped = false, cause = NULL, known_head = $2, stopped_from = NULL WHERE project = $1",
                [project, known],
            );
        } else {
            await tx.query("UPDATE hub_switches SET stopped = false, cause = NULL WHERE project = $1 AND part = $2", [project, part]);
        }
        await record(tx, project, accountId, { type: "project.resumed", subject: project, data: { part } }, ctx.clock());
    });
}
