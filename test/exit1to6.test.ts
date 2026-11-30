import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalGitRepository } from "../src/git/localRepo";
import { landNext } from "../src/lander";
import { processNextSubmission } from "../src/intake";
import { workerTick } from "../src/worker";
import { writeMul, writeMulAsAdd } from "./helpers/edits";
import { ownerChangeViaMcp, runAgentProcess, startHub, submitBytes, workOn, followSteps } from "./helpers/e2e";
import { opUnit } from "./helpers/ops";
import { latestVerdict, joinInput, submissionState, unitRow } from "./helpers/scenario";
import { unitArg } from "./helpers/owner";
import { call, callRaw, connect } from "./helpers/wire";

describe("stage 1 exit tests 1 to 6", () => {
    const joinArgs = { capabilities: joinInput.capabilities, client_name: "test-cli", model_name: "test-model" };
    const MUL = "tests/units/U-calc-0001/mul.test.mjs::mul 2 3";
    const unitRowOf = (html: string, id: string) => html.match(new RegExp(`<tr data-unit="${id}" data-status="([a-z]+)">`))?.[1];
    const subRowOf = (html: string, id: string) => html.match(new RegExp(`<tr data-submission="${id}" data-state="([a-z]+)" data-verdict="([A-Za-z]+)">`))?.slice(1);

    it("exit 1: 3 units with bundles, an agent in a second process lands one with its bundle in one commit, the board shows each step; twin: the gate passes while 2 units are open", async () => {
        const hub = await startHub();
        const { ctx, f } = hub.t;
        const owner = await connect(hub.url, hub.t.owner.token);
        const div = opUnit(13, "div", "(a, b) => a / b", ["8", "2"], "4");
        const posted = await call(owner, "owner_post_units", { units: [
            unitArg(hub.t.unit1, [{ name: "mul.test.mjs", content: hub.t.mulTest }]),
            unitArg(hub.t.unit2, [{ name: "sub.test.mjs", content: hub.t.subTest }]),
            unitArg(div.spec, div.files),
        ] });
        expect(posted.results.map((r: any) => r.ok)).toEqual([true, true, true]);
        const board = async () => (await fetch(`${hub.url}/board`)).text();
        expect(unitRowOf(await board(), "U-calc-0001")).toBe("ready");
        const agent = await runAgentProcess(hub.url, hub.t.ann.token, "mul");
        expect(agent.unit).toBe("U-calc-0001");
        expect(unitRowOf(await board(), "U-calc-0001")).toBe("held");
        expect(subRowOf(await board(), agent.submission)).toEqual(["queued", "none"]);
        let release!: () => void;
        const gate = new Promise<void>((r) => { release = r; });
        const real = ctx.checker;
        ctx.checker = { checkSubmission: async (r) => { await gate; return real.checkSubmission(r); }, checkCommit: (r) => real.checkCommit(r) };
        const checking = processNextSubmission(ctx);
        await expect.poll(async () => subRowOf(await board(), agent.submission)?.[0]).toBe("checking");
        release();
        expect(await checking).toMatchObject({ kind: "checked", verdict: "ACCEPTED" });
        ctx.checker = real;
        expect(subRowOf(await board(), agent.submission)).toEqual(["accepted", "ACCEPTED"]);
        expect(await landNext(ctx)).toMatchObject({ kind: "landed" });
        const head = await ctx.repo.headOfMain();
        expect((await ctx.repo.trailersSince(f.head)).map((c) => c.trailers["Swarm-Submission"])).toEqual([agent.submission]);
        expect((await ctx.repo.diffPaths(f.head, head)).map((p) => p.path).sort()).toEqual(["src/ops/mul.mjs", "tests/units/U-calc-0001/mul.test.mjs"]);
        expect(subRowOf(await board(), agent.submission)).toEqual(["landed", "ACCEPTED"]);
        expect(unitRowOf(await board(), "U-calc-0001")).toBe("landed");
        // twin: the tests of the 2 open units are not on main, and the gate of the batch passed
        expect(await ctx.repo.readFile(head, "tests/units/U-calc-0002/sub.test.mjs")).toBeNull();
        expect(await ctx.repo.readFile(head, "tests/units/U-calc-0013/div.test.mjs")).toBeNull();
        await hub.close();
    });

    it("exit 2: a wrong patch gets test_failed with data to repair it, and the repair lands; twin: with no repair in the window, a second agent takes the unit", async () => {
        const hub = await startHub();
        await hub.t.postFixtureUnits();
        const ann = await connect(hub.url, hub.t.ann.token);
        const first = await workOn(hub, ann, writeMulAsAdd);
        await workerTick(hub.t.ctx);
        const st = await call(ann, "swarm_status", { session: first.session, submission: first.submission });
        expect(st.submissions[0].verdict).toMatchObject({ class: "REJECTED", reason: "test_failed",
            failures: [{ name: MUL, expected: "6", actual: "5" }] });
        const bob = await connect(hub.url, hub.t.bob.token);
        const jb = await call(bob, "swarm_join", joinArgs);
        expect((await call(bob, "swarm_next", { session: jb.session })).unit.id).toBe("U-calc-0002");
        const second = await workOn(hub, ann, writeMul);                       // the repair lease
        expect(await workerTick(hub.t.ctx)).toMatchObject({ intake: "checked", lander: "landed" });
        expect(await submissionState(hub.t, second.submission)).toBe("landed");
        await hub.close();

        const hub2 = await startHub();
        await hub2.t.postFixtureUnits();
        await workOn(hub2, await connect(hub2.url, hub2.t.ann.token), writeMulAsAdd);
        await workerTick(hub2.t.ctx);
        hub2.t.advance(1801);
        await workerTick(hub2.t.ctx);
        const cat = await connect(hub2.url, hub2.t.cat.token);
        const jc = await call(cat, "swarm_join", joinArgs);
        expect((await call(cat, "swarm_next", { session: jc.session })).unit).toMatchObject({ id: "U-calc-0001", dead: [{ reason: "rejected", tests: [MUL] }] });
        await hub2.close();
    });

    it("exit 3: the guard refuses each bad patch before any code runs; twin: a plain patch in scope passes", async () => {
        const hub = await startHub();
        await hub.t.postFixtureUnits();
        const ann = await connect(hub.url, hub.t.ann.token);
        const marker = join(tmpdir(), `ran-${randomUUID()}`);
        const mulMarker = async (d: string) => { await writeFile(join(d, "src/ops/mul.mjs"),
            `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "x");\nexport default (a, b) => a * b;\n`); };
        // The checker runs project code only after `materialize`. A spy on it shows that no check ran for a refused patch.
        const runs: string[] = [];
        const repo = hub.t.ctx.repo as LocalGitRepository;
        const realMaterialize = repo.materialize.bind(repo);
        repo.materialize = async (commit, dir) => { runs.push(commit); return realMaterialize(commit, dir); };
        const gitlink = Buffer.from("diff --git a/src/ops/mul.mjs b/src/ops/mul.mjs\nnew file mode 160000\nindex 0000000..1111111111111111111111111111111111111111\n--- /dev/null\n+++ b/src/ops/mul.mjs\n@@ -0,0 +1 @@\n+Subproject commit 1111111111111111111111111111111111111111\n");
        const cases: [string, ((d: string) => Promise<void>) | Buffer, string, string][] = [
            ["a forbidden path", async (d) => { await mulMarker(d); await writeFile(join(d, "swarm/check.mjs"),
                `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "x");\n`); }, "guard", "forbidden_path"],
            ["a judge path", async (d) => { await mulMarker(d); await writeFile(join(d, "tests/base/add.test.mjs"), "export const tests = {};\n"); }, "guard", "judge_path"],
            ["a rename from a judge path to a native path", (d) => rename(join(d, "tests/base/add.test.mjs"), join(d, "src/ops/mul.mjs")), "guard", "judge_path"],
            ["a dependency manifest at depth", async (d) => { await mulMarker(d); await mkdir(join(d, "src/ops/x"), { recursive: true });
                await writeFile(join(d, "src/ops/x/package.json"), "{}\n"); }, "guard", "forbidden_name"],
            ["a build script at depth", async (d) => { await mulMarker(d); await writeFile(join(d, "src/ops/build.rs"), "fn main() {}\n"); }, "guard", "forbidden_name"],
            ["a submodule link in the scope", gitlink, "guard", "bad_mode"],
            ["a symbolic link", (d) => symlink("/etc/passwd", join(d, "src/ops/mul.mjs")), "guard", "bad_mode"],
            ["an empty diff", Buffer.from(""), "empty", "empty_diff"],
        ];
        for (const [name, change, reason, guardCode] of cases) {
            // makePatch runs only Git. workOn would run the local check of the agent, which runs project code.
            runs.length = 0;
            const s = await submitBytes(hub, ann, Buffer.isBuffer(change) ? change : await hub.t.f.makePatch(change));
            await workerTick(hub.t.ctx);
            expect(runs, name).toEqual([]);
            expect(await latestVerdict(hub.t, s.submission), name).toMatchObject({ class: "REJECTED", reason, guard_code: guardCode });
            expect(existsSync(marker), name).toBe(false);
        }
        const ok = await workOn(hub, ann, writeMul);                            // twin
        expect(await workerTick(hub.t.ctx)).toMatchObject({ intake: "checked", lander: "landed" });
        expect(await submissionState(hub.t, ok.submission)).toBe("landed");
        expect(runs.length).toBeGreaterThan(0);                                 // the spy sees a real check run
        await hub.close();
    });

    it("exit 4: an expired lease returns the unit, a second agent takes it, and the late submit is refused; twin: with no newer lease, the late submit is accepted and checked", async () => {
        for (const twin of [false, true]) {
            const hub = await startHub();
            await hub.t.postFixtureUnits();
            const a = await connect(hub.url, hub.t.ann.token);
            const ja = await call(a, "swarm_join", joinArgs);
            const na = await call(a, "swarm_next", { session: ja.session });
            const wa = await followSteps(na, writeMul);                           // the upload; no submit
            hub.t.advance(901);
            await workerTick(hub.t.ctx);
            if (!twin) {
                const b = await connect(hub.url, hub.t.bob.token);
                const nb = await call(b, "swarm_next", { session: (await call(b, "swarm_join", joinArgs)).session });
                expect(nb.unit).toMatchObject({ id: "U-calc-0001", dead: [{ reason: "expired" }] });
            }
            const late = await callRaw(a, "swarm_submit", { lease: na.lease.token, patch_sha256: wa.patchSha256,
                base_commit: na.workTree.baseCommit, local_check: "passed" });
            if (!twin) {
                expect(JSON.parse(late.content[0].text)).toEqual({ error: "superseded" });
            } else {
                const { submission } = JSON.parse(late.content[0].text);
                expect(await workerTick(hub.t.ctx)).toMatchObject({ intake: "checked", lander: "landed" });
                expect(await submissionState(hub.t, submission)).toBe("landed");
            }
            await hub.close();
        }
    });

    it("exit 5: repeated next and submit are idempotent, and a crashed agent continues from its lease file; twin: a second session gets another unit after 5 idle minutes", async () => {
        const hub = await startHub();
        await hub.t.postFixtureUnits();
        const a = await connect(hub.url, hub.t.ann.token);
        const ja = await call(a, "swarm_join", joinArgs);
        const n1 = await call(a, "swarm_next", { session: ja.session });
        const n2 = await call(a, "swarm_next", { session: ja.session });
        expect(n2.lease).toEqual(n1.lease);
        hub.t.advance(300);                                                       // the first session makes no call for 5 minutes
        const a2 = await connect(hub.url, hub.t.ann.token);
        const j2 = await call(a2, "swarm_join", joinArgs);
        expect((await call(a2, "swarm_next", { session: j2.session })).unit.id).toBe("U-calc-0002");
        const w = await followSteps(n1, writeMul);
        const file = JSON.parse(await readFile(join(w.work, ".swarm/lease.json"), "utf8"));   // <dir>/<unit id>-<lease seq>
        const restarted = await connect(hub.url, hub.t.ann.token);                // the agent starts again after a crash
        expect(await call(restarted, "swarm_beat", { lease: file.token })).toHaveProperty("expiresAt");
        const args = { lease: file.token, patch_sha256: w.patchSha256, base_commit: n1.workTree.baseCommit, local_check: "passed" };
        const s1 = await call(restarted, "swarm_submit", args);
        const s2 = await call(restarted, "swarm_submit", args);
        expect(s2.submission).toBe(s1.submission);
        expect(file.id).toBe(n1.lease.id);
        await hub.close();
    });

    it("exit 6: a unit that passes on the base is refused at posting time, and a unit made obsolete on a newer base is blocked; twin: a unit that fails on the base is accepted", async () => {
        const hub = await startHub();
        const owner = await connect(hub.url, hub.t.owner.token);
        const addAgain = Buffer.from(`export const tests = { "add 1 1": { args: ["add", "1", "1"], expected: "2" } };\n`);
        const r = await call(owner, "owner_post_units", { units: [
            unitArg({ ...hub.t.unit1, id: "U-calc-0008", scopeWrite: ["src/ops/neg.mjs"] }, [{ name: "add.test.mjs", content: addAgain }]),
            unitArg(hub.t.unit1, [{ name: "mul.test.mjs", content: hub.t.mulTest }]),
        ] });
        expect(r.results).toEqual([{ id: "U-calc-0008", ok: false, error: "passes_on_base" }, { id: "U-calc-0001", ok: true, expectedTests: [MUL] }]);
        await ownerChangeViaMcp(hub, owner, writeMul, "Add mul by hand");        // a landing makes unit 1 obsolete
        const w = await workOn(hub, await connect(hub.url, hub.t.ann.token), async (d) => {
            await writeFile(join(d, "src/ops/mul.mjs"), "export default (a, b) => b * a;\n");
        });
        expect(await workerTick(hub.t.ctx)).toMatchObject({ intake: "superseded" });
        expect(await submissionState(hub.t, w.submission)).toBe("superseded");
        expect(await unitRow(hub.t, "U-calc-0001")).toMatchObject({ stop: "blocked", stop_reason: "obsolete" });
        expect((await call(owner, "owner_queue_status", {})).stops).toMatchObject({ blocked: 1 });
        await hub.close();
    });
});
