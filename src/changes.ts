import { randomUUID } from "node:crypto";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import { DomainError } from "./errors";
import { hasHiddenNameChars, MAX_FILE_BYTES, staticGuard, type PathClass } from "./guard";
import { record } from "./ledger";
import { lockProject } from "./stops";
import { loadManifestAt } from "./units";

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
    const built = await ctx.repo.buildCommit(input.baseCommit, [patch], "owner change");
    if (!built.ok) throw new DomainError("does_not_apply", "the patch does not apply on the base commit");
    const changes = await ctx.repo.diffPaths(input.baseCommit, built.commit);
    // The guard reads the content of each added or modified text file. This is a read of Git objects only.
    const contents = new Map<string, Buffer>();
    for (const c of changes) {
        if ((c.status !== "A" && c.status !== "M") || c.mode !== "100644" || c.binary || c.size > MAX_FILE_BYTES) continue;
        const content = await ctx.repo.readFile(built.commit, c.path);
        if (content !== null) contents.set(c.path, content);
    }
    const guard = staticGuard(changes, { scopeWrite: [] }, manifest, { contents, owner: true });
    if (!guard.ok) throw new DomainError("guard", guard.code);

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
                    pathClass: guard.pathClass,
                },
            },
            ctx.clock(),
        );
        return { change, pathClass: guard.pathClass };
    });
}
