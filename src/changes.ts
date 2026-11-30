import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import { DomainError } from "./errors";
import { guardReadsContent, hasHiddenNameChars, staticGuard, type PathClass } from "./guard";
import { record } from "./ledger";
import { SUSPECT_S } from "./limits";
import { maxApplyFileBytes, parseManifest, type Manifest } from "./manifest";
import { lockProject, stopUnitTx } from "./stops";
import { loadManifestAt, manifestCeilings } from "./units";

const MANIFEST_PATH = "swarm/project.toml";

export type RevertReason = "harm" | "defect" | "other";
const REVERT_REASONS: readonly string[] = ["harm", "defect", "other"];

/**
 * Builds the patch on `baseCommit` and runs the guard in owner mode on the result (`does_not_apply`, `guard`). The
 * guard reads the content of each added or modified text file. This is a read of Git objects only.
 */
async function guardOwnerPatch(
    ctx: Ctx,
    manifest: Manifest,
    patch: Buffer,
    baseCommit: string,
    manifestMode: "strict" | "cut",
): Promise<PathClass> {
    const built = await ctx.repo.buildCommit(baseCommit, [patch], "owner change", { maxFileBytes: maxApplyFileBytes(manifest) });
    if (!built.ok && built.fault) throw new Error("the hub could not apply the patch (a fault of the hub, not of the patch)");
    if (!built.ok) {
        throw built.tooLarge
            ? new DomainError("too_large", "the patch needs more memory or file space than the limits allow")
            : new DomainError("does_not_apply", "the patch does not apply on the base commit");
    }
    const changes = await ctx.repo.diffPaths(baseCommit, built.commit);
    const contents = new Map<string, Buffer>();
    for (const c of changes) {
        if (!guardReadsContent(c, manifest)) continue;
        const content = await ctx.repo.readFile(built.commit, c.path);
        if (content !== null) contents.set(c.path, content);
    }
    const guard = staticGuard(changes, { scopeWrite: [] }, manifest, { contents, owner: true });
    if (!guard.ok) throw new DomainError("guard", guard.code);
    // A patch that changes the manifest must give a manifest that the hub accepts, with the ceilings of the hub. For an
    // owner change a value above a ceiling is an error (strict): the owner sees it now, and not when a later landing
    // stops. A revert puts back an old manifest that the owner did not write now: its values are cut and the log says so.
    if (changes.some((c) => c.path === MANIFEST_PATH)) {
        const next = await ctx.repo.readFile(built.commit, MANIFEST_PATH);
        try {
            if (next === null) throw new Error("the manifest is deleted");
            const parsed = parseManifest(next.toString("utf8"), { ...manifestCeilings(ctx), strict: manifestMode === "strict" });
            if (parsed.cuts.length > 0) {
                process.stderr.write(`revert: the manifest that it puts back has ${parsed.cuts.join(", ")} above the ceilings of the hub (cut)\n`);
            }
        } catch {
            throw new DomainError("guard", "manifest");
        }
    }
    return guard.pathClass;
}

/**
 * Records an owner change (spec 12.3, 12.6). The change waits in the queue of the lander, which runs it before
 * any swarm patch. It has no intake check: it gets the guard in owner mode here, and the regression gate in the
 * lander.
 *
 * Order of the checks: role `owner`; a private project at the head of `main` (`public`); a patch in the store
 * (`patch`); a title of 1 to 100 characters with no line break or hidden character (`title`); a patch that
 * applies on `baseCommit` (`does_not_apply`); the guard (`guard`, with the guard code as the detail).
 * A call with the same account, patch, base, and title as a change that is not rejected returns that change.
 */
export async function ownerChange(
    ctx: Ctx,
    accountId: string,
    input: { patchSha256: string; baseCommit: string; title: string },
): Promise<{ change: string; pathClass: PathClass }> {
    const account = await ctx.db.query("SELECT role FROM accounts WHERE id = $1", [accountId]);
    if (account.rows[0]?.role !== "owner") throw new DomainError("role", "an owner change needs the role owner");
    const manifest = await loadManifestAt(ctx, await ctx.repo.headOfMain());
    if (manifest.public) throw new DomainError("public", "in a public project the owner acts on the web page");
    const patch = await ctx.store.get(input.patchSha256);
    if (patch === null) throw new DomainError("patch", "the patch is not in the store");
    if (input.title.trim() === "" || input.title.length > 100 || hasHiddenNameChars(input.title)) {
        throw new DomainError("title", "1 to 100 characters, no line break");
    }
    const pathClass = await guardOwnerPatch(ctx, manifest, patch, input.baseCommit, "strict");

    return withTx(ctx.db, async (tx) => {
        // The project lock comes first (the lock order), so two equal calls run one after the other.
        await lockProject(tx, ctx.config.projectId);
        const same = await tx.query(
            `SELECT id, path_class FROM changes
             WHERE kind = 'owner' AND account = $1 AND patch_sha256 = $2 AND base_commit = $3 AND title = $4
               AND state <> 'rejected'
             ORDER BY created_seq LIMIT 1`,
            [accountId, input.patchSha256, input.baseCommit, input.title],
        );
        if (same.rowCount) return { change: same.rows[0].id, pathClass: same.rows[0].path_class as PathClass };
        const change = `C-${randomUUID()}`;
        await record(
            tx,
            ctx.config.projectId,
            accountId,
            {
                type: "change.created",
                subject: change,
                data: {
                    kind: "owner",
                    account: accountId,
                    patchSha256: input.patchSha256,
                    baseCommit: input.baseCommit,
                    title: input.title,
                    revertsUnit: null,
                    reason: null,
                    pathClass,
                },
            },
            ctx.clock(),
        );
        return { change, pathClass };
    });
}

/**
 * Records a revert of a landed unit (spec 12.4). The revert is a change of kind `revert`: the lander takes it before
 * any owner change and any swarm patch. Order of the checks: role `owner`; a reason of the list (`reason`); a unit of
 * the project (`id`); a unit that is `landed` or `suspect` (`state`); a private project (`public`); a patch that
 * applies on the head of `main` (`does_not_apply`); the guard in owner mode (`guard`). The patch is the diff of the
 * commit of the unit to its parent. The revert names a unit, not a submission: a unit lands exactly one submission
 * while `parallel = 1`. A call for a unit that has a revert in the queue returns that change.
 */
export async function ownerRevert(
    ctx: Ctx,
    accountId: string,
    input: { unit: string; reason: RevertReason },
): Promise<{ change: string }> {
    const account = await ctx.db.query("SELECT role FROM accounts WHERE id = $1", [accountId]);
    if (account.rows[0]?.role !== "owner") throw new DomainError("role", "a revert needs the role owner");
    if (!REVERT_REASONS.includes(input.reason)) throw new DomainError("reason", "harm, defect, or other");
    const readUnit = async (db: pg.Pool | pg.PoolClient): Promise<Record<string, any>> => {
        const found = await db.query("SELECT id, project, title, status, landed_commit FROM units WHERE id = $1", [input.unit]);
        if (!found.rowCount || found.rows[0].project !== ctx.config.projectId) throw new DomainError("id", "unknown unit");
        const unit = found.rows[0];
        if ((unit.status !== "landed" && unit.status !== "suspect") || unit.landed_commit === null) {
            throw new DomainError("state", `the unit is ${unit.status}`);
        }
        return unit;
    };
    const unit = await readUnit(ctx.db);
    // `makeRevertPatch` reads the clone and does not fetch. `headOfMain` fetches, so it comes first: a commit that is
    // only in the bare repository (the hub restarted, or another process pushed) is then in the clone.
    const head = await ctx.repo.headOfMain();
    const manifest = await loadManifestAt(ctx, head);
    if (manifest.public) throw new DomainError("public", "in a public project the owner acts on the web page");
    const patchSha256 = await ctx.store.put(await ctx.repo.makeRevertPatch(unit.landed_commit));
    const patch = (await ctx.store.get(patchSha256))!;
    const pathClass = await guardOwnerPatch(ctx, manifest, patch, head, "cut");
    const title = `Revert ${unit.id}: ${unit.title}`;

    return withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        await readUnit(tx); // the state can change while the patch is built
        const same = await tx.query(
            `SELECT id FROM changes WHERE kind = 'revert' AND reverts_unit = $1 AND state IN ('accepted', 'landing')
             ORDER BY created_seq LIMIT 1`,
            [unit.id],
        );
        if (same.rowCount) return { change: same.rows[0].id as string };
        const change = `C-${randomUUID()}`;
        await record(
            tx,
            ctx.config.projectId,
            accountId,
            {
                type: "change.created",
                subject: change,
                data: {
                    kind: "revert",
                    account: accountId,
                    patchSha256,
                    baseCommit: head,
                    title,
                    revertsUnit: unit.id,
                    reason: input.reason,
                    pathClass,
                },
            },
            ctx.clock(),
        );
        return { change };
    });
}

/**
 * The effects of a revert (spec 8.1, 12.4). The caller holds the project lock. A unit that is not `landed` or
 * `suspect` takes no revert: it returns false and records nothing. Else it records `unit.reverted`; each `landed`
 * unit that has the reverted unit in its `deps` becomes `suspect` for `SUSPECT_S`; each other unit that is not
 * final, not withdrawn, and has it in its `deps` gets the stop `blocked` (`dependency_reverted`), which cancels its
 * live submissions. Only the direct dependents are changed. `change` is null for a revert that came by another path.
 */
export async function applyRevertEffects(
    ctx: Ctx,
    tx: pg.PoolClient,
    actor: string,
    unitId: string,
    change: string | null,
    commit: string,
): Promise<boolean> {
    const project = ctx.config.projectId;
    const found = await tx.query("SELECT status FROM units WHERE id = $1 AND project = $2 FOR UPDATE", [unitId, project]);
    if (!found.rowCount || (found.rows[0].status !== "landed" && found.rows[0].status !== "suspect")) return false;
    const now = ctx.clock();
    await record(tx, project, actor, { type: "unit.reverted", subject: unitId, data: { change, commit } }, now);
    const until = new Date(now.getTime() + SUSPECT_S * 1000).toISOString();
    const dependents = await tx.query(
        "SELECT id, status, stop FROM units WHERE project = $1 AND $2 = ANY(deps) ORDER BY posted_seq FOR UPDATE",
        [project, unitId],
    );
    for (const dependent of dependents.rows) {
        if (dependent.status === "landed") {
            await record(tx, project, actor, { type: "unit.suspect", subject: dependent.id, data: { revertedUnit: unitId, until } }, now);
        } else if (!["suspect", "reverted"].includes(dependent.status) && dependent.stop !== "withdrawn") {
            await stopUnitTx(ctx, tx, actor, dependent.id, { kind: "blocked", reason: "dependency_reverted" });
        }
    }
    return true;
}

/**
 * The owner confirms a `suspect` unit: it is `landed` again (spec 8.1). Role `owner` (`role`); a unit of the project
 * (`id`); a unit that is `suspect` (`state`).
 */
export async function confirmUnit(ctx: Ctx, accountId: string, unitId: string): Promise<void> {
    await withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        const account = await tx.query("SELECT role FROM accounts WHERE id = $1", [accountId]);
        if (account.rows[0]?.role !== "owner") throw new DomainError("role", "a confirmation needs the role owner");
        const found = await tx.query("SELECT project, status FROM units WHERE id = $1 FOR UPDATE", [unitId]);
        if (!found.rowCount || found.rows[0].project !== ctx.config.projectId) throw new DomainError("id", "unknown unit");
        if (found.rows[0].status !== "suspect") throw new DomainError("state", `the unit is ${found.rows[0].status}`);
        await record(tx, ctx.config.projectId, accountId, { type: "unit.confirmed", subject: unitId, data: { cause: "owner" } }, ctx.clock());
    });
}
