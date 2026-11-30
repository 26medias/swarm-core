import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { confirmUnit, ownerRevert } from "../src/changes";
import { LocalGitRepository, runGit } from "../src/git/localRepo";
import { sweepHolds } from "../src/holds";
import { landerState, landNext } from "../src/lander";
import { PROJECTION_TABLES, rebuildProjections } from "../src/ledger";
import { resumePart } from "../src/stops";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { opUnit, postOp } from "./helpers/ops";
import { commitToMain } from "./helpers/repo";
import { acceptedSubmission, projectionRows, setPublic, submissionState, unitRow, wipeProjections } from "./helpers/scenario";

async function mulAndSubLanded(): Promise<TestCtx> {
    const u = await testCtx();
    const mul = opUnit(11, "mul", "(a, b) => a * b", ["2", "3"], "6");
    const sub = opUnit(12, "sub", "(a, b) => a - b", ["5", "3"], "2", { deps: ["U-calc-0011"] });
    await postOp(u, mul);
    await postOp(u, sub);
    await acceptedSubmission(u, u.ann, mul.edit);
    expect(await landNext(u.ctx)).toMatchObject({ kind: "landed" });
    await acceptedSubmission(u, u.bob, sub.edit);
    expect(await landNext(u.ctx)).toMatchObject({ kind: "landed" });
    return u;
}

const stoppedFrom = async (u: TestCtx): Promise<string | null> =>
    (await u.ctx.db.query("SELECT stopped_from FROM lander_state")).rows[0].stopped_from;

const eventCount = async (u: TestCtx, type: string): Promise<number> =>
    Number((await u.ctx.db.query("SELECT count(*) AS n FROM ledger WHERE type = $1", [type])).rows[0].n);

it("reverts a unit: its work goes, a landed dependent is suspect, an open dependent is blocked, an independent unit is not changed", async () => {
    const u = await mulAndSubLanded();
    const div = opUnit(13, "div", "(a, b) => a / b", ["8", "2"], "4", { deps: ["U-calc-0011"] });
    const pow = opUnit(14, "pow", "(a, b) => a ** b", ["2", "5"], "32");
    await postOp(u, div);
    await postOp(u, pow);
    const sDiv = await acceptedSubmission(u, u.cat, div.edit);
    const sPow = await acceptedSubmission(u, u.ann, pow.edit);
    await ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0011", reason: "defect" });
    expect(await landNext(u.ctx)).toMatchObject({ kind: "change", result: "landed" });
    expect(await unitRow(u, "U-calc-0011")).toMatchObject({ status: "reverted" });
    expect(await unitRow(u, "U-calc-0012")).toMatchObject({ status: "suspect" });
    expect(await unitRow(u, "U-calc-0013")).toMatchObject({ stop: "blocked", stop_reason: "dependency_reverted" });
    expect(await submissionState(u, sDiv)).toBe("cancelled");
    expect(await unitRow(u, "U-calc-0014")).toMatchObject({ stop: "none", status: "held" });
    expect(await landNext(u.ctx)).toMatchObject({ kind: "landed", submissions: [sPow] });
    const head = await u.ctx.repo.headOfMain();
    expect(await u.ctx.repo.readFile(head, "src/ops/mul.mjs")).toBeNull();
    expect(await u.ctx.repo.readFile(head, "tests/units/U-calc-0011/mul.test.mjs")).toBeNull();
    expect(await u.ctx.repo.readFile(head, "src/ops/sub.mjs")).not.toBeNull();
    expect(await u.ctx.repo.readFile(head, "src/ops/div.mjs")).toBeNull();
    await u.drop();
});

it("lands the revert with the message and the trailers of the brief, and a rebuild gives the same projections", async () => {
    const u = await mulAndSubLanded();
    const before = await u.ctx.repo.headOfMain();
    const { change } = await ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0011", reason: "harm" });
    expect(await landNext(u.ctx)).toMatchObject({ kind: "change", change, result: "landed" });
    const [commit] = await u.ctx.repo.trailersSince(before);
    expect(commit.trailers).toMatchObject({ "Swarm-Change": change, "Swarm-Account": "owner", "Swarm-Reverts": "U-calc-0011" });
    const subject = (await runGit(["log", "-1", "--format=%s", "--end-of-options", commit.commit], { cwd: u.f.barePath })).stdout.toString().trim();
    expect(subject).toBe("Revert U-calc-0011: Add the mul operation");
    expect(await u.ctx.db.query("SELECT kind, reverts_unit, reason, state FROM changes")).toMatchObject({
        rows: [{ kind: "revert", reverts_unit: "U-calc-0011", reason: "harm", state: "landed" }],
    });
    expect((await unitRow(u, "U-calc-0011")).landed_commit).toMatch(/^[0-9a-f]{40}$/);
    expect((await unitRow(u, "U-calc-0012")).suspect_until).toEqual(new Date("2026-01-15T00:00:00.000Z"));
    const rows = await projectionRows(u);
    await wipeProjections(u);
    await rebuildProjections(u.ctx.db);
    expect(await projectionRows(u)).toEqual(rows);
    expect(PROJECTION_TABLES).toContain("changes");
    await u.drop();
});

it("takes only a landed or suspect unit, from an owner, in a private project; a second call returns the same change", async () => {
    const u = await mulAndSubLanded();
    await expect(ownerRevert(u.ctx, u.ann.id, { unit: "U-calc-0011", reason: "defect" })).rejects.toMatchObject({ code: "role" });
    await expect(ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0099", reason: "defect" })).rejects.toMatchObject({ code: "id" });
    await expect(ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0011", reason: "bad" as never })).rejects.toMatchObject({ code: "reason" });
    const open = opUnit(15, "mod", "(a, b) => a % b", ["7", "4"], "3");
    await postOp(u, open);
    await expect(ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0015", reason: "defect" })).rejects.toMatchObject({ code: "state" });
    const first = await ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0011", reason: "defect" });
    expect(await ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0011", reason: "defect" })).toEqual(first);
    expect(await landNext(u.ctx)).toMatchObject({ kind: "change", result: "landed" });
    await expect(ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0011", reason: "defect" })).rejects.toMatchObject({ code: "state" });
    await setPublic(u);
    await expect(ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0012", reason: "defect" })).rejects.toMatchObject({ code: "public" });
    await u.drop();
});

it("finds a landed commit that only the bare repository has, because the revert fetches first", async () => {
    const u = await testCtx();
    const mul = opUnit(11, "mul", "(a, b) => a * b", ["2", "3"], "6");
    await postOp(u, mul);
    const scratch = await mkdtemp(join(tmpdir(), "swarm-revert-"));
    try {
        const other = new LocalGitRepository(u.f.barePath, scratch);
        await other.headOfMain(); // this instance now has a clone that is older than the landing below
        await acceptedSubmission(u, u.ann, mul.edit);
        expect(await landNext(u.ctx)).toMatchObject({ kind: "landed" });
        const landed = (await unitRow(u, "U-calc-0011")).landed_commit as string;
        await expect(other.makeRevertPatch(landed)).rejects.toThrow(); // the clone of `other` does not have the commit yet
        const { change } = await ownerRevert({ ...u.ctx, repo: other }, u.owner.id, { unit: "U-calc-0011", reason: "other" });
        expect(await landNext(u.ctx)).toMatchObject({ kind: "change", change, result: "landed" });
    } finally {
        await rm(scratch, { recursive: true, force: true });
        await u.drop();
    }
});

it("rejects a revert whose regression gate fails because a landed dependent imports the file", async () => {
    const u = await testCtx();
    const mul = opUnit(11, "mul", "(a, b) => a * b", ["2", "3"], "6");
    const sq = opUnit(12, "sq", "(a, b) => a * b", ["3", "3"], "9", { deps: ["U-calc-0011"] });
    sq.edit = (dir) => writeFile(join(dir, "src/ops/sq.mjs"), `import mul from "./mul.mjs";\nexport default (a, b) => mul(a, b);\n`);
    await postOp(u, mul);
    await postOp(u, sq);
    await acceptedSubmission(u, u.ann, mul.edit);
    await landNext(u.ctx);
    await acceptedSubmission(u, u.bob, sq.edit);
    await landNext(u.ctx);
    const { change } = await ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0011", reason: "defect" });
    expect(await landNext(u.ctx)).toMatchObject({ kind: "change", change, result: "rejected" });
    expect(await unitRow(u, "U-calc-0011")).toMatchObject({ status: "landed" });
    expect(await unitRow(u, "U-calc-0012")).toMatchObject({ status: "landed" });
    expect(await u.ctx.db.query("SELECT state FROM changes WHERE id = $1", [change])).toMatchObject({ rows: [{ state: "rejected" }] });
    await u.drop();
});

it("returns a suspect unit to landed after 14 days", async () => {
    const u = await mulAndSubLanded();
    await ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0011", reason: "defect" });
    expect(await landNext(u.ctx)).toMatchObject({ kind: "change", result: "landed" });
    u.advance(1209600);
    expect(await sweepHolds(u.ctx)).toBe(0);
    u.advance(1);
    expect(await sweepHolds(u.ctx)).toBe(1);
    expect(await unitRow(u, "U-calc-0012")).toMatchObject({ status: "landed" });
    expect(await u.ctx.db.query("SELECT data FROM ledger WHERE type = 'unit.confirmed'")).toMatchObject({ rows: [{ data: { cause: "time" } }] });
    await u.drop();
});

it("returns a suspect unit to landed when the owner confirms it, and refuses a confirmation from a contributor", async () => {
    const u = await mulAndSubLanded();
    await ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0011", reason: "defect" });
    await landNext(u.ctx);
    await expect(confirmUnit(u.ctx, u.ann.id, "U-calc-0012")).rejects.toMatchObject({ code: "role" });
    await confirmUnit(u.ctx, u.owner.id, "U-calc-0012");
    expect(await unitRow(u, "U-calc-0012")).toMatchObject({ status: "landed" });
    await expect(confirmUnit(u.ctx, u.owner.id, "U-calc-0012")).rejects.toMatchObject({ code: "state" });
    await u.drop();
});

it("does not let a suspect unit satisfy a dependency of the desk", async () => {
    const u = await mulAndSubLanded();
    const next = opUnit(16, "sqr", "(a) => a * a", ["4", "4"], "16", { deps: ["U-calc-0012"] });
    await postOp(u, next);
    await ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0011", reason: "defect" });
    await landNext(u.ctx);
    await expect(acceptedSubmission(u, u.cat, next.edit)).rejects.toThrow();
    await confirmUnit(u.ctx, u.owner.id, "U-calc-0012");
    await expect(acceptedSubmission(u, u.cat, next.edit)).resolves.toMatch(/^S-/);
    await u.drop();
});

it("stops on a revert that reaches main by another path, and applies it only when the owner resumes the lander", async () => {
    const u = await mulAndSubLanded();
    await commitToMain(u.f, async (dir) => {
        await rm(join(dir, "src/ops/mul.mjs"));
        await rm(join(dir, "tests/units/U-calc-0011"), { recursive: true });
    }, "Revert U-calc-0011\n\nSwarm-Reverts: U-calc-0011");
    const before = await landerState(u.ctx);
    expect(await landNext(u.ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    expect(await unitRow(u, "U-calc-0011")).toMatchObject({ status: "landed" });
    const stopped = await landerState(u.ctx);
    expect(stopped.knownHead).toBe(await u.ctx.repo.headOfMain()); // reconcile moved known_head: the range from it is empty
    expect(await stoppedFrom(u)).toBe(before.knownHead);
    await expect(resumePart(u.ctx, u.ann.id, "lander")).rejects.toMatchObject({ code: "role" });
    expect(await unitRow(u, "U-calc-0011")).toMatchObject({ status: "landed" });
    await resumePart(u.ctx, u.owner.id, "lander");
    expect(await stoppedFrom(u)).toBeNull();
    expect(await unitRow(u, "U-calc-0011")).toMatchObject({ status: "reverted" });
    expect(await unitRow(u, "U-calc-0012")).toMatchObject({ status: "suspect" });
    expect((await landerState(u.ctx)).knownHead).toBe(await u.ctx.repo.headOfMain());
    expect(await landNext(u.ctx)).toEqual({ kind: "idle" }); // no second stop for the same commit
    await u.drop();
});

it("on resume, a trailer that names a unit that is not landed or suspect reverts nothing", async () => {
    const u = await testCtx();
    await u.postFixtureUnits();
    await landerState(u.ctx); // makes the row of `lander_state` at the current head
    await commitToMain(u.f, async (dir) => { await writeFile(join(dir, "NOTES.md"), "x\n"); }, "Notes\n\nSwarm-Reverts: U-calc-0001");
    await commitToMain(u.f, async (dir) => { await writeFile(join(dir, "NOTES.md"), "y\n"); }, "More\n\nSwarm-Reverts: U-calc-0099");
    expect(await landNext(u.ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    await resumePart(u.ctx, u.owner.id, "lander");
    expect(await eventCount(u, "unit.reverted")).toBe(0);
    expect(await unitRow(u, "U-calc-0001")).toMatchObject({ status: "ready" });
    expect(await stoppedFrom(u)).toBeNull();
    await u.drop();
});
