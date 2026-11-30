import { execFile } from "node:child_process";
import http from "node:http";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DomainError } from "../src/errors";
import { createApp } from "../src/http/app";
import { toToolError } from "../src/mcp/handler";
import { workTreeSteps } from "../src/mcp/steps";
import { PatchStore } from "../src/patchStore";
import { postUnit } from "../src/units";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul } from "./helpers/edits";
import { joinInput, takeUnit } from "./helpers/scenario";
import { call, callRaw, connect, startTestServer } from "./helpers/wire";

let t: TestCtx;
let server: { url: string; close(): Promise<void> };
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
    t = await testCtx();
    await t.postFixtureUnits();
    server = await startTestServer(t.ctx);
    app = createApp(t.ctx);
});
afterEach(async () => {
    await server.close();
    await t.drop();
});

it("refuses the MCP endpoint with no token and with a wrong token", async () => {
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" };
    expect((await app.request("/mcp", init)).status).toBe(401);
    expect((await app.request("/mcp", { ...init, headers: { ...init.headers, authorization: "Bearer nope" } })).status).toBe(401);
    await expect(connect(server.url, "0".repeat(64))).rejects.toThrow();
});

it("lists the seven tools", async () => {
    const { ann } = t;
    const client = await connect(server.url, ann.token);
    expect((await client.listTools()).tools.map((x) => x.name).sort()).toEqual([
        "swarm_beat", "swarm_context", "swarm_join", "swarm_next", "swarm_release", "swarm_status", "swarm_submit"]);
});

it("tells the agent in swarm_next what to do when no unit is ready (N1)", async () => {
    const client = await connect(server.url, t.ann.token);
    const tool = (await client.listTools()).tools.find((x) => x.name === "swarm_next")!;
    expect(tool.description).toContain(
        "If no unit is ready (kind none), wait retryAfterS seconds and call swarm_next again, or stop if your task gave you a fixed number of units.",
    );
});

it("joins, takes a unit, gets the bundle, uploads a patch, and submits, all through the wire", async () => {
    const { f, ann } = t;
    const client = await connect(server.url, ann.token);
    const j = await call(client, "swarm_join", { capabilities: joinInput.capabilities, client_name: "test-cli", model_name: "test-model" });
    const n = await call(client, "swarm_next", { session: j.session });
    expect(n.unit.id).toBe("U-calc-0001");
    expect(n.workTree.steps).toHaveLength(8);
    expect(n.workTree.steps[0]).toBe(`git clone ${f.barePath} U-calc-0001-1 && cd U-calc-0001-1 && git checkout --detach ${f.head}`);
    expect(n.workTree.steps[6]).toContain(n.workTree.uploadUrl);
    expect(n.workTree.steps[6]).toContain(n.lease.token);

    const auth = { authorization: `Bearer ${n.lease.token}` };
    expect(await (await fetch(n.workTree.bundleUrl, { headers: auth })).text()).toContain("tests/units/U-calc-0001/mul.test.mjs");
    const up = await fetch(n.workTree.uploadUrl, { method: "PUT", body: new Uint8Array(await f.makePatch(writeMul)), headers: auth });
    const { patch_sha256 } = await up.json() as { patch_sha256: string };
    const s = await call(client, "swarm_submit", { lease: n.lease.token, patch_sha256, base_commit: n.workTree.baseCommit, local_check: "passed" });
    expect(s.submission).toMatch(/^S-/);
    const st = await call(client, "swarm_status", { session: j.session });
    expect(st.submissions[0]).toMatchObject({ id: s.submission, state: "queued" });
});

it("refuses an upload with the token of another lease, and an upload that is too large", async () => {
    const { ann, bob } = t;
    const a = await takeUnit(t, ann), b = await takeUnit(t, bob);
    const url = `${server.url}/v1/leases/${a.lease.id}/patch`;
    expect((await fetch(url, { method: "PUT", body: "x" })).status).toBe(401);
    expect((await fetch(url, { method: "PUT", body: "x", headers: { authorization: `Bearer ${b.lease.token}` } })).status).toBe(401);
    expect((await fetch(url, { method: "PUT", body: Buffer.alloc(1048577), headers: { authorization: `Bearer ${a.lease.token}` } })).status).toBe(413);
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

it("stops the read of a chunked upload at the limit and answers 413 (I7)", async () => {
    const n = await takeUnit(t, t.ann);
    const offered = 64 * 1024 * 1024;
    const r = await chunkedUpload(`${server.url}/v1/leases/${n.lease.id}/patch`, { authorization: `Bearer ${n.lease.token}` }, offered);
    expect(r.status).toBe(413);
    // The hub answers after it reads a little more than the limit. The socket buffers hold a few megabytes more.
    expect(r.sent).toBeLessThan(16 * t.ctx.config.maxPatchBytes);
}, 120000);

it("accepts a chunked upload under the limit", async () => {
    const n = await takeUnit(t, t.ann);
    const r = await chunkedUpload(`${server.url}/v1/leases/${n.lease.id}/patch`, { authorization: `Bearer ${n.lease.token}` }, 4 * 65536);
    expect(r.status).toBe(200);
});

it("answers 409 to an upload and a bundle request for a lease that is not active, and 401 to a bundle request with the token of another lease", async () => {
    const { ann, bob } = t;
    const client = await connect(server.url, ann.token);
    const a = await takeUnit(t, ann), b = await takeUnit(t, bob);
    const auth = { authorization: `Bearer ${a.lease.token}` };
    const bundle = `${server.url}/v1/leases/${a.lease.id}/bundle`;
    expect((await fetch(bundle, { headers: { authorization: `Bearer ${b.lease.token}` } })).status).toBe(401);
    expect((await fetch(bundle, { headers: auth })).status).toBe(200);
    expect(await call(client, "swarm_release", { lease: a.lease.token, reason: "too_hard", note: "x" })).toEqual({ state: "released" });
    expect((await fetch(`${server.url}/v1/leases/${a.lease.id}/patch`, { method: "PUT", body: "x", headers: auth })).status).toBe(409);
    expect((await fetch(bundle, { headers: auth })).status).toBe(409);
});

it("returns a domain error as a tool error with its code", async () => {
    const { ann } = t;
    const client = await connect(server.url, ann.token);
    const r = await callRaw(client, "swarm_beat", { lease: "L-x.00" });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0]!.text)).toEqual({ error: "lease" });
});

it("returns each other error as internal, with no detail, also when its message has a code word", () => {
    expect(toToolError(new Error("duplicate key value: lease patch secret-detail"))).toEqual({
        isError: true, content: [{ type: "text", text: `{"error":"internal"}` }] });
    expect(toToolError(new DomainError("patch"))).toEqual({ isError: true, content: [{ type: "text", text: `{"error":"patch"}` }] });
});

it("reads a file at the base commit and refuses a path that leaves the tree", async () => {
    const { ann } = t;
    const client = await connect(server.url, ann.token);
    const n = await takeUnit(t, ann);
    const ok = await call(client, "swarm_context", { lease: n.lease.token, path: "src/ops/add.mjs" });
    expect(ok.text).toContain("a + b");
    for (const path of ["../../etc/passwd", "/etc/passwd", "nope.txt"]) {
        const bad = await callRaw(client, "swarm_context", { lease: n.lease.token, path });
        expect(JSON.parse(bad.content[0]!.text)).toEqual({ error: "path" });
    }
});

const stepsInput = { unitId: "U-calc-0001", leaseSeq: 1, repositoryUrl: "/r.git", baseCommit: "abc", bundleUrl: null,
    uploadUrl: "http://h/v1/leases/L-1/patch", leaseToken: "L-1.ff", checkCommand: ["node", "swarm/check.mjs"] };

it("gives line 4 the word skip for a unit with no bundle", () => {
    const steps = workTreeSteps(stepsInput);
    expect(steps).toHaveLength(8);
    expect(steps[3]).toBe("skip");
    expect(steps[5]).toBe("SWARM_NONCE=local SWARM_VERDICT_FILE=.swarm/verdict.json 'node' 'swarm/check.mjs'");
});

it("quotes each argument of the check command in line 6 for a POSIX shell (m3)", async () => {
    const printArgs = "process.stdout.write(JSON.stringify([process.env.SWARM_NONCE, ...process.argv.slice(1)]))";
    const args = ["a b", "x && echo injected", "$HOME", "it's", "'", "", "end\\"];
    const line = workTreeSteps({ ...stepsInput, checkCommand: [process.execPath, "-e", printArgs, ...args] })[5];
    const { stdout } = await promisify(execFile)("bash", ["-c", line]);
    expect(JSON.parse(stdout)).toEqual(["local", ...args]);
});

it("clones into a directory with the name of the unit and the seq of the lease", () => {
    expect(workTreeSteps(stepsInput)[0]).toBe(
        "git clone /r.git U-calc-0001-1 && cd U-calc-0001-1 && git checkout --detach abc",
    );
    expect(workTreeSteps({ ...stepsInput, leaseSeq: 12 })[0]).toBe(
        "git clone /r.git U-calc-0001-12 && cd U-calc-0001-12 && git checkout --detach abc",
    );
});

it("refuses a lease seq that is not a positive whole number", () => {
    for (const leaseSeq of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1" as unknown as number, undefined as unknown as number]) {
        expect(() => workTreeSteps({ ...stepsInput, leaseSeq }), String(leaseSeq)).toThrow("lease seq");
    }
});

it("refuses a unit id that is not safe in a shell line", () => {
    for (const unitId of ["", "work", "U-calc-1", "U-calc-0001; rm -rf ~", "U-calc-0001 ", "../U-calc-0001", "U-CALC-0001", "U-calc-0001\n"]) {
        expect(() => workTreeSteps({ ...stepsInput, unitId }), JSON.stringify(unitId)).toThrow("unit id");
    }
});

it("answers 500 internal with no detail to an internal error of an HTTP route (W02)", async () => {
    const n = await takeUnit(t, t.ann);
    // The patch store is under a regular file, so the write of the patch fails with a plain Error.
    const file = join(t.ctx.config.dataDir, "not-a-dir");
    await writeFile(file, "x");
    const broken = await startTestServer({ ...t.ctx, store: new PatchStore(join(file, "patches"), t.ctx.config.maxPatchBytes) });
    const saved = console.error;
    console.error = () => {};                    // the route writes the error to standard error
    try {
        const r = await fetch(`${broken.url}/v1/leases/${n.lease.id}/patch`, { method: "PUT", body: "diff", headers: { authorization: `Bearer ${n.lease.token}` } });
        expect([r.status, await r.text()]).toEqual([500, "internal"]);
    } finally {
        console.error = saved;
        await broken.close();
    }
});

it("answers 404 to a bundle request for a unit with no bundle (W05)", async () => {
    await postUnit(t.ctx, t.owner.id, { ...t.unit3, id: "U-calc-0007", scopeWrite: ["docs/"] }, []);
    await takeUnit(t, t.ann);                    // unit 1
    await takeUnit(t, t.bob);                    // unit 2; unit 3 overlaps both, so cat gets unit 7
    const n = await takeUnit(t, t.cat);
    expect(n.unit.id).toBe("U-calc-0007");
    expect(n.workTree.bundleUrl).toBeNull();
    const r = await fetch(`${server.url}/v1/leases/${n.lease.id}/bundle`, { headers: { authorization: `Bearer ${n.lease.token}` } });
    expect([r.status, await r.text()]).toEqual([404, "no bundle"]);
});

it("refuses swarm_context with a lease that is not active (W08)", async () => {
    const client = await connect(server.url, t.ann.token);
    const n = await takeUnit(t, t.ann);
    expect(await call(client, "swarm_release", { lease: n.lease.token, reason: "too_hard" })).toEqual({ state: "released" });
    const r = await callRaw(client, "swarm_context", { lease: n.lease.token, path: "src/ops/add.mjs" });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0]!.text)).toEqual({ error: "lease" });
});

it("refuses swarm_status with the session of another account, also when the session id is public (W10)", async () => {
    const ann = await connect(server.url, t.ann.token);
    const bob = await connect(server.url, t.bob.token);
    const j = await call(ann, "swarm_join", { capabilities: joinInput.capabilities, client_name: "test-cli", model_name: "test-model" });
    const n = await call(ann, "swarm_next", { session: j.session });
    const up = await fetch(n.workTree.uploadUrl, { method: "PUT", body: new Uint8Array(await t.f.makePatch(writeMul)), headers: { authorization: `Bearer ${n.lease.token}` } });
    const { patch_sha256 } = await up.json() as { patch_sha256: string };
    await call(ann, "swarm_submit", { lease: n.lease.token, patch_sha256, base_commit: n.workTree.baseCommit, local_check: "passed" });
    // The board shows the session id. Bob must still not see the submissions of ann with it.
    const r = await callRaw(bob, "swarm_status", { session: j.session });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0]!.text)).toEqual({ error: "session" });
});
