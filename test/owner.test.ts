import http from "node:http";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ownerRevert } from "../src/changes";
import { landNext } from "../src/lander";
import { HUMAN_TOOLS, PLANNER_TOOLS } from "../src/mcp/owner";
import { release } from "../src/desk";
import { resumePart, stopPart, stopUnit } from "../src/stops";
import { withTx } from "../src/db";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { unitArg } from "./helpers/owner";
import { joinInput, landUnit1, takeUnit, unitRow } from "./helpers/scenario";
import { call, callRaw, connect, startTestServer } from "./helpers/wire";

let t: TestCtx;
let server: { url: string; close(): Promise<void> };
beforeEach(async () => {
    t = await testCtx({ planner: true });
    server = await startTestServer(t.ctx);
});
afterEach(async () => {
    await server.close();
    await t.drop();
});

/** Sends a chunked body (no content-length) in 64 KiB chunks until the server answers or `max` bytes are sent. */
function chunkedUpload(url: string, headers: Record<string, string>, max: number): Promise<{ status: number; sent: number }> {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        let sent = 0;
        let done = false;
        const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: "PUT", headers: { ...headers, "transfer-encoding": "chunked" } }, (res) => {
            done = true;
            res.resume();
            res.on("end", () => resolve({ status: res.statusCode ?? 0, sent }));
        });
        req.on("error", (e) => (done ? undefined : reject(e)));
        const chunk = Buffer.alloc(65536, 0x61);
        const pump = () => {
            while (!done && sent < max) {
                sent += chunk.length;
                if (!req.write(chunk)) return void req.once("drain", pump);
            }
            if (!done) req.end();
        };
        pump();
    });
}

const SWARM_TOOLS = ["swarm_beat", "swarm_context", "swarm_join", "swarm_next", "swarm_release", "swarm_status", "swarm_submit"];
const names = async (token: string) => (await (await connect(server.url, token)).listTools()).tools.map((x) => x.name).sort();

it("lists the tools of each role", async () => {
    expect(await names(t.ann.token)).toEqual(SWARM_TOOLS);
    expect(await names(t.planner.token)).toEqual([...PLANNER_TOOLS].sort());
    expect(await names(t.owner.token)).toEqual([...PLANNER_TOOLS, ...HUMAN_TOOLS].sort());
    // The names are written out, so a change to the constants shows in this test.
    expect([...PLANNER_TOOLS].sort()).toEqual([
        "owner_post_units", "owner_queue_status", "owner_resume", "owner_stop", "owner_stop_unit", "owner_update_unit", "owner_withdraw"]);
    expect([...HUMAN_TOOLS].sort()).toEqual(["owner_change", "owner_confirm", "owner_human_queue", "owner_revert"]);
});

it("posts units with bundles, and gives the result of each", async () => {
    const { planner, unit1, mulTest } = t;
    const addAgain = Buffer.from(`export const tests = { "add 1 1": { args: ["add", "1", "1"], expected: "2" } };\n`);
    const r = await call(await connect(server.url, planner.token), "owner_post_units", { units: [
        unitArg(unit1, [{ name: "mul.test.mjs", content: mulTest }]),
        unitArg({ ...unit1, id: "U-calc-0008", scopeWrite: ["src/ops/neg.mjs"] }, [{ name: "add.test.mjs", content: addAgain }]),
    ] });
    expect(r.results).toEqual([
        { id: "U-calc-0001", ok: true, expectedTests: ["tests/units/U-calc-0001/mul.test.mjs::mul 2 3"] },
        { id: "U-calc-0008", ok: false, error: "passes_on_base" },
    ]);
});

it("refuses a human-only action from a planner, in the tool list and in the function", async () => {
    await t.postFixtureUnits();
    const p = await connect(server.url, t.planner.token);
    await expect(callRaw(p, "owner_revert", { unit: "U-calc-0001", reason: "defect" })).rejects.toThrow(/not found/);
    await expect(ownerRevert(t.ctx, t.planner.id, { unit: "U-calc-0001", reason: "defect" })).rejects.toMatchObject({ code: "role" });
    const r = await callRaw(p, "owner_resume", { part: "lander" });
    expect(JSON.parse(r.content[0].text)).toEqual({ error: "role" });
    await expect(resumePart(t.ctx, t.planner.id, "lander")).rejects.toMatchObject({ code: "role" });
});

it("gives the queue status with counts and typed fields only, and the notes only to an owner", async () => {
    await t.postFixtureUnits();
    await stopUnit(t.ctx, t.owner.id, "U-calc-0003", { kind: "paused" });
    const n = await takeUnit(t, t.bob);
    await release(t.ctx, n.lease.token, { reason: "other", note: "SECRET-NOTE" });
    const q = await call(await connect(server.url, t.planner.token), "owner_queue_status", {});
    expect(JSON.stringify(q)).not.toContain("SECRET-NOTE");
    expect(q).toMatchObject({ units: { ready: 2 }, stops: { paused: 1, blocked: 0, withdrawn: 0 },
        parts: { issue: { stopped: false }, intake: { stopped: false }, lander: { stopped: false } } });
    const h = await call(await connect(server.url, t.owner.token), "owner_human_queue", {});
    expect(h.notes).toEqual([expect.objectContaining({ unit: "U-calc-0001", account: "bob", reason: "other", note: "SECRET-NOTE" })]);
});

it("stops all issue with owner_stop, and gives work again with owner_resume", async () => {
    await t.postFixtureUnits();
    const p = await connect(server.url, t.planner.token);
    expect(await call(p, "owner_stop", {})).toEqual({ issue: "stopped" });
    expect((await call(p, "owner_queue_status", {})).parts.issue).toMatchObject({ stopped: true, cause: "owner_stop" });
    const a = await connect(server.url, t.ann.token);
    const j = await call(a, "swarm_join", { capabilities: joinInput.capabilities, client_name: "test-cli", model_name: "test-model" });
    expect(await call(a, "swarm_next", { session: j.session })).toMatchObject({ kind: "none", reason: "stopped" });
    expect(await call(p, "owner_resume", { part: "issue" })).toEqual({ resumed: "issue" });
    expect(await call(a, "swarm_next", { session: j.session })).toMatchObject({ kind: "unit", unit: { id: "U-calc-0001" } });
});

it("lands an owner change that an owner sends through MCP", async () => {
    const sha = await t.ctx.store.put(await t.f.makePatch(async (dir) => { await writeFile(join(dir, "README.md"), "calc\n"); }));
    const c = await call(await connect(server.url, t.owner.token), "owner_change", { patch_sha256: sha, base_commit: t.f.head, title: "Add a readme" });
    expect(await landNext(t.ctx)).toMatchObject({ kind: "change", change: c.change, result: "landed" });
});

it("takes an owner patch over HTTPS only from an owner, and lands it as an owner change", async () => {
    const patch = new Uint8Array(await t.f.makePatch(async (dir) => { await writeFile(join(dir, "README.md"), "calc\n"); }));
    const put = (token: string) => fetch(`${server.url}/v1/owner/patches`, { method: "PUT", body: patch, headers: { authorization: `Bearer ${token}` } });
    expect((await fetch(`${server.url}/v1/owner/patches`, { method: "PUT", body: patch })).status).toBe(401);
    expect((await put("nope")).status).toBe(401);
    expect((await put(t.planner.token)).status).toBe(403);
    expect((await put(t.ann.token)).status).toBe(403);
    const { patch_sha256 } = await (await put(t.owner.token)).json() as { patch_sha256: string };
    const c = await call(await connect(server.url, t.owner.token), "owner_change", { patch_sha256, base_commit: t.f.head, title: "Add a readme" });
    expect(await landNext(t.ctx)).toMatchObject({ kind: "change", change: c.change, result: "landed" });
});

it("stops the read of an owner patch at the limit when the body has no content length", async () => {
    const offered = 64 * 1024 * 1024;
    const r = await chunkedUpload(`${server.url}/v1/owner/patches`, { authorization: `Bearer ${t.owner.token}` }, offered);
    expect(r.status).toBe(413);
    expect(r.sent).toBeLessThan(16 * t.ctx.config.maxPatchBytes);
    expect((await fetch(`${server.url}/v1/owner/patches`, { method: "PUT", body: Buffer.alloc(t.ctx.config.maxPatchBytes + 1), headers: { authorization: `Bearer ${t.owner.token}` } })).status).toBe(413);
}, 120000);

it("stops, changes, resumes and withdraws a unit", async () => {
    await t.postFixtureUnits();
    const p = await connect(server.url, t.planner.token);
    expect(await call(p, "owner_stop_unit", { unit: "U-calc-0003", stop: "blocked", reason: "needs_decision" }))
        .toEqual({ unit: "U-calc-0003", stop: "blocked", reason: "needs_decision" });
    expect(await call(p, "owner_stop_unit", { unit: "U-calc-0002", stop: "paused" })).toEqual({ unit: "U-calc-0002", stop: "paused", reason: null });
    const refused = await callRaw(p, "owner_stop_unit", { unit: "U-calc-0001", stop: "blocked" });
    expect(JSON.parse(refused.content[0].text)).toEqual({ error: "reason" });
    const u = await call(p, "owner_update_unit", { unit: "U-calc-0002", changes: { title: "Add the sub operation" } });
    expect(u).toEqual({ id: "U-calc-0002", expectedTests: ["tests/units/U-calc-0002/sub.test.mjs::sub 5 3"] });
    expect((await unitRow(t, "U-calc-0002")).title).toBe("Add the sub operation");
    expect(await call(p, "owner_resume", { unit: "U-calc-0002" })).toEqual({ resumed: "U-calc-0002" });
    expect((await unitRow(t, "U-calc-0002")).stop).toBe("none");
    expect(await call(p, "owner_withdraw", { unit: "U-calc-0003" })).toEqual({ unit: "U-calc-0003", stop: "withdrawn" });
    expect((await unitRow(t, "U-calc-0003")).stop).toBe("withdrawn");
    const both = await callRaw(p, "owner_resume", { unit: "U-calc-0002", part: "issue" });
    expect(JSON.parse(both.content[0].text)).toEqual({ error: "input" });
    const none = await callRaw(p, "owner_resume", {});
    expect(JSON.parse(none.content[0].text)).toEqual({ error: "input" });
});

it("reverts a landed unit and refuses to confirm a unit that is not suspect, for an owner", async () => {
    await t.postFixtureUnits();
    await landUnit1(t, t.ann);
    const o = await connect(server.url, t.owner.token);
    const r = await call(o, "owner_revert", { unit: "U-calc-0001", reason: "defect" });
    expect(r.change).toMatch(/^C-/);
    const c = await callRaw(o, "owner_confirm", { unit: "U-calc-0001" });
    expect(JSON.parse(c.content[0].text)).toEqual({ error: "state" });
});

it("gives the alerts of the queue, newest first, with typed data only", async () => {
    await withTx(t.ctx.db, async (tx) => { await stopPart(t.ctx, tx, t.owner.id, "intake", "check_unstable"); });
    const q = await call(await connect(server.url, t.planner.token), "owner_queue_status", {});
    expect(q.parts.intake).toEqual({ stopped: true, cause: "check_unstable" });
    expect(q.alerts).toEqual([{ kind: "intake_stopped", data: { cause: "check_unstable" }, at: expect.any(String) }]);
});
