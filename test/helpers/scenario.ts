import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ownerChange } from "../../src/changes";
import { join, next, type Capabilities, type LeaseView, type UnitView, type WorkTree } from "../../src/desk";
import type { VerdictRecord } from "../../src/check/verdict";
import { withTx } from "../../src/db";
import { processNextSubmission } from "../../src/intake";
import { landNext } from "../../src/lander";
import { PROJECTION_TABLES, record } from "../../src/ledger";
import { storePatchForLease, submit } from "../../src/submit";
import type { TestAccount, TestCtx } from "./ctx";
import { writeMul } from "./edits";

const capabilities: Capabilities = {
    os: "linux",
    arch: "x64",
    cpuCores: 8,
    ramGb: 16,
    diskFreeGb: 50,
    gpus: [],
    tools: ["git", "node"],
    parallel: 1,
};

/** A valid input for `join`. */
export const joinInput = { capabilities, clientName: "test-cli", modelName: "test-model" };

/** Joins and takes the next unit for the account. Throws if no unit comes. */
export async function takeUnit(
    t: TestCtx,
    account: TestAccount,
): Promise<{ session: string; unit: UnitView; lease: LeaseView; workTree: WorkTree }> {
    const joined = await join(t.ctx, account.id, joinInput);
    const reply = await next(t.ctx, account.id, joined.session, {});
    if (reply.kind !== "unit") throw new Error(`expected a unit, got ${reply.reason}`);
    return { session: joined.session, unit: reply.unit, lease: reply.lease, workTree: reply.workTree };
}

async function column(t: TestCtx, table: string, id: string, name: string): Promise<string> {
    const result = await t.ctx.db.query(`SELECT ${name} AS value FROM ${table} WHERE id = $1`, [id]);
    if (!result.rowCount) throw new Error(`no row ${id} in ${table}`);
    return result.rows[0].value;
}

export const unitStatus = (t: TestCtx, id: string): Promise<string> => column(t, "units", id, "status");
export const leaseState = (t: TestCtx, id: string): Promise<string> => column(t, "leases", id, "state");
export const submissionState = (t: TestCtx, id: string): Promise<string> => column(t, "submissions", id, "state");

/** `takeUnit` (the first ready unit), then `storePatchForLease`, then `submit`. */
export async function submitPatch(
    t: TestCtx,
    account: TestAccount,
    patch: Buffer,
): Promise<{ submission: string; session: string; lease: LeaseView }> {
    const n = await takeUnit(t, account);
    const { patchSha256 } = await storePatchForLease(t.ctx, n.lease.token, patch);
    const s = await submit(t.ctx, n.lease.token, {
        patchSha256,
        baseCommit: n.workTree.baseCommit,
        localCheck: "passed",
    });
    return { submission: s.submission, session: n.session, lease: n.lease };
}

/** A result of the checker with class `FAULT`. */
export const FAULT: VerdictRecord = {
    class: "FAULT",
    failures: [],
    tests: [],
    logTail: "",
    runner: "test",
    durationMs: 0,
};

/** Records `submission.checking` only, as the hub does before a check. A test uses it to simulate a stop in the check. */
export async function markChecking(t: TestCtx, submission: string): Promise<void> {
    await withTx(t.ctx.db, async (tx) => {
        await record(tx, t.ctx.config.projectId, "system", { type: "submission.checking", subject: submission, data: {} }, t.ctx.clock());
    });
}

/** `submitPatch` with the patch of `edit`, then `processNextSubmission`. Throws unless the verdict is `ACCEPTED`. Returns the submission id. */
export async function acceptedSubmission(
    t: TestCtx,
    account: TestAccount,
    edit: (dir: string) => Promise<void>,
): Promise<string> {
    const s = await submitPatch(t, account, await t.f.makePatch(edit));
    const result = await processNextSubmission(t.ctx);
    if (result.kind !== "checked" || result.verdict !== "ACCEPTED" || result.submission !== s.submission) {
        throw new Error(`expected ACCEPTED for ${s.submission}, got ${JSON.stringify(result)}`);
    }
    return s.submission;
}

/** `submitPatch` with the patch of `edit`, then `processNextSubmission`. Throws unless the verdict is `REJECTED`. Returns the submission id. */
export async function rejectedSubmission(
    t: TestCtx,
    account: TestAccount,
    edit: (dir: string) => Promise<void>,
): Promise<string> {
    const s = await submitPatch(t, account, await t.f.makePatch(edit));
    const result = await processNextSubmission(t.ctx);
    if (result.kind !== "checked" || result.verdict !== "REJECTED" || result.submission !== s.submission) {
        throw new Error(`expected REJECTED for ${s.submission}, got ${JSON.stringify(result)}`);
    }
    return s.submission;
}

/** `acceptedSubmission` with `writeMul` (unit 1 is the first ready unit), then `landNext`. Returns the submission id. */
export async function landUnit1(t: TestCtx, account: TestAccount): Promise<string> {
    const s = await acceptedSubmission(t, account, writeMul);
    const result = await landNext(t.ctx);
    if (result.kind !== "landed" || result.submission !== s) {
        throw new Error(`expected landed for ${s}, got ${JSON.stringify(result)}`);
    }
    return s;
}

/** The rows of each projection table, in a stable order. */
export async function projectionRows(t: TestCtx): Promise<Record<string, Record<string, unknown>[]>> {
    const rows: Record<string, Record<string, unknown>[]> = {};
    for (const table of PROJECTION_TABLES) {
        rows[table] = (await t.ctx.db.query(`SELECT * FROM ${table} ORDER BY 1`)).rows;
    }
    return rows;
}

/** Deletes all rows of each projection table. A rebuild must then fill them again. */
export async function wipeProjections(t: TestCtx): Promise<void> {
    for (const table of PROJECTION_TABLES) await t.ctx.db.query(`DELETE FROM ${table}`);
}

/** The `units` row of a unit. */
export async function unitRow(t: TestCtx, id: string): Promise<Record<string, any>> {
    const result = await t.ctx.db.query("SELECT * FROM units WHERE id = $1", [id]);
    if (!result.rowCount) throw new Error(`no row ${id} in units`);
    return result.rows[0];
}

/**
 * The count of sessions that wait for the advisory lock of the project (`lockProject`). `pg_advisory_xact_lock`
 * with a bigint key puts the low 32 bits of the key in `objid`.
 */
export async function projectLockWaiters(t: TestCtx): Promise<number> {
    const result = await t.ctx.db.query(
        `SELECT count(*)::int AS n FROM pg_locks
         WHERE locktype = 'advisory' AND NOT granted
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
           AND objid::bigint = (hashtext($1)::bigint & 4294967295)`,
        [t.ctx.config.projectId],
    );
    return result.rows[0].n;
}

/**
 * The count of sessions that hold the advisory lock of the project (`lockProject`). It is `projectLockWaiters` with
 * `granted` in place of `NOT granted`. A test that wraps a Git call reads it inside the call: it must be 0 when the
 * call runs outside a transaction.
 */
export async function projectLockHolders(t: TestCtx): Promise<number> {
    const result = await t.ctx.db.query(
        `SELECT count(*)::int AS n FROM pg_locks
         WHERE locktype = 'advisory' AND granted
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
           AND objid::bigint = (hashtext($1)::bigint & 4294967295)`,
        [t.ctx.config.projectId],
    );
    return result.rows[0].n;
}

/** The `kind` of each `alerts` row, in `id` order. */
export async function alertKinds(t: TestCtx): Promise<string[]> {
    const result = await t.ctx.db.query("SELECT kind FROM alerts ORDER BY id");
    return result.rows.map((row) => row.kind);
}

/** The newest `verdicts` row of a submission. */
export async function latestVerdict(t: TestCtx, submission: string): Promise<Record<string, any>> {
    const result = await t.ctx.db.query("SELECT * FROM verdicts WHERE submission = $1 ORDER BY created_seq DESC LIMIT 1", [submission]);
    if (!result.rowCount) throw new Error(`no verdict for ${submission}`);
    return result.rows[0];
}

/** `makePatchAt` at the head of `main`, then `ctx.store.put`. Returns the hash of the patch. */
export async function ownerPatch(t: TestCtx, edit: (dir: string) => Promise<void>): Promise<string> {
    return t.ctx.store.put(await t.f.makePatchAt(await t.ctx.repo.headOfMain(), edit));
}

/** `ownerPatch`, `ownerChange` as `owner`, then `landNext`. Throws unless the result is a landed change. Returns the change id. */
export async function landChange(t: TestCtx, edit: (dir: string) => Promise<void>, title: string): Promise<string> {
    const patchSha256 = await ownerPatch(t, edit);
    const { change } = await ownerChange(t.ctx, t.owner.id, { patchSha256, baseCommit: await t.ctx.repo.headOfMain(), title });
    const result = await landNext(t.ctx);
    if (result.kind !== "change" || result.change !== change || result.result !== "landed") {
        throw new Error(`expected a landed change ${change}, got ${JSON.stringify(result)}`);
    }
    return change;
}

/** Lands a change that sets `public = true` in `swarm/project.toml`. */
export async function setPublic(t: TestCtx): Promise<string> {
    return landChange(t, async (dir) => {
        const file = path.join(dir, "swarm/project.toml");
        const text = await readFile(file, "utf8");
        if (!text.includes("public = false")) throw new Error("the manifest has no line `public = false`");
        await writeFile(file, text.replace("public = false", "public = true"));
    }, "Make the project public");
}
