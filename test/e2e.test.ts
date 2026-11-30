import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { authenticate } from "../src/accounts";
import { loadConfig } from "../src/config";
import { PROJECTION_TABLES, readEvents, rebuildProjections } from "../src/ledger";
import { runCli } from "../src/cli";
import { workerTick } from "../src/worker";
import { dumpProjections, followSteps, startHub, workOn } from "./helpers/e2e";
import { joinInput, submissionState } from "./helpers/scenario";
import { call, connect } from "./helpers/wire";

const joinArgs = { capabilities: joinInput.capabilities, client_name: "test-cli", model_name: "test-model" };
const mul = async (dir: string) => {
    await writeFile(join(dir, "src/ops/mul.mjs"), "export default (a, b) => a * b;\n");
};
const mulWrong = async (dir: string) => {
    await writeFile(join(dir, "src/ops/mul.mjs"), "export default (a, b) => a + b;\n");
};
const sub = async (dir: string) => {
    await writeFile(join(dir, "src/ops/sub.mjs"), "export default (a, b) => a - b;\n");
};

describe("end to end", () => {
    it("runs the full loop: join, lease, work, upload, submit, verdict, landing, board", async () => {
        const hub = await startHub();
        try {
            const { ctx, f, ann } = hub.t;
            await runCli(
                ["unit:post", "fixtures/units/U-calc-0001/unit.toml", "--bundle-dir", "fixtures/units/U-calc-0001/bundle"],
                ctx,
            );
            await runCli(
                ["unit:post", "fixtures/units/U-calc-0002/unit.toml", "--bundle-dir", "fixtures/units/U-calc-0002/bundle"],
                ctx,
            );
            const client = await connect(hub.url, ann.token);

            const j = await call(client, "swarm_join", joinArgs);
            const n = await call(client, "swarm_next", { session: j.session });
            const work = await followSteps(n, mul);
            expect(work.head).toBe(n.workTree.baseCommit);
            expect(work.localVerdict.tests.map((x: any) => x.outcome)).toEqual(["passed", "passed"]);
            const s = await call(client, "swarm_submit", {
                lease: n.lease.token,
                patch_sha256: work.patchSha256,
                base_commit: n.workTree.baseCommit,
                local_check: "passed",
            });

            expect(await workerTick(ctx)).toEqual({ expired: 0, intake: "checked", lander: "landed" });

            const st = await call(client, "swarm_status", { session: j.session, submission: s.submission });
            expect(st.submissions[0]).toMatchObject({ state: "landed", verdict: { class: "ACCEPTED" } });
            expect(st.inbox.map((i: any) => i.kind)).toEqual(["verdict", "landed"]);
            const head = await ctx.repo.headOfMain();
            expect(head).not.toBe(f.head);
            expect((await ctx.repo.readFile(head, "src/ops/mul.mjs"))?.toString()).toContain("a * b");
            expect(await ctx.repo.readFile(head, "tests/units/U-calc-0001/mul.test.mjs")).not.toBeNull();
            expect(await ctx.repo.readFile(head, "tests/units/U-calc-0002/sub.test.mjs")).toBeNull();
            expect(await ctx.repo.readFile(head, ".swarm/lease.json")).toBeNull();
            expect(await (await fetch(`${hub.url}/board`)).text()).toContain(
                `<tr data-unit="U-calc-0001" data-status="landed">`,
            );
        } finally {
            await hub.close();
        }
    });

    it("lets an agent work on a base that is no longer the head of main", async () => {
        const hub = await startHub();
        try {
            const { ctx, f, ann, bob } = hub.t;
            await hub.t.postFixtureUnits();
            const a = await connect(hub.url, ann.token),
                b = await connect(hub.url, bob.token);
            const ja = await call(a, "swarm_join", joinArgs),
                jb = await call(b, "swarm_join", joinArgs);
            const na = await call(a, "swarm_next", { session: ja.session }); // unit 1
            const nb = await call(b, "swarm_next", { session: jb.session }); // unit 2, with the old base
            const wa = await followSteps(na, mul);
            await call(a, "swarm_submit", {
                lease: na.lease.token,
                patch_sha256: wa.patchSha256,
                base_commit: na.workTree.baseCommit,
                local_check: "passed",
            });
            expect(await workerTick(ctx)).toMatchObject({ lander: "landed" }); // main moved
            expect(await ctx.repo.headOfMain()).not.toBe(f.head);

            const wb = await followSteps(nb, sub);
            expect(wb.head).toBe(f.head); // line 1 put the work tree on the base of the lease
            const sb = await call(b, "swarm_submit", {
                lease: nb.lease.token,
                patch_sha256: wb.patchSha256,
                base_commit: nb.workTree.baseCommit,
                local_check: "passed",
            });
            expect(await workerTick(ctx)).toMatchObject({ intake: "checked", lander: "landed" });
            expect(await submissionState(hub.t, sb.submission)).toBe("landed");
            const head = await ctx.repo.headOfMain();
            for (const p of ["src/ops/mul.mjs", "src/ops/sub.mjs"]) expect(await ctx.repo.readFile(head, p)).not.toBeNull();
        } finally {
            await hub.close();
        }
    });

    it("lets one agent take a second unit after the first one landed, in the same parent directory", async () => {
        const hub = await startHub();
        try {
            const { ctx, ann } = hub.t;
            await hub.t.postFixtureUnits();
            const client = await connect(hub.url, ann.token);
            const j = await call(client, "swarm_join", joinArgs);
            const submit = async (n: any, w: { patchSha256: string }) =>
                call(client, "swarm_submit", {
                    lease: n.lease.token,
                    patch_sha256: w.patchSha256,
                    base_commit: n.workTree.baseCommit,
                    local_check: "passed",
                });

            const n1 = await call(client, "swarm_next", { session: j.session });
            const w1 = await followSteps(n1, mul);
            await submit(n1, w1);
            expect(await workerTick(ctx)).toMatchObject({ lander: "landed" });

            const n2 = await call(client, "swarm_next", { session: j.session });
            expect([n1.unit.id, n2.unit.id]).toEqual(["U-calc-0001", "U-calc-0002"]);
            const w2 = await followSteps(n2, sub, w1.dir); // the same parent directory: no collision
            expect(w2.dir).toBe(w1.dir);
            expect((await readdir(w1.dir)).sort()).toEqual(["U-calc-0001-1", "U-calc-0002-1"]);
            const s2 = await submit(n2, w2);
            expect(await workerTick(ctx)).toMatchObject({ intake: "checked", lander: "landed" });
            expect(await submissionState(hub.t, s2.submission)).toBe("landed");
        } finally {
            await hub.close();
        }
    });

    it("lets one agent take the same unit again after a rejection, in the same parent directory (I2)", async () => {
        const hub = await startHub();
        try {
            const { ctx, ann } = hub.t;
            await hub.t.postFixtureUnits();
            const client = await connect(hub.url, ann.token);
            const j = await call(client, "swarm_join", joinArgs);
            const submit = async (n: any, w: { patchSha256: string }, local: string) =>
                call(client, "swarm_submit", {
                    lease: n.lease.token,
                    patch_sha256: w.patchSha256,
                    base_commit: n.workTree.baseCommit,
                    local_check: local,
                });

            const n1 = await call(client, "swarm_next", { session: j.session });
            const w1 = await followSteps(n1, mulWrong);
            await submit(n1, w1, "failed");
            expect(await workerTick(ctx)).toMatchObject({ intake: "checked", lander: "idle" });

            const n2 = await call(client, "swarm_next", { session: j.session });
            expect(n2.unit.id).toBe(n1.unit.id);                    // the same unit, on a second lease
            const w2 = await followSteps(n2, mul, w1.dir);          // the same parent directory: no collision
            expect(w2.work).not.toBe(w1.work);
            expect((await readdir(w1.dir)).sort()).toEqual(["U-calc-0001-1", "U-calc-0001-2"]);
            expect(await readFile(join(w1.work, "src/ops/mul.mjs"), "utf8")).toContain("a + b");   // the first directory stays
            const s2 = await submit(n2, w2, "passed");
            expect(await workerTick(ctx)).toMatchObject({ intake: "checked", lander: "landed" });
            expect(await submissionState(hub.t, s2.submission)).toBe("landed");
        } finally {
            await hub.close();
        }
    });

    it("lets the agent repair a rejected patch on a new lease", async () => {
        const hub = await startHub();
        try {
            const { ctx, ann } = hub.t;
            await hub.t.postFixtureUnits();
            const client = await connect(hub.url, ann.token);
            const first = await workOn(hub, client, mulWrong);
            expect(await workerTick(ctx)).toMatchObject({ intake: "checked", lander: "idle" });
            const st = await call(client, "swarm_status", { session: first.session, submission: first.submission });
            expect(st.submissions[0].verdict).toMatchObject({
                class: "REJECTED",
                reason: "test_failed",
                failures: [{ name: "tests/units/U-calc-0001/mul.test.mjs::mul 2 3", expected: "6", actual: "5" }],
            });
            const second = await workOn(hub, client, mul);
            expect(await workerTick(ctx)).toMatchObject({ intake: "checked", lander: "landed" });
            expect(await submissionState(hub.t, second.submission)).toBe("landed");
        } finally {
            await hub.close();
        }
    });

    it("gives the same tables after a rebuild from the ledger, and the ledger has no secret", async () => {
        const hub = await startHub();
        try {
            const { ctx, ann } = hub.t;
            await hub.t.postFixtureUnits();
            const client = await connect(hub.url, ann.token);
            const j = await call(client, "swarm_join", joinArgs);
            const n = await call(client, "swarm_next", { session: j.session });
            const work = await followSteps(n, mul);
            await call(client, "swarm_submit", {
                lease: n.lease.token,
                patch_sha256: work.patchSha256,
                base_commit: n.workTree.baseCommit,
                local_check: "passed",
            });
            await workerTick(ctx);

            const before = await dumpProjections(ctx.db);
            for (const table of ["accounts", "sessions", "units", "leases", "submissions", "verdicts"]) {
                expect(before[table].length, table).toBeGreaterThan(0);
            }
            for (const table of PROJECTION_TABLES) await ctx.db.query(`DELETE FROM ${table}`);
            expect((await dumpProjections(ctx.db)).units).toEqual([]);
            await rebuildProjections(ctx.db);
            expect(await dumpProjections(ctx.db)).toEqual(before);

            const ledger = JSON.stringify(await readEvents(ctx.db, { limit: 10000 }));
            for (const secret of [ann.token, n.lease.token, n.lease.token.split(".")[1], ctx.config.secret]) {
                expect(ledger).not.toContain(secret);
            }
        } finally {
            await hub.close();
        }
    });

    it("refuses a configuration with a short secret", () => {
        expect(() => loadConfig({ DATABASE_URL: "postgres://x", SWARM_REPO: "/r.git", SWARM_SECRET: "short" })).toThrow(
            "SWARM_SECRET",
        );
    });

    it("makes a planner account with the CLI, and refuses --planner with --owner", async () => {
        const hub = await startHub();
        try {
            const out = await runCli(["account:create", "--handle", "plan-bot", "--planner"], hub.t.ctx);
            const token = out.trim().split("\n").at(-1)!;
            expect(await authenticate(hub.t.ctx, token)).toMatchObject({ handle: "plan-bot", role: "planner" });
            await expect(runCli(["account:create", "--handle", "both", "--planner", "--owner"], hub.t.ctx)).rejects.toThrow(/--owner or --planner/);
        } finally {
            await hub.close();
        }
    });
});
