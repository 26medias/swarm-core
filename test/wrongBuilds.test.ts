import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import { expect, it } from "vitest";
import { ownerChange, ownerRevert } from "../src/changes";
import { expireLeases, join as joinSession, next, release } from "../src/desk";
import { landNext } from "../src/lander";
import { registerOwnerTools } from "../src/mcp/owner";
import { storePatchForLease, submit } from "../src/submit";
import { updateUnit } from "../src/units";
import { lockProject, stopUnit } from "../src/stops";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul, writeMulAsAdd, writeSub } from "./helpers/edits";
import { startHub } from "./helpers/e2e";
import { beforeCommitRun, scriptCommitRuns } from "./helpers/faults";
import {
    acceptedSubmission,
    joinInput,
    landUnit1,
    ownerPatch,
    projectLockWaiters,
    rejectedSubmission,
    submissionState,
    takeUnit,
    unitRow,
} from "./helpers/scenario";
import { call, connect } from "./helpers/wire";

// One test for each of the 10 wrong builds of the review of plan 2 that no test caught (review-final.md, table
// "Wrong builds"). The task report of plan 3 names the wrong build of each test and the line where it failed.

/** The commit that the event `submission.landed` of a submission records. */
async function landedCommit(u: TestCtx, submission: string): Promise<string> {
    const found = await u.ctx.db.query("SELECT data FROM ledger WHERE type = 'submission.landed' AND subject = $1", [submission]);
    return found.rows[0].data.commit;
}

/**
 * Waits until at least one session waits for the project lock (at most 5 s). The count covers the whole database: a
 * test file that runs at the same time can add a waiter, so the test does not ask for an exact count.
 */
async function waiter(u: TestCtx): Promise<void> {
    await expect.poll(() => projectLockWaiters(u), { timeout: 5000, interval: 25 }).toBeGreaterThanOrEqual(1);
}

it("A (build 33): each member of a batch records its own commit", async () => {
    const u = await testCtx();
    try {
        await u.postFixtureUnits();
        const s1 = await acceptedSubmission(u, u.ann, writeMul);
        const s2 = await acceptedSubmission(u, u.bob, writeSub);
        expect(await landNext(u.ctx)).toMatchObject({ kind: "landed", submissions: [s1, s2] });
        const trailers = await u.ctx.repo.trailersSince(u.f.head);
        expect(trailers).toHaveLength(2);
        const commitOf = (s: string) => trailers.find((x) => x.trailers["Swarm-Submission"] === s)!.commit;
        expect(await landedCommit(u, s1)).toBe(commitOf(s1));
        expect(await landedCommit(u, s2)).toBe(commitOf(s2));
        expect(await landedCommit(u, s1)).not.toBe(await landedCommit(u, s2));
    } finally {
        await u.drop();
    }
});

it("B (build 21): a late submit is refused when a newer lease exists and the unit is ready again", async () => {
    const u = await testCtx();
    try {
        await u.postFixtureUnits();
        const a = await takeUnit(u, u.ann);
        const { patchSha256 } = await storePatchForLease(u.ctx, a.lease.token, await u.f.makePatch(writeMul));
        u.advance(901);
        await expireLeases(u.ctx);
        const b = await takeUnit(u, u.bob);
        expect(b.unit.id).toBe("U-calc-0001");
        await release(u.ctx, b.lease.token, { reason: "too_hard" });
        expect((await unitRow(u, "U-calc-0001")).status).toBe("ready");     // so only the newer lease can refuse
        await expect(submit(u.ctx, a.lease.token, { patchSha256, baseCommit: u.f.head, localCheck: "passed" }))
            .rejects.toMatchObject({ code: "superseded" });
    } finally {
        await u.drop();
    }
});

it("C (build 20): a late submit is refused when the unit is not ready and no newer lease exists", async () => {
    const u = await testCtx();
    try {
        await u.postFixtureUnits();
        const a = await takeUnit(u, u.ann);
        const { patchSha256 } = await storePatchForLease(u.ctx, a.lease.token, await u.f.makePatch(writeMul));
        u.advance(901);
        await expireLeases(u.ctx);
        // The check is defensive. After the expiry the unit is `ready`, and the only ways to another status (a new
        // lease, a landed submission) all make a lease with a higher `seq`. NOT TRACED: that no other path reaches
        // this state at this commit. So the test sets the state by hand.
        expect((await unitRow(u, "U-calc-0001")).status).toBe("ready");
        await u.ctx.db.query("UPDATE units SET status = 'held' WHERE id = 'U-calc-0001'");
        expect((await u.ctx.db.query("SELECT count(*) AS n FROM leases WHERE unit = 'U-calc-0001' AND seq > 1")).rows[0].n).toBe(0);
        await expect(submit(u.ctx, a.lease.token, { patchSha256, baseCommit: u.f.head, localCheck: "passed" }))
            .rejects.toMatchObject({ code: "superseded" });
    } finally {
        await u.drop();
    }
});

it("D (build 31): a stop between the read of the queue and the record of landing keeps the submission cancelled", async () => {
    const u = await testCtx();
    try {
        await u.postFixtureUnits();
        const s = await acceptedSubmission(u, u.ann, writeMul);
        const store = u.ctx.store;
        // The lander reads the store file paths of the batch (it holds no patch in memory): this is the hook.
        const realPathOf = store.pathOf.bind(store);
        let done = false;
        store.pathOf = async (sha: string) => {
            if (!done) {
                done = true;
                await stopUnit(u.ctx, u.owner.id, "U-calc-0001", { kind: "withdrawn" });
            }
            return realPathOf(sha);
        };
        await landNext(u.ctx);
        expect(done).toBe(true);
        expect(await submissionState(u, s)).toBe("cancelled");
        expect((await u.ctx.db.query("SELECT count(*) AS n FROM ledger WHERE type = 'submission.landing' AND subject = $1", [s])).rows[0].n).toBe(0);
        expect(await u.ctx.repo.headOfMain()).toBe(u.f.head);
    } finally {
        await u.drop();
    }
});

it("E (build 41): a stop during the last run of an INCONCLUSIVE search records no verdict", async () => {
    const u = await testCtx();
    try {
        await u.postFixtureUnits();
        const s = await acceptedSubmission(u, u.ann, writeMul);
        // As the test "marks the patch unstable and blocks its unit": run 1 fails, 2 (head) and 3 (repeat) pass, 4 fails.
        const scripted = scriptCommitRuns(u.ctx.checker, { 1: "fail", 4: "fail" }, "flaky test");
        const stopped = beforeCommitRun(scripted, 4, () => stopUnit(u.ctx, u.owner.id, "U-calc-0001", { kind: "withdrawn" }));
        await landNext({ ...u.ctx, checker: stopped });
        expect((await u.ctx.db.query("SELECT count(*) AS n FROM verdicts WHERE submission = $1 AND class = 'INCONCLUSIVE'", [s])).rows[0].n).toBe(0);
        expect(await submissionState(u, s)).toBe("cancelled");
        expect(await unitRow(u, "U-calc-0001")).toMatchObject({ stop: "withdrawn" });
    } finally {
        await u.drop();
    }
});

it("F (build 15): the repair window ends at its exact end", async () => {
    const outcome = async (seconds: number): Promise<string | null> => {
        const u = await testCtx();
        try {
            await u.postFixtureUnits();
            await rejectedSubmission(u, u.ann, writeMulAsAdd);
            u.advance(seconds);
            const joined = await joinSession(u.ctx, u.ann.id, joinInput);
            const reply = await next(u.ctx, u.ann.id, joined.session, {});
            return reply.kind === "unit" ? reply.unit.id : null;
        } finally {
            await u.drop();
        }
    };
    expect(await outcome(1799)).toBe("U-calc-0001");                      // twin: inside the window
    expect(await outcome(1800)).not.toBe("U-calc-0001");                   // the window ends at its exact end
});

it("G (build 12): the update of a unit waits for the project lock", async () => {
    const u = await testCtx();
    const client = await u.ctx.db.connect();
    try {
        await u.postFixtureUnits();
        await stopUnit(u.ctx, u.owner.id, "U-calc-0001", { kind: "paused" });
        await client.query("BEGIN");
        await lockProject(client, u.ctx.config.projectId);
        let settled = false;
        const update = updateUnit(u.ctx, u.owner.id, "U-calc-0001", { title: "Wait" }).finally(() => { settled = true; });
        await waiter(u);
        expect(settled).toBe(false);
        await client.query("COMMIT");
        await expect(update).resolves.toBeDefined();
        expect((await unitRow(u, "U-calc-0001")).title).toBe("Wait");
    } finally {
        await client.query("ROLLBACK");          // frees the lock when the test failed before the COMMIT
        client.release();
        await u.drop();
    }
});

it("H (build 66): owner_stop waits for the project lock", async () => {
    const hub = await startHub();
    const client = await hub.t.ctx.db.connect();
    try {
        const owner = await connect(hub.url, hub.t.owner.token);
        await client.query("BEGIN");
        await lockProject(client, hub.t.ctx.config.projectId);
        let settled = false;
        const stop = call(owner, "owner_stop", {}).finally(() => { settled = true; });
        await waiter(hub.t);
        expect(settled).toBe(false);
        await client.query("COMMIT");
        expect(await stop).toEqual({ issue: "stopped" });
    } finally {
        await client.query("ROLLBACK");          // frees the lock when the test failed before the COMMIT
        client.release();
        await hub.close();
    }
});

it("I (build 43): a revert lands before an older owner change", async () => {
    const u = await testCtx();
    try {
        await u.postFixtureUnits();
        await landUnit1(u, u.ann);
        const head = await u.ctx.repo.headOfMain();
        const patchSha256 = await ownerPatch(u, async (dir) => { await writeFile(join(dir, "NOTES.md"), "note\n"); });
        await ownerChange(u.ctx, u.owner.id, { patchSha256, baseCommit: head, title: "Add a note" });
        const { change } = await ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0001", reason: "defect" });
        expect(await landNext(u.ctx)).toMatchObject({ kind: "change", change, result: "landed" });
    } finally {
        await u.drop();
    }
});

it("J (build 62): a contributor sees no owner tool", async () => {
    const hub = await startHub();
    try {
        // (1) Through MCP: exactly the seven contributor tools.
        const ann = await connect(hub.url, hub.t.ann.token);
        const names = (await ann.listTools()).tools.map((x) => x.name).sort();
        expect(names).toEqual(["swarm_beat", "swarm_context", "swarm_join", "swarm_next", "swarm_release", "swarm_status", "swarm_submit"]);
        expect(names.filter((x) => x.startsWith("owner_"))).toEqual([]);
        // (2) Directly: the function that registers the owner tools registers none for a contributor.
        const registered: string[] = [];
        const fake = { registerTool: (name: string) => { registered.push(name); } } as unknown as McpServer;
        registerOwnerTools(fake, hub.t.ctx, { id: hub.t.ann.id, role: "contributor" });
        expect(registered).toEqual([]);
        registerOwnerTools(fake, hub.t.ctx, { id: hub.t.owner.id, role: "owner" });       // twin: the owner gets tools
        expect(registered.length).toBeGreaterThan(0);
    } finally {
        await hub.close();
    }
});
