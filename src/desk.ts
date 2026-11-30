import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import { DomainError } from "./errors";
import { closeDueHolds } from "./holds";
import { record } from "./ledger";
import { scopesOverlap } from "./scope";
import { STOP_RETRY_AFTER_S } from "./limits";
import { lockProject, partState } from "./stops";
import { workTreeSteps } from "./mcp/steps";
import { loadManifestAt } from "./units";

export interface Capabilities {
    os: string;
    arch: string;
    cpuCores: number;
    ramGb: number;
    diskFreeGb: number;
    gpus: { vendor: string; model: string; memoryGb: number }[];
    tools: string[];
    parallel: number;
}
export type ReleaseReason =
    | "out_of_time"
    | "too_hard"
    | "statement_unclear"
    | "statement_seems_wrong"
    | "missing_dependency"
    | "check_broken"
    | "environment"
    | "split_proposed"
    | "unit_suspicious"
    | "other";
export type LeaseState = "active" | "submitted" | "released" | "expired" | "withdrawn";
export interface LeaseView {
    id: string;
    token: string;
    expiresAt: string;
    hardDeadline: string;
    price: number;
}
export interface UnitView {
    id: string;
    kind: string;
    title: string;
    statement: string;
    interface: string;
    scopeWrite: string[];
    level: string;
    dead: { reason: string; tests?: string[] }[];
}
export interface WorkTree {
    repositoryUrl: string;
    baseCommit: string;
    bundleUrl: string | null;
    checkCommand: string[];
    uploadUrl: string;
    steps: string[];
}
export interface InboxItem {
    kind: "verdict" | "landed" | "notice";
    data: Record<string, unknown>;
}
export type NextReply =
    | { kind: "unit"; unit: UnitView; lease: LeaseView; workTree: WorkTree; inbox: InboxItem[] }
    | { kind: "none"; retryAfterS: number; reason: "no_ready_unit" | "lease_limit" | "stopped"; inbox: InboxItem[] };
export interface LeaseRow {
    id: string;
    unit: string;
    account: string;
    session: string;
    seq: number;
    state: LeaseState;
    baseCommit: string;
    grantedAt: Date;
    hardDeadline: Date;
    price: number;
}

const NAME = /^[A-Za-z0-9 ._-]{1,40}$/;
const RELEASE_REASONS: readonly string[] = [
    "out_of_time",
    "too_hard",
    "statement_unclear",
    "statement_seems_wrong",
    "missing_dependency",
    "check_broken",
    "environment",
    "split_proposed",
    "unit_suspicious",
    "other",
] satisfies ReleaseReason[];
const MAX_TOOLS = 50;
const MAX_GPUS = 8;
const MAX_ACTIVE_LEASES = 2;
const MAX_NOTE_CHARS = 500;
const RETRY_AFTER_S = 30;
const RULES =
    "Do the work of a unit only in the work tree. Change only the paths in scopeWrite. Follow workTree.steps.";
const SYSTEM_ACTOR = "system";

/** Checks the capabilities of a client at run time. They go to the ledger, so each text obeys the name rule. */
function validateCapabilities(input: unknown): void {
    const fail = (detail: string): never => {
        throw new DomainError("capabilities", detail);
    };
    const isObject = (value: unknown): value is Record<string, unknown> =>
        typeof value === "object" && value !== null && !Array.isArray(value);
    const name = (value: unknown, field: string): void => {
        if (typeof value !== "string" || !NAME.test(value)) {
            fail(`${field}: use 1 to 40 characters from A-Z a-z 0-9 space . _ -`);
        }
    };
    const count = (value: unknown, field: string): void => {
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
            fail(`${field}: use a finite number that is not negative`);
        }
    };
    if (!isObject(input)) return fail("capabilities must be an object");
    name(input.os, "os");
    name(input.arch, "arch");
    count(input.cpuCores, "cpuCores");
    count(input.ramGb, "ramGb");
    count(input.diskFreeGb, "diskFreeGb");
    count(input.parallel, "parallel");
    if (!Array.isArray(input.tools) || input.tools.length > MAX_TOOLS) fail(`tools: use a list of at most ${MAX_TOOLS}`);
    for (const tool of input.tools as unknown[]) name(tool, "tools");
    if (!Array.isArray(input.gpus) || input.gpus.length > MAX_GPUS) fail(`gpus: use a list of at most ${MAX_GPUS}`);
    for (const gpu of input.gpus as unknown[]) {
        if (!isObject(gpu)) return fail("gpus: each entry must be an object");
        name(gpu.vendor, "gpus.vendor");
        name(gpu.model, "gpus.model");
        count(gpu.memoryGb, "gpus.memoryGb");
    }
}

export function leaseToken(secret: string, leaseId: string): string {
    return `${leaseId}.${createHmac("sha256", secret).update(leaseId).digest("hex")}`;
}

/** The lease id of a token with a good HMAC, or null. */
function verifyToken(ctx: Ctx, token: string): string | null {
    const dot = token.lastIndexOf(".");
    if (dot < 1) return null;
    const expected = Buffer.from(leaseToken(ctx.config.secret, token.slice(0, dot)));
    const given = Buffer.from(token);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    return token.slice(0, dot);
}

function toLeaseRow(row: Record<string, any>): LeaseRow {
    return {
        id: row.id,
        unit: row.unit,
        account: row.account,
        session: row.session,
        seq: row.seq,
        state: row.state,
        baseCommit: row.base_commit,
        grantedAt: row.granted_at,
        hardDeadline: row.hard_deadline,
        price: row.price,
    };
}

/** The lease of a token, or null for a wrong HMAC or an unknown lease. It does not renew and does not expire. */
export async function resolveLease(ctx: Ctx, token: string): Promise<LeaseRow | null> {
    const id = verifyToken(ctx, token);
    if (id === null) return null;
    const result = await ctx.db.query("SELECT * FROM leases WHERE id = $1", [id]);
    return result.rows[0] ? toLeaseRow(result.rows[0]) : null;
}

/** min(now + lease time, hard deadline). */
function renewedTime(ctx: Ctx, now: Date, hardDeadline: Date): Date {
    return new Date(Math.min(now.getTime() + ctx.config.leaseTtlS * 1000, hardDeadline.getTime()));
}

/** Records `lease.expired` for the lease when it is active and its time passed. Returns true if it did. */
async function expireIfDue(ctx: Ctx, tx: pg.PoolClient, lease: Record<string, any>, now: Date): Promise<boolean> {
    // Read the timer again now that the lease row is locked. A renewal can commit while this call waits
    // for the lock, and the timer that the first query read is then old.
    const timer = await tx.query("SELECT expires_at FROM lease_timers WHERE lease = $1", [lease.id]);
    lease = { ...lease, expires_at: timer.rows[0]?.expires_at ?? null };
    if (lease.state !== "active" || !(lease.expires_at < now)) return false;
    await record(tx, ctx.config.projectId, SYSTEM_ACTOR, { type: "lease.expired", subject: lease.id, data: {} }, now);
    return true;
}

/** Thrown inside the unlocked path of `withLease` when the lease is due: the call runs again with the project lock. */
class NeedsProjectLock extends Error {}

/**
 * In one transaction: locks the lease row, expires the lease if its time passed (the record is
 * committed with the transaction, so an answer that is a refusal cannot undo it), and runs `act`
 * on a lease that is still active.
 *
 * LOCK ORDER: a record of `lease.expired` or `lease.released` updates `units` after the lease row. A stop holds the
 * project lock, updates `units`, and then updates `leases`. So each transaction that can record one of them takes
 * `lockProject` BEFORE the lease row. With `lockFirst` it does that at once (`release`). Else (`useLease`, `beat`)
 * it reads the timer with the lease row locked and with no project lock: a lease that is not due is only renewed,
 * which touches `lease_timers` only. A lease that is due makes the transaction roll back and run again with
 * `lockProject` first.
 */
async function withLease<T>(
    ctx: Ctx,
    token: string,
    act: (tx: pg.PoolClient, lease: LeaseRow, now: Date) => Promise<T>,
    otherwise: (lease: LeaseRow) => T,
    opts: { lockFirst?: boolean } = {},
): Promise<T> {
    const id = verifyToken(ctx, token);
    if (id === null) throw new DomainError("lease", "bad token");
    const attempt = (locked: boolean): Promise<T> =>
        withTx(ctx.db, async (tx) => {
            if (locked) await lockProject(tx, ctx.config.projectId);
            const found = await tx.query(
                `SELECT l.*, t.expires_at
                 FROM leases l LEFT JOIN lease_timers t ON t.lease = l.id
                 WHERE l.id = $1 FOR UPDATE OF l`,
                [id],
            );
            if (!found.rowCount) throw new DomainError("lease", "unknown lease");
            const now = ctx.clock();
            const row = found.rows[0];
            if (!locked && row.state === "active" && row.expires_at < now) throw new NeedsProjectLock();
            if (await expireIfDue(ctx, tx, row, now)) return otherwise({ ...toLeaseRow(row), state: "expired" });
            const lease = toLeaseRow(row);
            if (lease.state !== "active") return otherwise(lease);
            return act(tx, lease, now);
        });
    if (opts.lockFirst) return attempt(true);
    try {
        return await attempt(false);
    } catch (error) {
        if (!(error instanceof NeedsProjectLock)) throw error;
        return attempt(true);
    }
}

async function renew(ctx: Ctx, tx: pg.PoolClient, lease: LeaseRow, now: Date): Promise<Date> {
    const expiresAt = renewedTime(ctx, now, lease.hardDeadline);
    await tx.query("UPDATE lease_timers SET expires_at = $2 WHERE lease = $1", [lease.id, expiresAt]);
    return expiresAt;
}

/**
 * Checks the token, expires the lease if its time passed, and renews an active lease.
 * Gives DomainError("stopped") for a withdrawn lease, and DomainError("lease") for each other lease that is not active.
 */
export async function useLease(ctx: Ctx, token: string): Promise<LeaseRow> {
    const result = await withLease<{ lease: LeaseRow } | { state: LeaseState }>(
        ctx,
        token,
        async (tx, lease, now) => {
            await renew(ctx, tx, lease, now);
            return { lease };
        },
        (lease) => ({ state: lease.state }),
    );
    if ("lease" in result) return result.lease;
    if (result.state === "withdrawn") throw new DomainError("stopped", "the lease is withdrawn");
    throw new DomainError("lease", `the lease is ${result.state}`);
}

export async function beat(ctx: Ctx, token: string): Promise<{ expiresAt: string } | { stop: LeaseState }> {
    return withLease<{ expiresAt: string } | { stop: LeaseState }>(
        ctx,
        token,
        async (tx, lease, now) => ({ expiresAt: (await renew(ctx, tx, lease, now)).toISOString() }),
        (lease) => ({ stop: lease.state }),
    );
}

export async function release(
    ctx: Ctx,
    token: string,
    input: { reason: ReleaseReason; note?: string },
): Promise<{ state: LeaseState }> {
    if (!RELEASE_REASONS.includes(input.reason)) throw new DomainError("lease", "unknown release reason");
    return withLease<{ state: LeaseState }>(
        ctx,
        token,
        async (tx, lease, now) => {
            await record(
                tx,
                ctx.config.projectId,
                lease.account,
                { type: "lease.released", subject: lease.id, data: { reason: input.reason } },
                now,
            );
            // The note is free text. It goes to the owner only, and never to the ledger.
            const note = (input.note ?? "").slice(0, MAX_NOTE_CHARS);
            if (note !== "") {
                await tx.query(
                    "INSERT INTO owner_queue (unit, account, reason, note, created_at) VALUES ($1, $2, $3, $4, $5)",
                    [lease.unit, lease.account, input.reason, note, now],
                );
            }
            return { state: "released" };
        },
        (lease) => ({ state: lease.state }),
        { lockFirst: true },
    );
}

/** Records `lease.expired` for each active lease whose time passed. Returns how many it expired. */
export async function expireLeases(ctx: Ctx): Promise<number> {
    const due = await ctx.db.query(
        `SELECT l.id FROM leases l JOIN lease_timers t ON t.lease = l.id
         WHERE l.state = 'active' AND t.expires_at < $1 ORDER BY l.id`,
        [ctx.clock()],
    );
    let expired = 0;
    for (const { id } of due.rows) {
        const done = await withTx(ctx.db, async (tx) => {
            await lockProject(tx, ctx.config.projectId); // the lock order: the project lock before the lease row
            const found = await tx.query(
                `SELECT l.*, t.expires_at
                 FROM leases l LEFT JOIN lease_timers t ON t.lease = l.id
                 WHERE l.id = $1 FOR UPDATE OF l`,
                [id],
            );
            return expireIfDue(ctx, tx, found.rows[0], ctx.clock());
        });
        if (done) expired += 1;
    }
    return expired;
}

/** Returns the items of the inbox of the account that were not delivered, in order, and marks them delivered. */
export async function takeInbox(tx: pg.PoolClient, accountId: string): Promise<InboxItem[]> {
    const taken = await tx.query(
        "UPDATE inbox SET delivered = true WHERE account = $1 AND delivered = false RETURNING id, kind, data",
        [accountId],
    );
    return taken.rows.sort((a, b) => a.id - b.id).map((row) => ({ kind: row.kind, data: row.data }));
}

export async function join(
    ctx: Ctx,
    accountId: string,
    input: { capabilities: Capabilities; clientName: string; modelName: string },
): Promise<{
    session: string;
    level: 0;
    rules: string;
    limits: { openLeases: number; openSubmissions: number };
    inbox: InboxItem[];
}> {
    if (!NAME.test(input.clientName)) throw new DomainError("clientName", "use 1 to 40 characters from A-Z a-z 0-9 space . _ -");
    if (!NAME.test(input.modelName)) throw new DomainError("modelName", "use 1 to 40 characters from A-Z a-z 0-9 space . _ -");
    validateCapabilities(input.capabilities);
    // Only the known fields go to the ledger.
    const c = input.capabilities;
    const capabilities: Capabilities = {
        os: c.os,
        arch: c.arch,
        cpuCores: c.cpuCores,
        ramGb: c.ramGb,
        diskFreeGb: c.diskFreeGb,
        gpus: c.gpus.map((gpu) => ({ vendor: gpu.vendor, model: gpu.model, memoryGb: gpu.memoryGb })),
        tools: [...c.tools],
        parallel: c.parallel,
    };
    const session = `SE-${randomUUID()}`;
    return withTx(ctx.db, async (tx) => {
        await record(
            tx,
            ctx.config.projectId,
            accountId,
            {
                type: "session.joined",
                subject: session,
                data: {
                    account: accountId,
                    capabilities,
                    clientName: input.clientName,
                    modelName: input.modelName,
                },
            },
            ctx.clock(),
        );
        return {
            session,
            level: 0,
            rules: RULES,
            limits: { openLeases: MAX_ACTIVE_LEASES, openSubmissions: 2 },
            inbox: await takeInbox(tx, accountId),
        };
    });
}

async function unitReply(
    ctx: Ctx,
    tx: pg.PoolClient,
    unit: Record<string, any>,
    lease: LeaseRow,
    expiresAt: Date,
): Promise<NextReply> {
    const manifest = await loadManifestAt(ctx, lease.baseCommit);
    const check = Object.hasOwn(manifest.checks, unit.check_id) ? manifest.checks[unit.check_id] : undefined;
    if (!check) throw new Error(`manifest: no check named ${JSON.stringify(unit.check_id)} at ${lease.baseCommit}`);
    const leaseUrl = `${ctx.config.hubUrl}/v1/leases/${lease.id}`;
    const token = leaseToken(ctx.config.secret, lease.id);
    const bundleUrl = unit.bundle_sha256 ? `${leaseUrl}/bundle` : null;
    const uploadUrl = `${leaseUrl}/patch`;
    const repositoryUrl = ctx.repo.cloneUrl();
    return {
        kind: "unit",
        unit: {
            id: unit.id,
            kind: unit.kind,
            title: unit.title,
            statement: unit.statement,
            interface: unit.interface,
            scopeWrite: unit.scope_write,
            level: unit.level,
            dead: unit.dead,
        },
        lease: {
            id: lease.id,
            token,
            expiresAt: expiresAt.toISOString(),
            hardDeadline: lease.hardDeadline.toISOString(),
            price: lease.price,
        },
        workTree: {
            repositoryUrl,
            baseCommit: lease.baseCommit,
            bundleUrl,
            checkCommand: check.command,
            uploadUrl,
            steps: workTreeSteps({
                unitId: unit.id,
                leaseSeq: lease.seq,
                repositoryUrl,
                baseCommit: lease.baseCommit,
                bundleUrl,
                uploadUrl,
                leaseToken: token,
                checkCommand: check.command,
            }),
        },
        inbox: await takeInbox(tx, lease.account),
    };
}

/** Records `lease.granted` and the timer of the lease, and builds the reply. The lease time is a rule of the hub, so it goes in the event data. */
async function grantLease(
    ctx: Ctx,
    tx: pg.PoolClient,
    unit: Record<string, any>,
    accountId: string,
    sessionId: string,
    baseCommit: string,
    repair: boolean,
): Promise<NextReply> {
    const grantedAt = ctx.clock();
    const hardDeadline = new Date(grantedAt.getTime() + unit.time_cap_s * 1000);
    const leaseId = `L-${randomUUID()}`;
    await record(
        tx,
        ctx.config.projectId,
        accountId,
        {
            type: "lease.granted",
            subject: leaseId,
            data: {
                unit: unit.id,
                account: accountId,
                session: sessionId,
                seq: unit.next_lease_seq,
                baseCommit,
                hardDeadline: hardDeadline.toISOString(),
                price: unit.price,
                repair,
            },
        },
        grantedAt,
    );
    const expiresAt = renewedTime(ctx, grantedAt, hardDeadline);
    await tx.query("INSERT INTO lease_timers (lease, expires_at) VALUES ($1, $2)", [leaseId, expiresAt]);
    const lease = toLeaseRow((await tx.query("SELECT * FROM leases WHERE id = $1", [leaseId])).rows[0]);
    return unitReply(ctx, tx, unit, lease, expiresAt);
}

/**
 * Gives a unit to the session under a lease. The whole call runs in one transaction that starts with
 * an advisory lock of the project, so two calls never grant two units with overlapping scopes.
 */
export async function next(
    ctx: Ctx,
    accountId: string,
    sessionId: string,
    input: { another?: boolean },
): Promise<NextReply> {
    const project = ctx.config.projectId;
    // No Git call under the project lock: with a remote repository, a read of the head can be a network fetch, and a
    // wait in the Git queue can be long. The head is some seconds old at most. A lease on an older base is safe: the
    // check runs on that base, and the lander applies the patch to the tip.
    const head = await ctx.repo.headOfMain();
    const manifest = await loadManifestAt(ctx, head);
    return withTx(ctx.db, async (tx) => {
        await lockProject(tx, project);
        const session = await tx.query("SELECT account FROM sessions WHERE id = $1", [sessionId]);
        if (!session.rowCount || session.rows[0].account !== accountId) throw new DomainError("session");
        const now = ctx.clock();

        // The switch `issue` (`owner_stop`): no new lease. The leases that exist continue.
        if ((await partState(tx, project, "issue")).stopped) {
            return { kind: "none", retryAfterS: STOP_RETRY_AFTER_S, reason: "stopped", inbox: await takeInbox(tx, accountId) };
        }

        // (1) Expire the leases whose time passed.
        const due = await tx.query(
            `SELECT l.*, t.expires_at FROM leases l JOIN lease_timers t ON t.lease = l.id
             WHERE l.state = 'active' AND t.expires_at < $1 ORDER BY l.id FOR UPDATE OF l`,
            [now],
        );
        for (const row of due.rows) await expireIfDue(ctx, tx, row, now);
        // (1b) End the holds whose time passed, also when no sweep ran.
        await closeDueHolds(ctx, tx, now);

        // (2) A session that has an active lease gets its oldest one, unless it asks for another.
        if (!input.another) {
            const own = await tx.query(
                `SELECT l.*, t.expires_at FROM leases l JOIN lease_timers t ON t.lease = l.id
                 WHERE l.session = $1 AND l.state = 'active' ORDER BY l.granted_seq LIMIT 1`,
                [sessionId],
            );
            if (own.rowCount) {
                const unit = (await tx.query("SELECT * FROM units WHERE id = $1", [own.rows[0].unit])).rows[0];
                return unitReply(ctx, tx, unit, toLeaseRow(own.rows[0]), own.rows[0].expires_at);
            }
        }

        // (2b) The repair lease: a unit that is held for this account inside its repair window. It comes before the
        // lease limit (spec 8.3: `swarm_next` returns it first). The head and the manifest were read before the
        // transaction, one time, for this step and for step (4).
        const repairing = await tx.query(
            `SELECT * FROM units
             WHERE project = $1 AND repair_account = $2 AND repair_until > $3 AND stop = 'none' AND status = 'held'
             ORDER BY posted_seq`,
            [project, accountId, now],
        );
        const repairUnit = repairing.rows.find((u) => Object.hasOwn(manifest.checks, u.check_id));
        if (repairUnit) return grantLease(ctx, tx, repairUnit, accountId, sessionId, head, true);

        // (3) The limit of active leases of an account.
        const active = await tx.query("SELECT count(*) AS n FROM leases WHERE account = $1 AND state = 'active'", [accountId]);
        if (active.rows[0].n >= MAX_ACTIVE_LEASES) {
            return { kind: "none", retryAfterS: RETRY_AFTER_S, reason: "lease_limit", inbox: await takeInbox(tx, accountId) };
        }

        // (4) The first ready unit, by posting order, whose dependencies landed, whose check is in the
        // manifest at head, and whose scope is free. A unit whose check is not in the manifest waits: it
        // must not stop the desk for the other units.
        const held = (await tx.query("SELECT scope_write FROM units WHERE project = $1 AND status = 'held'", [project])).rows;
        const candidates = await tx.query(
            `SELECT u.* FROM units u
             WHERE u.project = $1 AND u.status = 'ready' AND u.stop = 'none'
               AND NOT EXISTS (
                   SELECT 1 FROM unnest(u.deps) AS dep
                   WHERE NOT EXISTS (SELECT 1 FROM units d WHERE d.id = dep AND d.status = 'landed'))
             ORDER BY u.posted_seq`,
            [project],
        );
        const unit = candidates.rows.find(
            (u) =>
                Object.hasOwn(manifest.checks, u.check_id) &&
                !held.some((h) => scopesOverlap(u.scope_write, h.scope_write)),
        );
        if (!unit) {
            return { kind: "none", retryAfterS: RETRY_AFTER_S, reason: "no_ready_unit", inbox: await takeInbox(tx, accountId) };
        }

        // (5) The hook of the tests runs here: after the choice and before the grant.
        await ctx.hooks?.beforeGrant?.();

        // (6) Grant.
        return grantLease(ctx, tx, unit, accountId, sessionId, head, false);
    });
}
