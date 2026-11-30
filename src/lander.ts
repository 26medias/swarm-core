import type pg from "pg";
import { applyRevertEffects } from "./changes";
import type { Failure, VerdictRecord } from "./check/verdict";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import type { LedgerEvent } from "./events";
import { GitTimeout } from "./git/localRepo";
import { record } from "./ledger";
import type { PathClass } from "./guard";
import { BATCH_MAX, MAX_INCONCLUSIVE, WAIT_FOR_HUMAN_S } from "./limits";
import { maxApplyFileBytes, type Manifest } from "./manifest";
import { MAX_FAULTS } from "./intake";
import { lockProject, stopPart, stopUnitTx } from "./stops";
import { loadManifestAt } from "./units";
import { recordVerdict } from "./verdicts";

const SYSTEM_ACTOR = "system";

export type StopCause = "foreign_commit" | "base_fails";

export type LandResult =
    | { kind: "idle" }
    | { kind: "landed"; submission: string; submissions: string[]; commit: string } // submission = submissions[0], kept for plan 1 callers
    | { kind: "rejected"; submission: string }
    | { kind: "requeued"; submission: string }
    | { kind: "inconclusive"; submission: string }
    | { kind: "unstable"; submission: string }
    // An owner change (or a revert): `requeued` means that `main` moved before the push, and the change waits.
    | { kind: "change"; change: string; result: "landed" | "rejected" | "requeued"; commit?: string }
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
 * Writes `change.landed` for a change. Call it inside a transaction. It locks the row of the change, and records
 * nothing when the change is already `landed`. Returns true when it recorded.
 */
async function recordChangeLanded(ctx: Ctx, tx: pg.PoolClient, id: string, commit: string): Promise<boolean> {
    const locked = await tx.query("SELECT state, kind, reverts_unit FROM changes WHERE id = $1 FOR UPDATE", [id]);
    if (!locked.rowCount || locked.rows[0].state === "landed") return false;
    await rec(ctx, tx, { type: "change.landed", subject: id, data: { commit } });
    // The effects of a revert are in the transaction of `change.landed` (the caller holds the project lock).
    if (locked.rows[0].kind === "revert" && locked.rows[0].reverts_unit !== null) {
        await applyRevertEffects(ctx, tx, SYSTEM_ACTOR, locked.rows[0].reverts_unit, id, commit);
    }
    return true;
}

/**
 * Reads the commits on `main` after `known_head`. A commit is a landing of ours that the hub did not finish to
 * write only when its `Swarm-Submission` trailer names a submission in `landing` or `accepted`, and its
 * `Swarm-Patch` trailer is the patch of that submission: it marks the submission as landed. The same holds for
 * a `Swarm-Change` trailer and a change. Each other commit is foreign (also a second commit for a `landed`
 * submission or change, and a commit with a `Swarm-Reverts` trailer and no change): the lander stops. Then
 * `known_head` moves to the last commit that it read, also when the lander stopped. So a stop on a foreign commit
 * writes the old `known_head` to `lander_state.stopped_from` first (it keeps an older value while the lander stays
 * stopped): the resume reads its range from there.
 */
export async function reconcile(ctx: Ctx): Promise<{ landed: string[]; foreign: string[] }> {
    const state = await loadState(ctx);
    // A `main` that moved back (a force push to an older commit) or that was rewritten has no commit after `known_head`:
    // the range is empty, and `trailersSince` would see nothing. The lander stops. `known_head` moves to the head of
    // `main`, and `stopped_from` keeps the old value, as for a foreign commit.
    if (!(await ctx.repo.isOnMain(state.knownHead))) {
        const head = await ctx.repo.headOfMain();
        await withTx(ctx.db, async (tx) => {
            await lockProject(tx, ctx.config.projectId);
            await stopPart(ctx, tx, SYSTEM_ACTOR, "lander", "foreign_commit", { commit: head, rewritten: true });
            await moveKnownHead(ctx, tx, head, true, state.stopped);
        });
        return { landed: [], foreign: [head] };
    }
    const commits = await ctx.repo.trailersSince(state.knownHead);
    const landed: string[] = [];
    const foreign: string[] = [];
    if (commits.length === 0) return { landed, foreign };
    await withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        for (const { commit, trailers } of commits) {
            const changeId = trailers["Swarm-Change"];
            if (changeId !== undefined) {
                const change = await tx.query("SELECT id, state, patch_sha256 FROM changes WHERE id = $1 FOR UPDATE", [changeId]);
                const mine = change.rows[0];
                const ours =
                    mine !== undefined &&
                    (mine.state === "landing" || mine.state === "accepted") &&
                    trailers["Swarm-Patch"] === mine.patch_sha256;
                if (ours && (await recordChangeLanded(ctx, tx, mine.id, commit))) continue;
                await stopPart(ctx, tx, SYSTEM_ACTOR, "lander", "foreign_commit", { commit });
                foreign.push(commit);
                continue;
            }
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
        await moveKnownHead(ctx, tx, commits[commits.length - 1].commit, foreign.length > 0, state.stopped);
    });
    return { landed, foreign };
}

/**
 * Moves `known_head` to `head`. In one statement, the right side reads the row from before the update: `stopped_from`
 * gets the old `known_head`. A lander that was not stopped when the pass began takes a new value (a stale one is from
 * an older stop).
 */
async function moveKnownHead(ctx: Ctx, tx: pg.PoolClient, head: string, foundForeign: boolean, wasStopped: boolean): Promise<void> {
    await tx.query(
        `UPDATE lander_state
         SET stopped_from = CASE WHEN NOT $3::boolean THEN stopped_from
                                 WHEN $4::boolean THEN COALESCE(stopped_from, known_head)
                                 ELSE known_head END,
             known_head = $2
         WHERE project = $1`,
        [ctx.config.projectId, head, foundForeign, wasStopped],
    );
}

/** A verdict that the lander makes itself, with no check run. */
const landerVerdict = (
    reason: "interaction" | "resource",
    failure: "bundle_conflict" | "lander_input" | "too_large",
): VerdictRecord & { class: "REJECTED" } => ({
    class: "REJECTED",
    reason,
    failures: [{ name: failure }],
    tests: [],
    logTail: "",
    runner: "lander",
    durationMs: 0,
});

/**
 * The landing rule (spec 11.6 rule 3, 12.1). A private project lands a patch of the class `contained`, `native`, or
 * `protected`. A public project lands nothing without a review in stage 1: the desk treats a path as contained only
 * after its escape check passed, and stage 1 has no escape check, so a contained path counts as native. A native
 * path needs two reviews, and stage 1 has no review. A missing class, `judge`, and `forbidden` never land (the guard
 * refuses them for a swarm patch, so they do not come).
 */
export function landingRule(m: Manifest, pathClass: PathClass | null): "land" | "needs_review" {
    if (m.public) return "needs_review";
    return pathClass === "contained" || pathClass === "native" || pathClass === "protected" ? "land" : "needs_review";
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * The key of the advisory lock of the lander. Advisory locks are for the whole database. The schema is in the
 * key, so two hubs (or two test files) in two schemas of one database do not block each other.
 */
export const LANDER_LOCK = "hashtext('swarm.lander:' || current_schema() || ':' || $1)";

/**
 * Lands the oldest accepted submissions, up to `BATCH_MAX`, in one batch: one commit for each submission, one gate
 * run for the batch. See spec 12.2. One pass at a time: the pass holds a session-level advisory lock on one client
 * of the pool. A pass that cannot get the lock returns `idle`.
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

interface Member {
    sub: { id: string; unit: string; account: string };
    /** The count of `INCONCLUSIVE` results that the submission had when the pass began. */
    inconclusiveCount: number;
    /** The files of the patch store. Git reads them: the lander never holds a patch in memory. */
    patches: { path: string }[];
    message: string;
    expectedTests: string[];
}

/**
 * Locks the row of a submission after the project lock (the caller took it) and tells whether it is still in
 * `state`. A stop during the gate sets the submission to `cancelled`: a later write of the lander must not turn
 * it into `rejected` or `queued`.
 */
async function stillIn(tx: pg.PoolClient, id: string, state: SubState | SubState[]): Promise<boolean> {
    const row = await tx.query("SELECT state FROM submissions WHERE id = $1 FOR UPDATE", [id]);
    return [state].flat().includes(row.rows[0]?.state);
}

type SubState = "accepted" | "waiting" | "landing";

/**
 * Records `submission.waiting` and the alert `needs_review` for a submission that the rule does not let land.
 * `from` is its state now. The caller holds the project lock. The alert is not a projection. It records nothing when
 * the submission is not in `from` any more (a stop cancelled it).
 */
async function recordWaiting(
    ctx: Ctx,
    tx: pg.PoolClient,
    sub: { id: string; unit: string },
    from: "accepted" | "landing",
): Promise<void> {
    if (!(await stillIn(tx, sub.id, from))) return;
    const now = ctx.clock();
    const until = new Date(now.getTime() + WAIT_FOR_HUMAN_S * 1000).toISOString();
    await record(tx, ctx.config.projectId, SYSTEM_ACTOR, { type: "submission.waiting", subject: sub.id, data: { cause: "needs_review", until } }, now);
    await tx.query("INSERT INTO alerts (project, kind, data, created_at) VALUES ($1, 'needs_review', $2, $3)", [
        ctx.config.projectId,
        JSON.stringify({ submission: sub.id, unit: sub.unit }),
        now,
    ]);
}

/** The class of the newest ACCEPTED verdict of a submission: the class of the submission. */
const PATH_CLASS_OF = `(SELECT v.path_class FROM verdicts v WHERE v.submission = s.id AND v.class = 'ACCEPTED'
                        ORDER BY v.created_seq DESC LIMIT 1)`;

async function landPass(ctx: Ctx): Promise<LandResult> {
    await reconcile(ctx);
    const state = await loadState(ctx);
    if (state.stopped) return { kind: "stopped", cause: state.cause as StopCause };

    // A submission or a change still in `landing` means that the hub stopped before the push (`reconcile` found no
    // commit). The project lock comes first (the lock order). The projections change only a row in `landing`.
    const staleCount = await ctx.db.query(
        "SELECT (SELECT count(*) FROM submissions WHERE state = 'landing') + (SELECT count(*) FROM changes WHERE state = 'landing') AS n",
    );
    if (Number(staleCount.rows[0].n) > 0) {
        await withTx(ctx.db, async (tx) => {
            await lockProject(tx, ctx.config.projectId);
            const stale = await tx.query("SELECT id FROM submissions WHERE state = 'landing' ORDER BY created_seq");
            for (const { id } of stale.rows) await rec(ctx, tx, { type: "submission.landing_aborted", subject: id, data: {} });
            const staleChanges = await tx.query("SELECT id FROM changes WHERE state = 'landing' ORDER BY created_seq");
            for (const { id } of staleChanges.rows) await rec(ctx, tx, { type: "change.landing_aborted", subject: id, data: {} });
        });
    }

    // Spec 12.2 rule 1: a revert, else an owner change, goes before any swarm batch. A change is a batch of its own.
    const queued = await ctx.db.query(
        `SELECT id, kind, account, patch_sha256, title, reverts_unit FROM changes
         WHERE state = 'accepted' AND kind IN ('revert', 'owner')
         ORDER BY (kind = 'revert') DESC, created_seq
         LIMIT 1`,
    );
    if (queued.rowCount) return landChange(ctx, state.knownHead, queued.rows[0]);

    const found = await ctx.db.query(
        `SELECT s.id, s.unit, s.account, s.state, s.patch_sha256, s.inconclusive_count, u.title, u.bundle_sha256, u.check_id,
                u.expected_tests, a.handle, ${PATH_CLASS_OF} AS path_class
         FROM submissions s
         JOIN units u ON u.id = s.unit
         JOIN accounts a ON a.id = s.account
         WHERE s.state IN ('accepted', 'waiting') AND u.stop = 'none'
         ORDER BY s.created_seq`,
    );
    if (!found.rowCount) return { kind: "idle" };

    // The base is the head that `reconcile` just read. If main moved since then, the push is not a
    // fast-forward, and the next pass reads the new commits before it builds again.
    const head = state.knownHead;
    const manifestAtHead = await loadManifestAt(ctx, head);

    // The landing rule applies now, not when the patch entered the queue (spec 12.1). A submission that needs a review
    // leaves the batch: an `accepted` one starts to wait for a human. A `waiting` one that may land enters the batch.
    // The first BATCH_MAX that may land form the batch.
    // A batch also has a cap in bytes (`SWARM_BATCH_MAX_BYTES`): it takes the next submission while the patch bytes of
    // the batch stay under the cap. It always takes one. The order of the queue holds: after the first submission that
    // does not fit, no later one joins the batch.
    const rows: Record<string, any>[] = [];
    const toWait: Record<string, any>[] = [];
    let batchBytes = 0;
    let full = false;
    for (const row of found.rows) {
        if (landingRule(manifestAtHead, row.path_class) === "land") {
            if (rows.length < BATCH_MAX && !full) {
                const bytes = (await ctx.store.sizeOf(row.patch_sha256)) ?? 0;
                if (rows.length > 0 && batchBytes + bytes > ctx.config.maxBatchBytes) full = true;
                else {
                    rows.push(row);
                    batchBytes += bytes;
                }
            }
        } else if (row.state === "accepted") {
            toWait.push(row);
        }
    }
    if (toWait.length > 0) {
        await withTx(ctx.db, async (tx) => {
            await lockProject(tx, ctx.config.projectId);
            for (const row of toWait) await recordWaiting(ctx, tx, { id: row.id, unit: row.unit }, "accepted");
        });
    }
    if (rows.length === 0) return { kind: "idle" };

    // A submission with a missing input cannot land. It must not block the submissions after it. It is a fault
    // of the hub, not of the author, so the verdict does not count against the account.
    const members: Member[] = [];
    const broken: { id: string; unit: string; account: string }[] = [];
    for (const row of rows) {
        const sub = { id: row.id as string, unit: row.unit as string, account: row.account as string };
        const patch = await ctx.store.pathOf(row.patch_sha256);
        const bundle = row.bundle_sha256 ? await ctx.store.pathOf(row.bundle_sha256) : null;
        if (patch === null || (row.bundle_sha256 && bundle === null) || !Object.hasOwn(manifestAtHead.checks, row.check_id)) {
            process.stderr.write(`lander: submission ${sub.id} has a missing patch, bundle, or check\n`);
            broken.push(sub);
            continue;
        }
        members.push({
            sub,
            inconclusiveCount: row.inconclusive_count,
            patches: bundle === null ? [{ path: patch }] : [{ path: patch }, { path: bundle }],
            expectedTests: row.expected_tests,
            message: [
                `Land ${sub.unit}: ${oneLine(row.title)}`,
                "",
                `Swarm-Unit: ${sub.unit}`,
                `Swarm-Account: ${row.handle}`,
                `Swarm-Submission: ${sub.id}`,
                `Swarm-Patch: ${row.patch_sha256}`,
                `Swarm-Bundle: ${row.bundle_sha256 ?? "none"}`,
            ].join("\n"),
        });
    }
    if (broken.length > 0) {
        for (const sub of broken) {
            await verdictOf(ctx, sub, ["accepted", "waiting"], landerVerdict("resource", "lander_input"), { countsAgainstAccount: false });
        }
        return { kind: "rejected", submission: broken[0].id };
    }

    // Record `landing` for each submission that is still `accepted` (a stop can have cancelled one since the read).
    const batch: Member[] = [];
    await withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        for (const member of members) {
            if (!(await stillIn(tx, member.sub.id, ["accepted", "waiting"]))) continue;
            await rec(ctx, tx, { type: "submission.landing", subject: member.sub.id, data: {} });
            batch.push(member);
        }
    });
    if (batch.length === 0) return { kind: "idle" };

    const applyOptions = { maxFileBytes: maxApplyFileBytes(manifestAtHead) };
    const abort = (ids: string[]) =>
        withTx(ctx.db, async (tx) => {
            await lockProject(tx, ctx.config.projectId);
            for (const id of ids) {
                if (await stillIn(tx, id, "landing")) await rec(ctx, tx, { type: "submission.landing_aborted", subject: id, data: {} });
            }
        });
    const abortAll = () => abort(batch.map((member) => member.sub.id));

    // The chain: the patch and then the bundle of each submission, one commit for each. A submission whose patch
    // does not apply leaves the batch, and the chain is built again.
    let commits: string[] = [];
    let last: LandResult | null = null;
    // Returns false when no submission is left in the batch.
    const buildBatchChain = async (): Promise<boolean> => {
        for (;;) {
            if (batch.length === 0) return false;
            const built = await ctx.repo.buildChain(head, batch.map((member) => ({ patches: member.patches, message: member.message })), applyOptions);
            if (built.ok) {
                commits = built.commits;
                return true;
            }
            if (built.fault) {
                // A full disk or no memory is not the fault of a patch: nobody gets a verdict, and the batch goes back.
                process.stderr.write("lander: the hub could not apply a patch (a fault of the hub). The batch goes back to the queue\n");
                const first = batch[0].sub.id;
                await abortAll();
                last = { kind: "requeued", submission: first };
                return false;
            }
            const [bad] = batch.splice(built.failedItem, 1);
            if (built.tooLarge) {
                // The apply stopped at a limit of the process: the patch is larger than the manifest allows.
                await verdictOf(ctx, bad.sub, "landing", landerVerdict("resource", "too_large"));
                last = { kind: "rejected", submission: bad.sub.id };
            } else if (built.failedPatch === 1) {
                // The patch applies and its bundle does not: the bundle conflicts with landed work.
                await verdictOf(ctx, bad.sub, "landing", landerVerdict("interaction", "bundle_conflict"));
                last = { kind: "rejected", submission: bad.sub.id };
            } else {
                await withTx(ctx.db, async (tx) => {
                    await lockProject(tx, ctx.config.projectId);
                    if (!(await stillIn(tx, bad.sub.id, "landing"))) return;
                    await rec(ctx, tx, { type: "submission.requeued", subject: bad.sub.id, data: { cause: "base_moved", baseCommit: head } });
                });
                last = { kind: "requeued", submission: bad.sub.id };
            }
        }
    };

    const judged = (at: string, expectedTests?: string[]) => judgedRun(ctx, head, at, expectedTests);
    const expected = (members: Member[]): string[] => members.flatMap((member) => member.expectedTests);
    const stopAndAbort = async (): Promise<LandResult> => {
        await withTx(ctx.db, async (tx) => {
            await lockProject(tx, ctx.config.projectId);
            await stopPart(ctx, tx, SYSTEM_ACTOR, "lander", "base_fails", { commit: head });
        });
        await abortAll();
        return { kind: "stopped", cause: "base_fails" };
    };
    const abortWithout = (suspect: Member) => abort(batch.filter((member) => member !== suspect).map((member) => member.sub.id));

    // The gate: the last commit of the chain, with the expected tests of the whole batch. Returns null when it
    // passes. Else it finds the first submission whose prefix fails (spec 12.2 rules 6 to 8).
    const gate = async (): Promise<LandResult | null> => {
        const n = batch.length;
        const first = await judged(commits[n - 1], expected(batch));
        if (first.class === "ACCEPTED") return null;
        // Rule 6: the head alone. If it also fails or faults, the main branch or the checker is the cause.
        const tip = await judged(head);
        if (tip.class !== "ACCEPTED") return stopAndAbort();
        // The tip passed in this pass, so a gate with 2 faults counts as a failure. Rule 7: the first i where
        // patches 1..i fail and 1..i-1 pass. Prefix 0 passes and prefix n fails.
        let lo = 0;
        let hi = n;
        let failing = first;
        while (hi - lo > 1) {
            const mid = Math.floor((lo + hi) / 2);
            const run = await judged(commits[mid - 1], expected(batch.slice(0, mid)));
            if (run.class === "ACCEPTED") lo = mid;
            else {
                hi = mid;
                failing = run;
            }
        }
        const suspect = batch[hi - 1];
        const prefix = batch.slice(0, hi);
        const repeat = await judged(commits[hi - 1], expected(prefix));
        if (repeat.class === "ACCEPTED") {
            // The two results disagree: the check is INCONCLUSIVE. The flake counts against the test, not the patch.
            const tests = [...new Set(failing.tests.filter((test) => test.outcome === "failed").map((test) => test.id))];
            await withTx(ctx.db, async (tx) => {
                await lockProject(tx, ctx.config.projectId);
                await rec(ctx, tx, {
                    type: "check.flaked",
                    subject: commits[hi - 1],
                    data: { tests, submissions: prefix.map((member) => member.sub.id), suspect: suspect.sub.id },
                });
            });
            const extra = await judged(commits[hi - 1], expected(prefix));
            if (extra.class === "ACCEPTED" && suspect.inconclusiveCount + 1 < MAX_INCONCLUSIVE) {
                await abortAll();
                return { kind: "inconclusive", submission: suspect.sub.id };
            }
            // The check stayed INCONCLUSIVE: the submission is unstable and its unit is blocked.
            const { reason: _reason, ...evidence } = extra.class === "ACCEPTED" ? failing : extra;
            await withTx(ctx.db, async (tx) => {
                await lockProject(tx, ctx.config.projectId);
                if (!(await stillIn(tx, suspect.sub.id, "landing"))) return;
                await recordVerdict(ctx, tx, suspect.sub, { ...evidence, class: "INCONCLUSIVE" }, { countsAgainstAccount: false });
                await stopUnitTx(ctx, tx, SYSTEM_ACTOR, suspect.sub.unit, { kind: "blocked", reason: "check_unstable" });
            });
            await abortWithout(suspect);
            return { kind: "unstable", submission: suspect.sub.id };
        }
        // Rule 8: the suspect alone on the head. It counts against the account only if it fails there too.
        const aloneChain = await ctx.repo.buildChain(head, [{ patches: suspect.patches, message: suspect.message }], applyOptions);
        const alone = aloneChain.ok ? await judged(aloneChain.commits[0], expected([suspect])) : null;
        // A run with the patch that faults 2 times, after a passing tip, blames the patch (reason `resource`).
        const reason = repeat.class === "FAULT" ? "resource" : "interaction";
        await verdictOf(ctx, suspect.sub, "landing", { ...repeat, class: "REJECTED", reason }, {
            countsAgainstAccount: alone !== null && alone.class !== "ACCEPTED",
        });
        await abortWithout(suspect);
        return { kind: "rejected", submission: suspect.sub.id };
    };

    // The last read, the push, and the record of `landed` (spec 12.2 rule 5): ONE transaction, with the project lock
    // first. It reads the stop of each unit and applies the landing rule again. A submission that no longer qualifies
    // leaves the batch. A cancelled one (a stop) is already out. A submission that now needs a review starts to wait
    // for a human. When the batch changed, nothing is pushed: the chain and the gate run must start again. When it
    // did not change, the push and `recordLanded` are in this transaction, so a stop of a unit waits for the lock,
    // sees `landed`, and gets DomainError("state"). A push is not a check. The lock order holds.
    const lastReadAndPush = (): Promise<"changed" | "pushed" | "not_pushed"> =>
        withTx(ctx.db, async (tx) => {
            await lockProject(tx, ctx.config.projectId);
            let changed = false;
            for (const member of [...batch]) {
                const row = (await tx.query(
                    `SELECT s.state, u.stop, ${PATH_CLASS_OF} AS path_class
                     FROM submissions s JOIN units u ON u.id = s.unit
                     WHERE s.id = $1 FOR UPDATE OF s`,
                    [member.sub.id],
                )).rows[0];
                if (row?.state === "landing" && row.stop === "none") {
                    if (landingRule(manifestAtHead, row.path_class) === "land") continue;
                    await recordWaiting(ctx, tx, member.sub, "landing");
                } else if (row?.state === "landing") {
                    await rec(ctx, tx, { type: "submission.landing_aborted", subject: member.sub.id, data: {} });
                }
                batch.splice(batch.indexOf(member), 1);
                changed = true;
            }
            if (changed) return "changed";
            const tip = commits[commits.length - 1];
            const pushed = await ctx.repo.fastForwardMain(tip);
            if (!pushed.ok) return "not_pushed";
            for (const [index, member] of batch.entries()) await recordLanded(ctx, tx, member.sub, commits[index]);
            await tx.query("UPDATE lander_state SET known_head = $2 WHERE project = $1", [ctx.config.projectId, tip]);
            return "pushed";
        });

    for (;;) {
        if (!(await buildBatchChain())) return last ?? { kind: "idle" };
        let outcome: LandResult | null;
        try {
            outcome = await gate();
        } catch (error) {
            if (!(error instanceof DiskLow)) throw error;
            // A disk that is nearly full is not a fault of a patch or of the main branch. The pass ends, the lander
            // does not stop, and the submissions go back to `accepted` for the next pass.
            await abortAll();
            return { kind: "idle" };
        }
        if (outcome) return outcome;
        let end: "changed" | "pushed" | "not_pushed";
        try {
            end = await lastReadAndPush();
        } catch (error) {
            if (!(error instanceof GitTimeout)) throw error;
            // The transaction rolled back, so nothing of the push is recorded. The push can still have reached the
            // server. The next pass runs `reconcile` first: a commit on `main` with the trailers of an `accepted`
            // submission is recorded as `landed`. When the push did not reach the server, the next pass builds the
            // batch again. The backend reset its fetch cache.
            process.stderr.write("lander: the push to main timed out; the next pass reconciles\n");
            await abortAll();
            return { kind: "requeued", submission: batch[0].sub.id };
        }
        if (end === "changed") continue;
        if (end === "not_pushed") {
            await abortAll();
            return { kind: "requeued", submission: batch[0].sub.id };
        }
        const submissions = batch.map((member) => member.sub.id);
        return { kind: "landed", submission: submissions[0], submissions, commit: commits[commits.length - 1] };
    }
}

/**
 * Records a `REJECTED` verdict of the lander. The project lock comes first (the lock order): a verdict opens the
 * repair window. It records nothing when the submission is not in `from` any more (`stillLanding`).
 */
async function verdictOf(
    ctx: Ctx,
    sub: { id: string; unit: string; account: string },
    from: SubState | SubState[],
    verdict: VerdictRecord & { class: "REJECTED" },
    opts?: { countsAgainstAccount?: boolean },
): Promise<void> {
    await withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        if (!(await stillIn(tx, sub.id, from))) return;
        await recordVerdict(ctx, tx, sub, verdict, opts);
    });
}

/** One run of the regression check on a commit. An exception of the run counts as a `FAULT`. */
async function regressionRun(ctx: Ctx, at: string, expectedTests?: string[]): Promise<VerdictRecord> {
    const manifest = await loadManifestAt(ctx, at);
    const check = Object.hasOwn(manifest.checks, manifest.regressionCheck)
        ? manifest.checks[manifest.regressionCheck]
        : undefined;
    if (!check) throw new Error(`lander: check ${manifest.regressionCheck} is not in the manifest at ${at}`);
    try {
        return await ctx.checker.checkCommit({ commit: at, check, ...(expectedTests ? { expectedTests } : {}) });
    } catch {
        return FAULT_RESULT;
    }
}

/**
 * `judged`: one run of the check, run again after a `FAULT`, `MAX_FAULTS` runs in all. A result that is not
 * `FAULT` is the result. After 2 faults the result is `FAULT`: the caller reads it as a failure only after it
 * saw the tip pass in this pass (spec 8.3, the fault rule). A `disk_low` fault ends the pass at once (`DiskLow`).
 * A commit that is not the head goes to the staging branch first.
 */
async function judgedRun(ctx: Ctx, head: string, at: string, expectedTests?: string[]): Promise<VerdictRecord> {
    if (at !== head) await ctx.repo.pushStaging(at);
    let result = FAULT_RESULT;
    for (let run = 0; run < MAX_FAULTS; run++) {
        result = await regressionRun(ctx, at, expectedTests);
        if (result.class === "FAULT" && result.failures.some((failure) => failure.name === "disk_low")) throw new DiskLow();
        if (result.class !== "FAULT") return result;
    }
    return result;
}

/**
 * Lands one change of the queue as a batch of its own (spec 12.2 rule 1, 12.3). `head` is `known_head`. A change
 * that is queued while the project is private is rejected with the reason `public` when the head is public. The
 * commit has the message `Owner change: <title>` and the trailers `Swarm-Change`, `Swarm-Account`, `Swarm-Patch`.
 * A revert has the message `Revert <unit id>: <title of the unit>` and the trailer `Swarm-Reverts` too. The effects
 * of a revert on the units are in `recordChangeLanded`.
 * It runs the regression gate on that commit. A gate that fails is blamed on the change with no search: the head
 * runs alone first, and a head that fails stops the lander (`base_fails`).
 */
async function landChange(
    ctx: Ctx,
    head: string,
    row: { id: string; kind: string; account: string; patch_sha256: string; title: string; reverts_unit: string | null },
): Promise<LandResult> {
    const change = row.id;
    const done = (result: "landed" | "rejected" | "requeued", commit?: string): LandResult =>
        ({ kind: "change", change, result, ...(commit ? { commit } : {}) });
    const patch = await ctx.store.pathOf(row.patch_sha256);
    const handle = (await ctx.db.query("SELECT handle FROM accounts WHERE id = $1", [row.account])).rows[0]?.handle;
    if (patch === null || handle === undefined) {
        process.stderr.write(`lander: change ${change} has a missing patch or account\n`);
        await rejectChange(ctx, row, "accepted", "resource", [{ name: "lander_input" }]);
        return done("rejected");
    }
    // A change that was queued while the project was private does not land in a public project: there the owner acts
    // on the web page (the check of `ownerChange` and `ownerRevert` is at creation only). The manifest at the head
    // is read again here. This applies to owner changes and to reverts.
    const manifestAtHead = await loadManifestAt(ctx, head);
    if (manifestAtHead.public) {
        await rejectChange(ctx, row, "accepted", "public", [{ name: "public" }]);
        return done("rejected");
    }
    const landing = await withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        if (!(await changeStillIn(tx, change, "accepted"))) return false;
        await rec(ctx, tx, { type: "change.landing", subject: change, data: {} });
        return true;
    });
    if (!landing) return { kind: "idle" };
    const abort = () =>
        withTx(ctx.db, async (tx) => {
            await lockProject(tx, ctx.config.projectId);
            if (await changeStillIn(tx, change, "landing")) await rec(ctx, tx, { type: "change.landing_aborted", subject: change, data: {} });
        });

    // A revert has the title `Revert <unit id>: <title of the unit>` and the trailer `Swarm-Reverts` (spec 12.4).
    const reverting = row.kind === "revert" && row.reverts_unit !== null;
    const message = [
        reverting ? oneLine(row.title) : `Owner change: ${oneLine(row.title)}`,
        "",
        `Swarm-Change: ${change}`,
        `Swarm-Account: ${handle}`,
        `Swarm-Patch: ${row.patch_sha256}`,
        ...(reverting ? [`Swarm-Reverts: ${row.reverts_unit}`] : []),
    ].join("\n");
    const built = await ctx.repo.buildChain(head, [{ patches: [{ path: patch }], message }], { maxFileBytes: maxApplyFileBytes(manifestAtHead) });
    if (!built.ok && built.fault) {
        process.stderr.write(`lander: the hub could not apply the patch of change ${change} (a fault of the hub)\n`);
        await abort();
        return done("requeued");
    }
    if (!built.ok) {
        if (built.tooLarge) await rejectChange(ctx, row, "landing", "resource", [{ name: "too_large" }]);
        else await rejectChange(ctx, row, "landing", "does_not_apply", [{ name: "does_not_apply" }]);
        return done("rejected");
    }
    const commit = built.commits[0];

    let first: VerdictRecord;
    try {
        first = await judgedRun(ctx, head, commit);
        if (first.class !== "ACCEPTED") {
            // The head alone: if it also fails or faults, the main branch or the checker is the cause.
            const tip = await judgedRun(ctx, head, head);
            if (tip.class !== "ACCEPTED") {
                await withTx(ctx.db, async (tx) => {
                    await lockProject(tx, ctx.config.projectId);
                    await stopPart(ctx, tx, SYSTEM_ACTOR, "lander", "base_fails", { commit: head });
                });
                await abort();
                return { kind: "stopped", cause: "base_fails" };
            }
        }
    } catch (error) {
        if (!(error instanceof DiskLow)) throw error;
        await abort(); // A disk that is nearly full blames no change. The pass ends and the change waits.
        return { kind: "idle" };
    }
    if (first.class !== "ACCEPTED") {
        // The tip passed in this pass, so a gate with 2 faults counts as a failure of the change.
        await rejectChange(ctx, row, "landing", first.class === "FAULT" ? "resource" : "test_failed", first.failures);
        return done("rejected");
    }

    let pushed: Awaited<ReturnType<Ctx["repo"]["fastForwardMain"]>>;
    try {
        pushed = await ctx.repo.fastForwardMain(commit);
    } catch (error) {
        if (!(error instanceof GitTimeout)) throw error;
        // As for a batch: the push can have reached the server. `reconcile` accepts a change in `accepted`.
        process.stderr.write("lander: the push to main timed out; the next pass reconciles\n");
        await abort();
        return done("requeued");
    }
    if (!pushed.ok) {
        await abort();
        return done("requeued");
    }
    // The commit is on `main`: the change is `landed` whatever else happened (as `recordLanded` for a submission).
    await withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        await recordChangeLanded(ctx, tx, change, commit);
        await tx.query("UPDATE lander_state SET known_head = $2 WHERE project = $1", [ctx.config.projectId, commit]);
    });
    return done("landed", commit);
}

/** Locks the row of a change after the project lock and tells whether it is still in `state`. */
async function changeStillIn(tx: pg.PoolClient, id: string, state: "accepted" | "landing"): Promise<boolean> {
    const row = await tx.query("SELECT state FROM changes WHERE id = $1 FOR UPDATE", [id]);
    return row.rows[0]?.state === state;
}

/**
 * Records `change.rejected` and tells the owner in the inbox (kind `verdict`). The project lock comes first. It
 * records nothing when the change is not in `from` any more.
 */
async function rejectChange(
    ctx: Ctx,
    row: { id: string; account: string },
    from: "accepted" | "landing",
    reason: "does_not_apply" | "test_failed" | "resource" | "public",
    failures: Failure[],
): Promise<void> {
    await withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        if (!(await changeStillIn(tx, row.id, from))) return;
        await rec(ctx, tx, { type: "change.rejected", subject: row.id, data: { reason, failures } });
        // The inbox is not a projection: a rebuild does not touch it.
        await tx.query("INSERT INTO inbox (account, kind, data) VALUES ($1, 'verdict', $2)", [
            row.account,
            JSON.stringify({ change: row.id, class: "REJECTED", reason, failures }),
        ]);
    });
}

/** Thrown inside a pass when a run has the fault `disk_low`. */
class DiskLow extends Error {}

/** The result of a run that threw an exception. */
const FAULT_RESULT: VerdictRecord = { class: "FAULT", failures: [], tests: [], logTail: "", runner: "lander", durationMs: 0 };
