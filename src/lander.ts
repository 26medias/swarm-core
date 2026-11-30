import type pg from "pg";
import type { VerdictRecord } from "./check/verdict";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import type { LedgerEvent } from "./events";
import { record } from "./ledger";
import { BATCH_MAX, MAX_INCONCLUSIVE } from "./limits";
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
    patches: Buffer[];
    message: string;
    expectedTests: string[];
}

/**
 * Locks the row of a submission after the project lock (the caller took it) and tells whether it is still in
 * `state`. A stop during the gate sets the submission to `cancelled`: a later write of the lander must not turn
 * it into `rejected` or `queued`.
 */
async function stillIn(tx: pg.PoolClient, id: string, state: "accepted" | "landing"): Promise<boolean> {
    const row = await tx.query("SELECT state FROM submissions WHERE id = $1 FOR UPDATE", [id]);
    return row.rows[0]?.state === state;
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
        `SELECT s.id, s.unit, s.account, s.patch_sha256, s.inconclusive_count, u.title, u.bundle_sha256, u.check_id, u.expected_tests, a.handle
         FROM submissions s
         JOIN units u ON u.id = s.unit
         JOIN accounts a ON a.id = s.account
         WHERE s.state = 'accepted' AND u.stop = 'none'
         ORDER BY s.created_seq
         LIMIT $1`,
        [BATCH_MAX],
    );
    if (!found.rowCount) return { kind: "idle" };

    // The base is the head that `reconcile` just read. If main moved since then, the push is not a
    // fast-forward, and the next pass reads the new commits before it builds again.
    const head = state.knownHead;
    const manifestAtHead = await loadManifestAt(ctx, head);

    // A submission with a missing input cannot land. It must not block the submissions after it. It is a fault
    // of the hub, not of the author, so the verdict does not count against the account.
    const members: Member[] = [];
    const broken: { id: string; unit: string; account: string }[] = [];
    for (const row of found.rows) {
        const sub = { id: row.id as string, unit: row.unit as string, account: row.account as string };
        const patch = await ctx.store.get(row.patch_sha256);
        const bundle = row.bundle_sha256 ? await ctx.store.get(row.bundle_sha256) : null;
        if (patch === null || (row.bundle_sha256 && bundle === null) || !Object.hasOwn(manifestAtHead.checks, row.check_id)) {
            process.stderr.write(`lander: submission ${sub.id} has a missing patch, bundle, or check\n`);
            broken.push(sub);
            continue;
        }
        members.push({
            sub,
            inconclusiveCount: row.inconclusive_count,
            patches: bundle === null ? [patch] : [patch, bundle],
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
            await verdictOf(ctx, sub, "accepted", landerVerdict("resource", "lander_input"), { countsAgainstAccount: false });
        }
        return { kind: "rejected", submission: broken[0].id };
    }

    // Record `landing` for each submission that is still `accepted` (a stop can have cancelled one since the read).
    const batch: Member[] = [];
    await withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        for (const member of members) {
            if (!(await stillIn(tx, member.sub.id, "accepted"))) continue;
            await rec(ctx, tx, { type: "submission.landing", subject: member.sub.id, data: {} });
            batch.push(member);
        }
    });
    if (batch.length === 0) return { kind: "idle" };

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
    for (;;) {
        if (batch.length === 0) return last!;
        const built = await ctx.repo.buildChain(head, batch.map((member) => ({ patches: member.patches, message: member.message })));
        if (built.ok) {
            commits = built.commits;
            break;
        }
        const [bad] = batch.splice(built.failedItem, 1);
        if (built.failedPatch === 1) {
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

    const regression = async (at: string, expectedTests?: string[]) => {
        const manifest = await loadManifestAt(ctx, at);
        const check = Object.hasOwn(manifest.checks, manifest.regressionCheck)
            ? manifest.checks[manifest.regressionCheck]
            : undefined;
        if (!check) throw new Error(`lander: check ${manifest.regressionCheck} is not in the manifest at ${at}`);
        try {
            return await ctx.checker.checkCommit({ commit: at, check, ...(expectedTests ? { expectedTests } : {}) });
        } catch {
            return FAULT_RESULT; // An exception of a run counts as a FAULT.
        }
    };
    const diskLow = (run: VerdictRecord): boolean =>
        run.class === "FAULT" && run.failures.some((failure) => failure.name === "disk_low");

    // `judged`: one run of the check, run again after a `FAULT`, `MAX_FAULTS` runs in all. A result that is not
    // `FAULT` is the result. After 2 faults the result is `FAULT`: the caller reads it as a failure only after it
    // saw the tip pass in this pass (spec 8.3, the fault rule). A `disk_low` fault ends the pass at once.
    const judged = async (at: string, expectedTests?: string[]): Promise<VerdictRecord> => {
        if (at !== head) await ctx.repo.pushStaging(at);
        let result = FAULT_RESULT;
        for (let run = 0; run < MAX_FAULTS; run++) {
            result = await regression(at, expectedTests);
            if (diskLow(result)) throw new DiskLow();
            if (result.class !== "FAULT") return result;
        }
        return result;
    };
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
        const aloneChain = await ctx.repo.buildChain(head, [{ patches: suspect.patches, message: suspect.message }]);
        const alone = aloneChain.ok ? await judged(aloneChain.commits[0], expected([suspect])) : null;
        // A run with the patch that faults 2 times, after a passing tip, blames the patch (reason `resource`).
        const reason = repeat.class === "FAULT" ? "resource" : "interaction";
        await verdictOf(ctx, suspect.sub, "landing", { ...repeat, class: "REJECTED", reason }, {
            countsAgainstAccount: alone !== null && alone.class !== "ACCEPTED",
        });
        await abortWithout(suspect);
        return { kind: "rejected", submission: suspect.sub.id };
    };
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

    const tip = commits[commits.length - 1];
    const pushed = await ctx.repo.fastForwardMain(tip);
    if (!pushed.ok) {
        await abortAll();
        return { kind: "requeued", submission: batch[0].sub.id };
    }
    await withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        for (const [index, member] of batch.entries()) await recordLanded(ctx, tx, member.sub, commits[index]);
        await tx.query("UPDATE lander_state SET known_head = $2 WHERE project = $1", [ctx.config.projectId, tip]);
    });
    const submissions = batch.map((member) => member.sub.id);
    return { kind: "landed", submission: submissions[0], submissions, commit: tip };
}

/**
 * Records a `REJECTED` verdict of the lander. The project lock comes first (the lock order): a verdict opens the
 * repair window. It records nothing when the submission is not in `from` any more (`stillLanding`).
 */
async function verdictOf(
    ctx: Ctx,
    sub: { id: string; unit: string; account: string },
    from: "accepted" | "landing",
    verdict: VerdictRecord & { class: "REJECTED" },
    opts?: { countsAgainstAccount?: boolean },
): Promise<void> {
    await withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        if (!(await stillIn(tx, sub.id, from))) return;
        await recordVerdict(ctx, tx, sub, verdict, opts);
    });
}

/** Thrown inside a pass when a run has the fault `disk_low`. */
class DiskLow extends Error {}

/** The result of a run that threw an exception. */
const FAULT_RESULT: VerdictRecord = { class: "FAULT", failures: [], tests: [], logTail: "", runner: "lander", durationMs: 0 };
