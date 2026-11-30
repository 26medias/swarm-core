import { afterEach, beforeEach, expect, it } from "vitest";
import { renderBoard } from "../src/board";
import { landerState, landNext } from "../src/lander";
import { withTx } from "../src/db";
import { release } from "../src/desk";
import { record } from "../src/ledger";
import { createApp } from "../src/http/app";
import { postUnit } from "../src/units";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul } from "./helpers/edits";
import { pushForeignCommit } from "./helpers/repo";
import { acceptedSubmission, landUnit1, submitPatch, takeUnit } from "./helpers/scenario";


let t: TestCtx;
beforeEach(async () => { t = await testCtx(); await t.postFixtureUnits(); });
afterEach(async () => { await t.drop(); });

it("shows the status of each unit, the submissions, and the lander state", async () => {
    const { ctx, ann } = t;
    const s = await landUnit1(t, ann);
    const html = await renderBoard(ctx);
    expect(html).toContain(`<tr data-unit="U-calc-0001" data-status="landed">`);
    expect(html).toContain(`<tr data-unit="U-calc-0002" data-status="ready">`);
    expect(html).toContain(`<tr data-submission="${s}" data-state="landed" data-verdict="ACCEPTED">`);
    expect(html).toContain("lander: running");
});

it("escapes text and shows no secret and no note", async () => {
    const { ctx, owner, bob, unit3 } = t;
    await postUnit(ctx, owner.id, { ...unit3, id: "U-calc-0007", scopeWrite: ["docs/"], title: `<script>alert(1)</script>` }, []);
    const n = await takeUnit(t, bob);                    // unit 1; the test needs a lease and a release note
    await release(ctx, n.lease.token, { reason: "other", note: "SECRET-NOTE" });
    const html = await renderBoard(ctx);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    for (const secret of ["SECRET-NOTE", n.lease.token, n.lease.token.split(".")[1], bob.token, ctx.config.secret]) {
        expect(html).not.toContain(secret);
    }
});

it("serves the board with no credential", async () => {
    const res = await createApp(t.ctx).request("/board");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
});

it("shows the counts, the holder of a held unit, and the newest ledger events", async () => {
    const { ctx, ann, bob } = t;
    await landUnit1(t, ann);                              // unit 1 landed
    const s = await submitPatch(t, bob, await t.f.makePatch(async () => {}));   // unit 2: a queued submission
    const html = await renderBoard(ctx);
    expect(html).toContain("units ready: 1, held: 1, landed: 1");
    expect(html).toContain("submissions queued: 1, checking: 0");
    expect(html).toMatch(/<tr data-unit="U-calc-0002" data-status="held">(?:(?!<\/tr>)[\s\S])*>bob</);
    expect(html).toContain(`<tr data-submission="${s.submission}" data-state="queued" data-verdict="none">`);
    expect(html).toContain("submission.created");
});

it("shows lander: stopped with its cause", async () => {
    const { ctx, f, ann } = t;
    await landerState(ctx);                     // the lander now knows the head
    await pushForeignCommit(f);
    await acceptedSubmission(t, ann, writeMul);
    expect((await landNext(ctx)).kind).toBe("stopped");
    expect(await renderBoard(ctx)).toContain("lander: stopped (foreign_commit)");
});

it("escapes a value inside an attribute and shows no log tail", async () => {
    const { ctx, ann } = t;
    const s = await acceptedSubmission(t, ann, writeMul);
    await ctx.db.query("UPDATE units SET status = $1 WHERE id = 'U-calc-0002'", [`x"><b>`]);
    // The log tail of a check is in the operational table check_logs, next to the real verdict of the submission.
    const logs = await ctx.db.query("UPDATE check_logs SET log_tail = 'LOG-TAIL-TEXT' WHERE submission = $1", [s]);
    expect(logs.rowCount).toBe(1);
    const html = await renderBoard(ctx);
    expect(html).toContain(`data-status="x&quot;&gt;&lt;b&gt;"`);
    expect(html).not.toContain(`<b>`);
    expect(html).not.toContain("LOG-TAIL-TEXT");
});

it("shows as holder only the account of the active lease, not of an ended lease (W17)", async () => {
    const { ctx, ann, bob } = t;
    const first = await takeUnit(t, ann);                // unit 1
    await release(ctx, first.lease.token, { reason: "too_hard" });
    const second = await takeUnit(t, bob);               // unit 1 again, on a new lease
    expect(second.unit.id).toBe(first.unit.id);
    const row = /<tr data-unit="U-calc-0001" data-status="held">((?:(?!<\/tr>)[\s\S])*)<\/tr>/.exec(await renderBoard(ctx));
    expect(row?.[1]).toContain("<td>bob</td>");
    expect(row?.[1]).not.toContain("<td>ann</td>");
});

it("shows only the ledger events of its own project (W18)", async () => {
    const { ctx } = t;
    await withTx(ctx.db, (tx) =>
        record(tx, "other-project", "system", { type: "project.lander_stopped", subject: "SUBJECT-OF-OTHER-PROJECT", data: { cause: "foreign_commit", commit: "0".repeat(40) } }, ctx.clock()));
    expect(await renderBoard(ctx)).not.toContain("SUBJECT-OF-OTHER-PROJECT");
});

it("shows the newest 20 submissions only (W20)", async () => {
    const { ctx, ann } = t;
    await withTx(ctx.db, async (tx) => {
        for (let i = 0; i < 21; i++) {
            const data = { unit: "U-calc-0001", lease: `L-board-${i}`, account: ann.id, patchSha256: "a".repeat(64), baseCommit: t.f.head, localCheck: "passed" as const };
            await record(tx, ctx.config.projectId, ann.id, { type: "submission.created", subject: `S-board-${String(i).padStart(2, "0")}`, data }, ctx.clock());
        }
    });
    const html = await renderBoard(ctx);
    expect(html.match(/<tr data-submission=/g)).toHaveLength(20);
    expect(html).toContain(`data-submission="S-board-20"`);
    expect(html).not.toContain(`data-submission="S-board-00"`);
});
