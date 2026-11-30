import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ownerChange } from "../src/changes";
import { landerState, landNext } from "../src/lander";
import { PROJECTION_TABLES, rebuildProjections } from "../src/ledger";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul } from "./helpers/edits";
import { alwaysRejects, failBeforePush, lossyOnce, notFastForwardOnce } from "./helpers/faults";
import { pushCommitWith } from "./helpers/repo";
import { acceptedSubmission, ownerPatch, projectionRows, setPublic, wipeProjections } from "./helpers/scenario";

let t: TestCtx;
beforeEach(async () => { t = await testCtx(); await t.postFixtureUnits(); });
afterEach(async () => { await t.drop(); });

const changeRow = async (id: string): Promise<Record<string, any>> =>
    (await t.ctx.db.query("SELECT * FROM changes WHERE id = $1", [id])).rows[0];

const writeNotes = (text: string) => async (dir: string): Promise<void> => { await writeFile(join(dir, "NOTES.md"), text); };

it("lands an owner change on a forbidden path before an older swarm patch", async () => {
    const { ctx, f, ann, owner } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    const sha = await ownerPatch(t, async (dir) => {
        await mkdir(join(dir, ".github"), { recursive: true });
        await writeFile(join(dir, ".github/ci.yml"), "on: workflow_dispatch\n");
    });
    const { change, pathClass } = await ownerChange(ctx, owner.id, { patchSha256: sha, baseCommit: f.head, title: "Add the CI file" });
    expect(pathClass).toBe("forbidden");
    expect(await landNext(ctx)).toMatchObject({ kind: "change", change, result: "landed" });
    expect((await ctx.repo.trailersSince(f.head))[0].trailers).toEqual({ "Swarm-Change": change, "Swarm-Account": "owner", "Swarm-Patch": sha });
    expect(await landNext(ctx)).toMatchObject({ kind: "landed", submission: s });
    expect(await changeRow(change)).toMatchObject({ state: "landed", kind: "owner", path_class: "forbidden", title: "Add the CI file" });
});

it("refuses an owner change from a contributor, with a symbolic link, and in a public project", async () => {
    const { ctx, f, ann, owner } = t;
    const sha = await ownerPatch(t, async (dir) => { await writeFile(join(dir, "README.md"), "calc\n"); });
    await expect(ownerChange(ctx, ann.id, { patchSha256: sha, baseCommit: f.head, title: "x" })).rejects.toMatchObject({ code: "role" });
    const link = await ownerPatch(t, async (dir) => { await symlink("/etc/passwd", join(dir, "src/link")); });
    await expect(ownerChange(ctx, owner.id, { patchSha256: link, baseCommit: f.head, title: "x" })).rejects.toMatchObject({ code: "guard" });
    await setPublic(t);
    await expect(ownerChange(ctx, owner.id, { patchSha256: sha, baseCommit: await ctx.repo.headOfMain(), title: "x" }))
        .rejects.toMatchObject({ code: "public" });
});

it("refuses a bad title, an unknown patch, and a patch that does not apply", async () => {
    const { ctx, f, owner } = t;
    const sha = await ownerPatch(t, writeNotes("notes\n"));
    for (const title of ["", "   ", "a".repeat(101), "two\nlines", "one‮line"]) {
        await expect(ownerChange(ctx, owner.id, { patchSha256: sha, baseCommit: f.head, title })).rejects.toMatchObject({ code: "title" });
    }
    await expect(ownerChange(ctx, owner.id, { patchSha256: "0".repeat(64), baseCommit: f.head, title: "x" })).rejects.toMatchObject({ code: "patch" });
    await landNextChange(sha);
    await expect(ownerChange(ctx, owner.id, { patchSha256: sha, baseCommit: await ctx.repo.headOfMain(), title: "again" }))
        .rejects.toMatchObject({ code: "does_not_apply" });
    expect((await ctx.db.query("SELECT count(*) AS n FROM changes")).rows[0].n).toBe(1);
});

async function landNextChange(sha: string): Promise<string> {
    const { change } = await ownerChange(t.ctx, t.owner.id, { patchSha256: sha, baseCommit: await t.ctx.repo.headOfMain(), title: "Add notes" });
    expect(await landNext(t.ctx)).toMatchObject({ kind: "change", change, result: "landed" });
    return change;
}

it("returns the same change for the same call, and lands it one time", async () => {
    const { ctx, f, owner } = t;
    const sha = await ownerPatch(t, writeNotes("notes\n"));
    const input = { patchSha256: sha, baseCommit: f.head, title: "Add notes" };
    const first = await ownerChange(ctx, owner.id, input);
    expect(await ownerChange(ctx, owner.id, input)).toEqual(first);
    expect((await ctx.db.query("SELECT count(*) AS n FROM changes")).rows[0].n).toBe(1);
    expect(await landNext(ctx)).toMatchObject({ kind: "change", change: first.change, result: "landed" });
    expect(await ownerChange(ctx, owner.id, input)).toEqual(first);
    expect(await landNext(ctx)).toEqual({ kind: "idle" });
});

it("rejects an owner change that fails the regression gate, and keeps main", async () => {
    const { ctx, f, owner } = t;
    const sha = await ownerPatch(t, async (dir) => { await writeFile(join(dir, "src/ops/add.mjs"), "export default () => 0;\n"); });
    const { change } = await ownerChange(ctx, owner.id, { patchSha256: sha, baseCommit: f.head, title: "Break add" });
    expect(await landNext(ctx)).toMatchObject({ kind: "change", change, result: "rejected" });
    expect(await ctx.repo.headOfMain()).toBe(f.head);
    expect(await changeRow(change)).toMatchObject({ state: "rejected", commit: null });
    const event = (await ctx.db.query("SELECT data FROM ledger WHERE type = 'change.rejected' AND subject = $1", [change])).rows[0].data;
    expect(event.reason).toBe("test_failed");
    expect(event.failures.length).toBeGreaterThan(0);
    const inbox = (await ctx.db.query("SELECT account, kind, data FROM inbox WHERE data->>'change' = $1", [change])).rows;
    expect(inbox).toEqual([{ account: owner.id, kind: "verdict", data: expect.objectContaining({ change, class: "REJECTED", reason: "test_failed" }) }]);
    expect(await landNext(ctx)).toEqual({ kind: "idle" });          // a rejected change leaves the queue
    expect((await landerState(ctx)).stopped).toBe(false);
});

it("rejects a change that does not apply on the new head, and lands the older one", async () => {
    const { ctx, f, owner } = t;
    const first = await ownerChange(ctx, owner.id, { patchSha256: await ownerPatch(t, writeNotes("one\n")), baseCommit: f.head, title: "Notes one" });
    const second = await ownerChange(ctx, owner.id, { patchSha256: await ownerPatch(t, writeNotes("two\n")), baseCommit: f.head, title: "Notes two" });
    expect(await landNext(ctx)).toMatchObject({ kind: "change", change: first.change, result: "landed" });
    expect(await landNext(ctx)).toMatchObject({ kind: "change", change: second.change, result: "rejected" });
    const event = (await ctx.db.query("SELECT data FROM ledger WHERE type = 'change.rejected' AND subject = $1", [second.change])).rows[0].data;
    expect(event.reason).toBe("does_not_apply");
});

it("stops the lander, and keeps the change, when the head alone fails the regression gate", async () => {
    const { ctx, f, owner } = t;
    const { change } = await ownerChange(ctx, owner.id, { patchSha256: await ownerPatch(t, writeNotes("notes\n")), baseCommit: f.head, title: "Add notes" });
    expect(await landNext({ ...ctx, checker: alwaysRejects(ctx.checker) })).toEqual({ kind: "stopped", cause: "base_fails" });
    expect((await changeRow(change)).state).toBe("accepted");
    expect(await ctx.repo.headOfMain()).toBe(f.head);
});

it("keeps the change for the next pass when main moved before the push", async () => {
    const { ctx, f, owner } = t;
    const { change } = await ownerChange(ctx, owner.id, { patchSha256: await ownerPatch(t, writeNotes("notes\n")), baseCommit: f.head, title: "Add notes" });
    expect(await landNext({ ...ctx, repo: notFastForwardOnce(ctx.repo) })).toEqual({ kind: "change", change, result: "requeued" });
    expect((await changeRow(change)).state).toBe("accepted");
    expect(await landNext(ctx)).toMatchObject({ kind: "change", change, result: "landed" });
});

it("aborts a change that stayed in landing, and lands it in the next pass", async () => {
    const { ctx, f, owner } = t;
    const { change } = await ownerChange(ctx, owner.id, { patchSha256: await ownerPatch(t, writeNotes("notes\n")), baseCommit: f.head, title: "Add notes" });
    await expect(landNext({ ...ctx, repo: failBeforePush(ctx.repo) })).rejects.toThrow();
    expect((await changeRow(change)).state).toBe("landing");
    expect(await landNext(ctx)).toMatchObject({ kind: "change", change, result: "landed" });
});

it("reconciles a change whose commit reached main and whose landing the hub did not write", async () => {
    const { ctx, f, owner } = t;
    const { change } = await ownerChange(ctx, owner.id, { patchSha256: await ownerPatch(t, writeNotes("notes\n")), baseCommit: f.head, title: "Add notes" });
    await expect(landNext({ ...ctx, repo: lossyOnce(ctx.repo) })).rejects.toThrow();
    expect((await changeRow(change)).state).toBe("landing");
    expect(await landNext(ctx)).toEqual({ kind: "idle" });
    expect(await changeRow(change)).toMatchObject({ state: "landed", commit: await ctx.repo.headOfMain() });
    expect((await landerState(ctx)).stopped).toBe(false);
});

it("stops on a commit that names a change with another patch", async () => {
    const { ctx, f, owner } = t;
    const { change } = await ownerChange(ctx, owner.id, { patchSha256: await ownerPatch(t, writeNotes("notes\n")), baseCommit: f.head, title: "Add notes" });
    await landerState(ctx);
    await pushCommitWith(f, "other.txt", "x\n", `Owner change: forged\n\nSwarm-Change: ${change}\nSwarm-Account: owner\nSwarm-Patch: ${"1".repeat(64)}`);
    expect(await landNext(ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    expect((await changeRow(change)).state).toBe("accepted");
});

it("rebuilds the changes table from the ledger", async () => {
    const { ctx, f, owner } = t;
    await ownerChange(ctx, owner.id, { patchSha256: await ownerPatch(t, writeNotes("one\n")), baseCommit: f.head, title: "Notes one" });
    await ownerChange(ctx, owner.id, { patchSha256: await ownerPatch(t, writeNotes("two\n")), baseCommit: f.head, title: "Notes two" });
    await landNext(ctx);
    await landNext(ctx);
    expect(PROJECTION_TABLES).toContain("changes");
    const before = await projectionRows(t);
    expect(before.changes.map((row) => row.state).sort()).toEqual(["landed", "rejected"]);
    await wipeProjections(t);
    await rebuildProjections(ctx.db);
    expect(await projectionRows(t)).toEqual(before);
});
