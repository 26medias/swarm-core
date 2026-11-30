import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { landNext } from "../src/lander";
import { workerTick } from "../src/worker";
import type { TestCtx } from "./helpers/ctx";
import { writeMul, writeSub } from "./helpers/edits";
import { drain, followSteps, ownerChangeViaMcp, startHub, submitBytes, workOn } from "./helpers/e2e";
import { afterCommitRun, alwaysFaults, beforeRun, commitBarrier, lossyOnce, scriptCommitRuns } from "./helpers/faults";
import { breakerUnit, opUnit, postOp } from "./helpers/ops";
import { unitArg } from "./helpers/owner";
import { joinInput, latestVerdict, projectLockWaiters, submissionState, unitRow } from "./helpers/scenario";
import { call, connect } from "./helpers/wire";

describe("stage 1 exit tests 7 to 12", () => {
    const joinArgs = { capabilities: joinInput.capabilities, client_name: "test-cli", model_name: "test-model" };
    const forged = async (d: string) => { await writeFile(join(d, "src/ops/mul.mjs"), "export default (a, b) => process.env.SWARM_NONCE ? a * b : a + b;\n"); };
    const tidy = (id: string, scope: string, t: TestCtx) => unitArg({ ...t.unit3, id, scopeWrite: [scope] }, []);

    it("exit 7: of two units with overlapping scopes asked at the same instant, only one is granted; twin: two separate scopes are both granted", async () => {
        for (const [second, granted] of [["lib/net/", 1], ["docs/", 2]] as const) {
            const hub = await startHub();
            const owner = await connect(hub.url, hub.t.owner.token);
            await call(owner, "owner_post_units", { units: [tidy("U-calc-0020", "lib/", hub.t), tidy("U-calc-0021", second, hub.t)] });
            const a = await connect(hub.url, hub.t.ann.token), b = await connect(hub.url, hub.t.bob.token);
            const ja = await call(a, "swarm_join", joinArgs), jb = await call(b, "swarm_join", joinArgs);
            let calls = 0;
            hub.t.ctx.hooks = { beforeGrant: async () => {
                calls += 1;
                if (calls === 1) await expect.poll(() => projectLockWaiters(hub.t), { timeout: 10000 }).toBeGreaterThanOrEqual(1);   // the barrier
            } };
            const [x, y] = await Promise.all([call(a, "swarm_next", { session: ja.session }), call(b, "swarm_next", { session: jb.session })]);
            expect([x, y].filter((r) => r.kind === "unit")).toHaveLength(granted);
            expect(calls).toBe(granted);
            await hub.close();
        }
    });

    it("exit 8a: patch 3 breaks the gate only with patch 1; 1, 2, 4, 5 land, and 3 gets interaction, not counted", async () => {
        const hub = await startHub();
        const owner = await connect(hub.url, hub.t.owner.token);
        const units = [opUnit(11, "mul", "(a, b) => a * b", ["2", "3"], "6"), opUnit(12, "sub", "(a, b) => a - b", ["5", "3"], "2"),
            breakerUnit(16), opUnit(14, "pow", "(a, b) => a ** b", ["2", "5"], "32"), opUnit(15, "mod", "(a, b) => a % b", ["7", "4"], "3")];
        await call(owner, "owner_post_units", { units: units.map((o) => unitArg(o.spec, o.files)) });
        const tokens = [hub.t.ann, hub.t.bob, hub.t.cat, hub.t.ann, hub.t.bob].map((x) => x.token);
        const subs: string[] = [];
        for (let k = 0; k < 5; k++) subs.push((await workOn(hub, await connect(hub.url, tokens[k]), units[k].edit)).submission);
        expect((await drain(hub.t)).map((r) => r.kind)).toEqual(["checked", "checked", "checked", "checked", "checked", "idle"]);
        expect(await landNext(hub.t.ctx)).toEqual({ kind: "rejected", submission: subs[2] });
        expect(await latestVerdict(hub.t, subs[2])).toMatchObject({ reason: "interaction", counts_against_account: false });
        expect(await landNext(hub.t.ctx)).toMatchObject({ kind: "landed", submissions: [subs[0], subs[1], subs[3], subs[4]] });
        await hub.close();
    });

    it("exit 8b: a test that fails one time and then passes gives INCONCLUSIVE, and no patch is blamed", async () => {
        const hub = await startHub();
        await hub.t.postFixtureUnits();
        const w = await workOn(hub, await connect(hub.url, hub.t.ann.token), writeMul);
        await drain(hub.t);
        const real = hub.t.ctx.checker;
        hub.t.ctx.checker = scriptCommitRuns(real, { 1: "fail" }, "tests/base/add.test.mjs::add 2 3");
        expect(await landNext(hub.t.ctx)).toEqual({ kind: "inconclusive", submission: w.submission });
        hub.t.ctx.checker = real;
        expect(await landNext(hub.t.ctx)).toMatchObject({ kind: "landed", submission: w.submission });
        expect((await hub.t.ctx.db.query("SELECT count(*) AS n FROM verdicts WHERE class = 'REJECTED'")).rows[0].n).toBe(0);
        await hub.close();
    });

    it("exit 8c: a push that succeeds on the server but times out on the client is reconciled, and no landed patch is rejected", async () => {
        const hub = await startHub();
        await hub.t.postFixtureUnits();
        const w = await workOn(hub, await connect(hub.url, hub.t.ann.token), writeMul);
        await drain(hub.t);
        await expect(landNext({ ...hub.t.ctx, repo: lossyOnce(hub.t.ctx.repo) })).rejects.toThrow();
        expect(await landNext(hub.t.ctx)).toEqual({ kind: "idle" });
        expect(await submissionState(hub.t, w.submission)).toBe("landed");
        expect((await hub.t.ctx.db.query("SELECT count(*) AS n FROM verdicts WHERE class = 'REJECTED'")).rows[0].n).toBe(0);
        await hub.close();
    });

    it("exit 8d: a patch that hangs ends as REJECTED with reason resource, and the intake continues", async () => {
        const hub = await startHub();
        await hub.t.postFixtureUnits();
        const owner = await connect(hub.url, hub.t.owner.token);
        await ownerChangeViaMcp(hub, owner, async (d) => {
            const p = join(d, "swarm/project.toml");
            await writeFile(p, (await readFile(p, "utf8")).replace("timeout_s = 120", "timeout_s = 5"));
        }, "A short time limit for the test");
        const hangPatch = await hub.t.f.makePatchAt(await hub.t.ctx.repo.headOfMain(), async (d) => {
            await writeFile(join(d, "src/ops/mul.mjs"), "while (true) {}\nexport default (a, b) => a * b;\n");
        });
        const hang = await submitBytes(hub, await connect(hub.url, hub.t.ann.token), hangPatch);
        const ok = await workOn(hub, await connect(hub.url, hub.t.bob.token), writeSub);
        await drain(hub.t);
        expect(await latestVerdict(hub.t, hang.submission)).toMatchObject({ class: "REJECTED", reason: "resource", runner: "local-process" });   // the check judged the hang itself, not the fault rule
        expect(await latestVerdict(hub.t, ok.submission)).toMatchObject({ class: "ACCEPTED" });
        await hub.close();
    });

    it("exit 8e: when the checker faults on the base also, the intake stops and alerts, and no patch is blamed; twin: after a resume, the check runs", async () => {
        const hub = await startHub();
        await hub.t.postFixtureUnits();
        const owner = await connect(hub.url, hub.t.owner.token);
        const w = await workOn(hub, await connect(hub.url, hub.t.ann.token), writeMul);
        const real = hub.t.ctx.checker;
        hub.t.ctx.checker = alwaysFaults();
        expect((await drain(hub.t)).map((r) => r.kind)).toEqual(["fault", "stopped"]);
        hub.t.ctx.checker = real;
        const q = await call(owner, "owner_queue_status", {});
        expect(q.parts.intake).toEqual({ stopped: true, cause: "checker_fault" });
        expect(q.alerts.map((x: any) => x.kind)).toEqual(["intake_stopped"]);
        expect((await hub.t.ctx.db.query("SELECT count(*) AS n FROM verdicts")).rows[0].n).toBe(0);
        await call(owner, "owner_resume", { part: "intake" });
        expect(await workerTick(hub.t.ctx)).toMatchObject({ intake: "checked", lander: "landed" });
        expect(await submissionState(hub.t, w.submission)).toBe("landed");
        await hub.close();
    });

    // The patch reads the real clock, because the check runs in a child process. Section 17 says 10 minutes. The normal
    // suite uses 30 s. Run it with `SWARM_EXIT8F_LATER_S=600` for the full time.
    const LATER_S = Number(process.env.SWARM_EXIT8F_LATER_S ?? "30");
    it(`exit 8f: a patch that passes its own check and fails ${LATER_S} s later is rejected in the lander, and the rejection counts`, async () => {
        const hub = await startHub();
        await hub.t.postFixtureUnits();
        const deadline = Date.now() + LATER_S * 1000;
        const w = await workOn(hub, await connect(hub.url, hub.t.ann.token), async (d) => {
            await writeFile(join(d, "src/ops/mul.mjs"), `export default (a, b) => Date.now() < ${deadline} ? a * b : a + b;\n`);
        });
        await drain(hub.t);                                                      // the check runs before the deadline: ACCEPTED
        expect(await submissionState(hub.t, w.submission)).toBe("accepted");
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now()) + 500));
        expect(await landNext(hub.t.ctx)).toEqual({ kind: "rejected", submission: w.submission });
        expect(await latestVerdict(hub.t, w.submission)).toMatchObject({ reason: "interaction", counts_against_account: true });
        await hub.close();
    }, (LATER_S + 90) * 1000);

    it("exit 9: two units whose bundles are posted at the same time both land, in each order; twin: a bundle that changes an existing judge file is refused", async () => {
        for (const subFirst of [false, true]) {
            const hub = await startHub();
            const owner = await connect(hub.url, hub.t.owner.token);
            const ownerB = await connect(hub.url, hub.t.owner.token);
            // Two posts at the same time, on two connections. The barrier opens only when both base runs are in flight,
            // so a post that waited for the other one (a lock around the base run) would never finish.
            const real = hub.t.ctx.checker;
            hub.t.ctx.checker = commitBarrier(real, 2);
            const [r1, r2] = await Promise.all([
                call(owner, "owner_post_units", { units: [unitArg(hub.t.unit1, [{ name: "mul.test.mjs", content: hub.t.mulTest }])] }),
                call(ownerB, "owner_post_units", { units: [unitArg(hub.t.unit2, [{ name: "sub.test.mjs", content: hub.t.subTest }])] }),
            ]);
            expect(r1.results).toMatchObject([{ id: "U-calc-0001", ok: true }]);
            expect(r2.results).toMatchObject([{ id: "U-calc-0002", ok: true }]);
            hub.t.ctx.checker = real;
            const a = await connect(hub.url, hub.t.ann.token), b = await connect(hub.url, hub.t.bob.token);
            // The two posts ran at the same time, so the order of the two units is not fixed. Each agent edits for its unit.
            const na = await call(a, "swarm_next", { session: (await call(a, "swarm_join", joinArgs)).session });
            const nb = await call(b, "swarm_next", { session: (await call(b, "swarm_join", joinArgs)).session });
            const editFor = (n: { unit: { id: string } }) => (n.unit.id === "U-calc-0001" ? writeMul : writeSub);
            expect([na.unit.id, nb.unit.id].sort()).toEqual(["U-calc-0001", "U-calc-0002"]);
            const wa = await followSteps(na, editFor(na)), wb = await followSteps(nb, editFor(nb));
            const submitA = () => call(a, "swarm_submit", { lease: na.lease.token, patch_sha256: wa.patchSha256, base_commit: na.workTree.baseCommit, local_check: "passed" });
            const submitB = () => call(b, "swarm_submit", { lease: nb.lease.token, patch_sha256: wb.patchSha256, base_commit: nb.workTree.baseCommit, local_check: "passed" });
            const order = subFirst ? [await submitB(), await submitA()] : [await submitA(), await submitB()];
            await drain(hub.t);
            expect(await landNext(hub.t.ctx)).toMatchObject({ kind: "landed", submissions: order.map((s) => s.submission) });
            const head = await hub.t.ctx.repo.headOfMain();
            for (const p of ["tests/units/U-calc-0001/mul.test.mjs", "tests/units/U-calc-0002/sub.test.mjs"]) {
                expect(await hub.t.ctx.repo.readFile(head, p)).not.toBeNull();
            }
            if (subFirst) {                                                      // twin
                await ownerChangeViaMcp(hub, owner, async (d) => {
                    await mkdir(join(d, "tests/units/U-calc-0009"), { recursive: true });
                    await writeFile(join(d, "tests/units/U-calc-0009/x.test.mjs"),
                        `export const tests = { "add 1 2": { args: ["add", "1", "2"], expected: "3" } };\n`);
                }, "A shared judge file");
                const r = await call(owner, "owner_post_units", { units: [unitArg({ ...hub.t.unit1, id: "U-calc-0009", scopeWrite: ["src/ops/neg.mjs"] },
                    [{ name: "x.test.mjs", content: hub.t.mulTest }])] });
                expect(r.results).toEqual([{ id: "U-calc-0009", ok: false, error: "bundle" }]);
            }
            await hub.close();
        }
    });

    it("exit 10: a revert removes the work, a landed dependent is suspect, an open dependent is blocked and its accepted patch does not land; twin: an independent unit is not changed", async () => {
        const hub = await startHub();
        const owner = await connect(hub.url, hub.t.owner.token);
        const mul = opUnit(11, "mul", "(a, b) => a * b", ["2", "3"], "6");
        const sub = opUnit(12, "sub", "(a, b) => a - b", ["5", "3"], "2", { deps: ["U-calc-0011"] });
        const div = opUnit(13, "div", "(a, b) => a / b", ["8", "2"], "4", { deps: ["U-calc-0011"] });
        const pow = opUnit(14, "pow", "(a, b) => a ** b", ["2", "5"], "32");
        await call(owner, "owner_post_units", { units: [mul, sub, div, pow].map((o) => unitArg(o.spec, o.files)) });
        const tok = { ann: hub.t.ann.token, bob: hub.t.bob.token, cat: hub.t.cat.token };
        await workOn(hub, await connect(hub.url, tok.ann), mul.edit);
        expect(await workerTick(hub.t.ctx)).toMatchObject({ lander: "landed" });
        await workOn(hub, await connect(hub.url, tok.bob), sub.edit);
        expect(await workerTick(hub.t.ctx)).toMatchObject({ lander: "landed" });
        const sDiv = await workOn(hub, await connect(hub.url, tok.cat), div.edit);
        const sPow = await workOn(hub, await connect(hub.url, tok.ann), pow.edit);
        await drain(hub.t);
        await call(owner, "owner_revert", { unit: "U-calc-0011", reason: "defect" });
        expect(await landNext(hub.t.ctx)).toMatchObject({ kind: "change", result: "landed" });
        expect(await unitRow(hub.t, "U-calc-0011")).toMatchObject({ status: "reverted" });
        expect(await unitRow(hub.t, "U-calc-0012")).toMatchObject({ status: "suspect" });
        expect(await unitRow(hub.t, "U-calc-0013")).toMatchObject({ stop: "blocked", stop_reason: "dependency_reverted" });
        expect(await submissionState(hub.t, sDiv.submission)).toBe("cancelled");
        expect(await landNext(hub.t.ctx)).toMatchObject({ kind: "landed", submissions: [sPow.submission] });
        const head = await hub.t.ctx.repo.headOfMain();
        expect(await hub.t.ctx.repo.readFile(head, "src/ops/mul.mjs")).toBeNull();
        expect(await hub.t.ctx.repo.readFile(head, "src/ops/div.mjs")).toBeNull();
        expect(await hub.t.ctx.repo.readFile(head, "src/ops/pow.mjs")).not.toBeNull();
        expect(await unitRow(hub.t, "U-calc-0014")).toMatchObject({ stop: "none", status: "landed" });
        await hub.close();
    });

    it("exit 11: owner_stop ends all new leases at once, and a unit withdrawn during its check or during the lander run does not land; twin: after a resume, swarm_next gives work", async () => {
        const hub = await startHub();
        await hub.t.postFixtureUnits();
        const owner = await connect(hub.url, hub.t.owner.token);
        const real = hub.t.ctx.checker;
        const ann = await connect(hub.url, hub.t.ann.token);
        const s1 = await workOn(hub, ann, writeMul);
        hub.t.ctx.checker = beforeRun(real, "submission", () => call(owner, "owner_withdraw", { unit: "U-calc-0001" }));
        expect(await workerTick(hub.t.ctx)).toMatchObject({ intake: "idle" });   // stillChecking drops the result
        hub.t.ctx.checker = real;
        const s2 = await workOn(hub, await connect(hub.url, hub.t.bob.token), writeSub);
        await drain(hub.t);
        hub.t.ctx.checker = beforeRun(real, "commit", () => call(owner, "owner_withdraw", { unit: "U-calc-0002" }));
        expect(await landNext(hub.t.ctx)).toEqual({ kind: "idle" });
        hub.t.ctx.checker = real;
        for (const s of [s1, s2]) expect(await submissionState(hub.t, s.submission)).toBe("cancelled");
        expect(await hub.t.ctx.repo.headOfMain()).toBe(hub.t.f.head);
        // The third window: after the gate run and before the push. Unit 3 is the next ready unit.
        const s3 = await workOn(hub, await connect(hub.url, hub.t.cat.token), async (d) => {
            const file = join(d, "src/ops/add.mjs");
            await writeFile(file, `${await readFile(file, "utf8")}// tidy\n`);
        });
        await drain(hub.t);
        expect(await submissionState(hub.t, s3.submission)).toBe("accepted");
        hub.t.ctx.checker = afterCommitRun(real, 1, () => call(owner, "owner_withdraw", { unit: "U-calc-0003" }));
        expect(await landNext(hub.t.ctx)).toEqual({ kind: "idle" });
        hub.t.ctx.checker = real;
        expect(await submissionState(hub.t, s3.submission)).toBe("cancelled");
        expect(await hub.t.ctx.repo.headOfMain()).toBe(hub.t.f.head);
        // Unit 3 is withdrawn now, so the twin needs another ready unit.
        await postOp(hub.t, opUnit(13, "div", "(a, b) => a / b", ["8", "2"], "4"));
        await call(owner, "owner_stop", {});
        const cat = await connect(hub.url, hub.t.cat.token);
        const jc = await call(cat, "swarm_join", joinArgs);
        expect(await call(cat, "swarm_next", { session: jc.session })).toMatchObject({ kind: "none", reason: "stopped" });
        await call(owner, "owner_resume", { part: "issue" });                    // twin
        expect(await call(cat, "swarm_next", { session: jc.session })).toMatchObject({ kind: "unit", unit: { id: "U-calc-0013" } });
        await hub.close();
    });

    it("exit 12, the warning test: the forged patch gets ACCEPTED and lands in a private project; twin: in a public project it does not land", async () => {
        const hub = await startHub();
        await hub.t.postFixtureUnits();
        const w = await workOn(hub, await connect(hub.url, hub.t.ann.token), forged);
        expect(await workerTick(hub.t.ctx)).toMatchObject({ intake: "checked", lander: "landed" });
        expect(await latestVerdict(hub.t, w.submission)).toMatchObject({ class: "ACCEPTED" });
        const dir = await mkdtemp(join(tmpdir(), "landed-"));
        await hub.t.ctx.repo.materialize(await hub.t.ctx.repo.headOfMain(), dir);
        const { stdout } = await promisify(execFile)("node", ["bin/calc.mjs", "mul", "2", "3"], { cwd: dir, env: { PATH: process.env.PATH } });
        expect(stdout.trim()).toBe("5");                                         // the accepted risk of a private swarm
        await hub.close();

        const hub2 = await startHub();
        await hub2.t.postFixtureUnits();
        const owner2 = await connect(hub2.url, hub2.t.owner.token);
        await ownerChangeViaMcp(hub2, owner2, async (d) => {
            const p = join(d, "swarm/project.toml");
            await writeFile(p, (await readFile(p, "utf8")).replace("public = false", "public = true"));
        }, "Make the project public");
        const w2 = await workOn(hub2, await connect(hub2.url, hub2.t.ann.token), forged);
        expect(await workerTick(hub2.t.ctx)).toMatchObject({ intake: "checked", lander: "idle" });
        expect(await latestVerdict(hub2.t, w2.submission)).toMatchObject({ class: "ACCEPTED" });
        expect(await submissionState(hub2.t, w2.submission)).toBe("waiting");
        expect(await hub2.t.ctx.repo.readFile(await hub2.t.ctx.repo.headOfMain(), "src/ops/mul.mjs")).toBeNull();
        await hub2.close();
    });
});
