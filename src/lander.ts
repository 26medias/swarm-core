import type pg from "pg";
import type { VerdictRecord } from "./check/verdict";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import type { LedgerEvent } from "./events";
import { record } from "./ledger";
import { lockProject, stopPart } from "./stops";
import { loadManifestAt } from "./units";
import { recordVerdict } from "./verdicts";

const SYSTEM_ACTOR = "system";

export type StopCause = "foreign_commit" | "base_fails";

export type LandResult =
    | { kind: "idle" }
    | { kind: "landed"; submission: string; commit: string }
    | { kind: "rejected"; submission: string }
    | { kind: "requeued"; submission: string }
    | { kind: "stopped"; cause: StopCause };

interface LanderRow {
    stopped: boolean;
    cause?: string;
    knownHead: string;
}

/** Reads `lander_state`. On the first call for the project, it makes the row with the head of `main`. */
async function loadState(ctx: Ctx): Promise<LanderRow> {
    const read = async (): Promise<LanderRow | null> => {
        const found = await ctx.db.query("SELECT known_head, stopped, cause FROM lander_state WHERE project = $1", [
            ctx.config.projectId,
        ]);
        if (!found.rowCount) return null;
        const row = found.rows[0];
        return { stopped: row.stopped, ...(row.cause === null ? {} : { cause: row.cause }), knownHead: row.known_head };
    };
    const existing = await read();
    if (existing) return existing;
    await ctx.db.query("INSERT INTO lander_state (project, known_head) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
        ctx.config.projectId,
        await ctx.repo.headOfMain(),
    ]);
    return (await read())!;
}

export async function landerState(ctx: Ctx): Promise<{ stopped: boolean; cause?: string; knownHead: string }> {
    return loadState(ctx);
}

function rec(ctx: Ctx, tx: pg.PoolClient, event: LedgerEvent): Promise<number> {
    return record(tx, ctx.config.projectId, SYSTEM_ACTOR, event, ctx.clock());
}

/**
 * Writes `landed` for a submission and its unit, and tells the author. Call it inside a transaction. It locks
 * the row of the submission, and records nothing when the submission is already `landed`. Returns true when
 * it recorded.
 */
async function recordLanded(
    ctx: Ctx,
    tx: pg.PoolClient,
    row: { id: string; unit: string; account: string },
    commit: string,
): Promise<boolean> {
    const locked = await tx.query("SELECT state FROM submissions WHERE id = $1 FOR UPDATE", [row.id]);
    if (!locked.rowCount || locked.rows[0].state === "landed") return false;
    await rec(ctx, tx, { type: "submission.landed", subject: row.id, data: { commit } });
    await rec(ctx, tx, { type: "unit.landed", subject: row.unit, data: { submission: row.id, commit } });
    // The inbox is not a projection: a rebuild does not touch it.
    await tx.query("INSERT INTO inbox (account, kind, data) VALUES ($1, 'landed', $2)", [
        row.account,
        JSON.stringify({ unit: row.unit, submission: row.id, commit }),
    ]);
    return true;
}

/**
 * Records `project.lander_stopped` and sets `lander_state`. Other code calls `stopPart`, which also alerts the
 * owner. The caller holds the project lock.
 */
export async function stopLander(
    ctx: Ctx,
    tx: pg.PoolClient,
    cause: StopCause,
    commit: string,
    actor: string = SYSTEM_ACTOR,
): Promise<void> {
    await record(tx, ctx.config.projectId, actor, { type: "project.lander_stopped", subject: ctx.config.projectId, data: { cause, commit } }, ctx.clock());
    await tx.query("UPDATE lander_state SET stopped = true, cause = COALESCE(cause, $2) WHERE project = $1", [
        ctx.config.projectId,
        cause,
    ]);
}

/**
 * Reads the commits on `main` after `known_head`. A commit is a landing of ours that the hub did not finish to
 * write only when its `Swarm-Submission` trailer names a submission in `landing` or `accepted`, and its
 * `Swarm-Patch` trailer is the patch of that submission: it marks the submission as landed. Each other commit
 * is foreign (also a second commit for a `landed` submission): the lander stops. Then `known_head` moves to
 * the last commit that it read.
 */
export async function reconcile(ctx: Ctx): Promise<{ landed: string[]; foreign: string[] }> {
    const state = await loadState(ctx);
    const commits = await ctx.repo.trailersSince(state.knownHead);
    const landed: string[] = [];
    const foreign: string[] = [];
    if (commits.length === 0) return { landed, foreign };
    await withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        for (const { commit, trailers } of commits) {
            const id = trailers["Swarm-Submission"];
            const found = id
                ? await tx.query(
                    "SELECT id, unit, account, state, patch_sha256 FROM submissions WHERE id = $1 FOR UPDATE",
                    [id],
                )
                : null;
            const row = found?.rows[0];
            const ours =
                row !== undefined &&
                (row.state === "landing" || row.state === "accepted") &&
                trailers["Swarm-Patch"] === row.patch_sha256;
            if (ours && (await recordLanded(ctx, tx, row, commit))) {
                landed.push(row.id);
            } else {
                await stopPart(ctx, tx, SYSTEM_ACTOR, "lander", "foreign_commit", { commit });
                foreign.push(commit);
            }
        }
        await tx.query("UPDATE lander_state SET known_head = $2 WHERE project = $1", [
            ctx.config.projectId,
            commits[commits.length - 1].commit,
        ]);
    });
    return { landed, foreign };
}

/** A verdict that the lander makes itself, with no check run. */
const landerVerdict = (
    reason: "interaction" | "resource",
    failure: "bundle_conflict" | "lander_input",
): VerdictRecord & { class: "REJECTED" } => ({
    class: "REJECTED",
    reason,
    failures: [{ name: failure }],
    tests: [],
    logTail: "",
    runner: "lander",
    durationMs: 0,
});

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * The key of the advisory lock of the lander. Advisory locks are for the whole database. The schema is in the
 * key, so two hubs (or two test files) in two schemas of one database do not block each other.
 */
const LANDER_LOCK = "hashtext('swarm.lander:' || current_schema() || ':' || $1)";

/**
 * Lands the oldest accepted submission (a batch of 1). See spec 12.2. One pass at a time: the pass holds a
 * session-level advisory lock on one client of the pool. A pass that cannot get the lock returns `idle`.
 */
export async function landNext(ctx: Ctx): Promise<LandResult> {
    const client = await ctx.db.connect();
    let locked = false;
    let broken = false;
    try {
        const got = await client.query(`SELECT pg_try_advisory_lock(${LANDER_LOCK}) AS ok`, [ctx.config.projectId]);
        locked = got.rows[0].ok === true;
        if (!locked) return { kind: "idle" };
        return await landPass(ctx);
    } finally {
        if (locked) {
            try {
                await client.query(`SELECT pg_advisory_unlock(${LANDER_LOCK})`, [ctx.config.projectId]);
            } catch {
                broken = true; // The session ends with the destroyed client, and the lock ends with it.
            }
        }
        client.release(broken);
    }
}

async function landPass(ctx: Ctx): Promise<LandResult> {
    await reconcile(ctx);
    const state = await loadState(ctx);
    if (state.stopped) return { kind: "stopped", cause: state.cause as StopCause };

    // A submission still in `landing` means that the hub stopped before the push (`reconcile` found no commit).
    const stale = await ctx.db.query("SELECT id FROM submissions WHERE state = 'landing' ORDER BY created_seq");
    for (const { id } of stale.rows) {
        await withTx(ctx.db, (tx) => rec(ctx, tx, { type: "submission.landing_aborted", subject: id, data: {} }));
    }

    const found = await ctx.db.query(
        `SELECT s.id, s.unit, s.account, s.patch_sha256, u.title, u.bundle_sha256, u.check_id, a.handle
         FROM submissions s
         JOIN units u ON u.id = s.unit
         JOIN accounts a ON a.id = s.account
         WHERE s.state = 'accepted'
         ORDER BY s.created_seq
         LIMIT 1`,
    );
    if (!found.rowCount) return { kind: "idle" };
    const row = found.rows[0];
    const sub = { id: row.id as string, unit: row.unit as string, account: row.account as string };

    const reject = async (verdict: VerdictRecord & { class: "REJECTED" }): Promise<LandResult> => {
        // The project lock comes first (the lock order): a verdict opens the repair window.
        await withTx(ctx.db, async (tx) => {
            await lockProject(tx, ctx.config.projectId);
            await recordVerdict(ctx, tx, sub, verdict);
        });
        return { kind: "rejected", submission: sub.id };
    };

    // The base is the head that `reconcile` just read. If main moved since then, the push is not a
    // fast-forward, and the next pass reads the new commits before it builds again.
    const head = state.knownHead;

    // A submission with a missing input cannot land. It must not block the submissions after it.
    const patch = await ctx.store.get(row.patch_sha256);
    const bundle = row.bundle_sha256 ? await ctx.store.get(row.bundle_sha256) : null;
    const manifestAtHead = await loadManifestAt(ctx, head);
    if (patch === null || (row.bundle_sha256 && bundle === null) || !Object.hasOwn(manifestAtHead.checks, row.check_id)) {
        process.stderr.write(`lander: submission ${sub.id} has a missing patch, bundle, or check\n`);
        return reject(landerVerdict("resource", "lander_input"));
    }
    const patches = bundle === null ? [patch] : [patch, bundle];
    const message = [
        `Land ${sub.unit}: ${oneLine(row.title)}`,
        "",
        `Swarm-Unit: ${sub.unit}`,
        `Swarm-Account: ${row.handle}`,
        `Swarm-Submission: ${sub.id}`,
        `Swarm-Patch: ${row.patch_sha256}`,
        `Swarm-Bundle: ${row.bundle_sha256 ?? "none"}`,
    ].join("\n");

    await withTx(ctx.db, (tx) => rec(ctx, tx, { type: "submission.landing", subject: sub.id, data: {} }));
    const abort = () =>
        withTx(ctx.db, (tx) => rec(ctx, tx, { type: "submission.landing_aborted", subject: sub.id, data: {} }));

    const built = await ctx.repo.buildCommit(head, patches, message);
    // The patch applies and its bundle does not: the bundle conflicts with landed work.
    if (!built.ok && built.failedIndex === 1) return reject(landerVerdict("interaction", "bundle_conflict"));
    if (!built.ok) {
        await withTx(ctx.db, (tx) =>
            rec(ctx, tx, { type: "submission.requeued", subject: sub.id, data: { cause: "base_moved", baseCommit: head } }),
        );
        return { kind: "requeued", submission: sub.id };
    }
    const commit = built.commit;
    await ctx.repo.pushStaging(commit);

    const regression = async (at: string) => {
        const manifest = await loadManifestAt(ctx, at);
        const check = Object.hasOwn(manifest.checks, manifest.regressionCheck)
            ? manifest.checks[manifest.regressionCheck]
            : undefined;
        if (!check) throw new Error(`lander: check ${manifest.regressionCheck} is not in the manifest at ${at}`);
        return ctx.checker.checkCommit({ commit: at, check });
    };
    // A disk that is nearly full is not a fault of the patch or of the main branch. The pass ends, the lander
    // does not stop, and the submission goes back to `accepted` for the next pass.
    const diskLow = (run: VerdictRecord): boolean =>
        run.class === "FAULT" && run.failures.some((failure) => failure.name === "disk_low");
    const result = await regression(commit);
    if (diskLow(result)) {
        await abort();
        return { kind: "idle" };
    }
    if (result.class !== "ACCEPTED") {
        // Spec 12.2 rule 6: the head alone. If it also fails or faults, the main branch or the checker is the cause.
        const alone = await regression(head);
        if (diskLow(alone)) {
            await abort();
            return { kind: "idle" };
        }
        if (alone.class !== "ACCEPTED") {
            await withTx(ctx.db, async (tx) => {
                await lockProject(tx, ctx.config.projectId);
                await stopPart(ctx, tx, SYSTEM_ACTOR, "lander", "base_fails", { commit: head });
                await rec(ctx, tx, { type: "submission.landing_aborted", subject: sub.id, data: {} });
            });
            return { kind: "stopped", cause: "base_fails" };
        }
        // The head passes and the head with this patch fails: the patch breaks landed work. When the run with the
        // patch faults, the patch is the cause too (spec 8.3, fault rule): reason `resource`.
        const reason = result.class === "FAULT" ? "resource" : "interaction";
        await withTx(ctx.db, async (tx) => {
            await lockProject(tx, ctx.config.projectId);
            await recordVerdict(ctx, tx, sub, { ...result, class: "REJECTED", reason });
        });
        return { kind: "rejected", submission: sub.id };
    }

    const pushed = await ctx.repo.fastForwardMain(commit);
    if (!pushed.ok) {
        await abort();
        return { kind: "requeued", submission: sub.id };
    }
    await withTx(ctx.db, async (tx) => {
        await recordLanded(ctx, tx, sub, commit);
        await tx.query("UPDATE lander_state SET known_head = $2 WHERE project = $1", [ctx.config.projectId, commit]);
    });
    return { kind: "landed", submission: sub.id, commit };
}
