// The limits of the patch store and the removal of the blobs of an ended lease (red team 8).
import http from "node:http";
import { readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { PatchStore } from "../src/patchStore";
import { loadConfig } from "../src/config";
import { beat, release } from "../src/desk";
import { sweepHolds } from "../src/holds";
import { processNextSubmission } from "../src/intake";
import { rebuildProjections } from "../src/ledger";
import { removeEndedUploads, submit } from "../src/submit";
import { postUnit } from "../src/units";
import { workerTick } from "../src/worker";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul, writeMulAsAdd } from "./helpers/edits";
import { acceptedSubmission, landUnit1, submissionState, submitPatch, takeUnit } from "./helpers/scenario";
import { startTestServer } from "./helpers/wire";

let t: TestCtx;
let server: { url: string; close(): Promise<void> };
beforeEach(async () => {
    t = await testCtx();
    await t.postFixtureUnits();
    server = await startTestServer(t.ctx);
});
afterEach(async () => {
    await server.close();
    await t.drop();
});

const MB = 1024 * 1024;

/** Uploads `body` with the token of the lease. Gives the status and the text of the answer. */
async function upload(lease: { id: string; token: string }, body: Buffer | string): Promise<{ status: number; text: string }> {
    const r = await fetch(`${server.url}/v1/leases/${lease.id}/patch`, {
        method: "PUT",
        body: typeof body === "string" ? body : new Uint8Array(body),
        headers: { authorization: `Bearer ${lease.token}` },
    });
    return { status: r.status, text: await r.text() };
}

const shaOf = (text: string): string => JSON.parse(text).patch_sha256;
const inStore = async (sha: string): Promise<boolean> => (await t.ctx.store.get(sha)) !== null;

it("has the defaults 20 uploads and 512 MB for each lease, and 20 GB for the store", () => {
    const config = loadConfig({ DATABASE_URL: "postgres://x", SWARM_REPO: "/r.git", SWARM_SECRET: "s".repeat(32) });
    expect([config.maxLeaseUploads, config.maxLeaseUploadBytes, config.maxStoreBytes]).toEqual([20, 512 * MB, 20480 * MB]);
    // The test fixture uses small limits, so that the tests of the limits stay fast (see `testCtx`).
    expect([t.ctx.config.maxLeaseUploads, t.ctx.config.maxLeaseUploadBytes, t.ctx.config.maxStoreBytes]).toEqual([20, 8 * MB, 1024 * MB]);
});

it("accepts 20 uploads for one lease and answers 429 upload_limit to the 21st (R8 a)", async () => {
    const n = await takeUnit(t, t.ann);
    for (let i = 0; i < 20; i++) expect((await upload(n.lease, `patch ${i}`)).status, `upload ${i}`).toBe(200);
    expect(await upload(n.lease, "patch 0")).toMatchObject({ status: 200 });   // the same bytes again: no new upload
    const refused = await upload(n.lease, "patch 20");
    expect(refused.status).toBe(429);
    expect(refused.text).toMatch(/^upload_limit/);
});

it("accepts 8 MB for one lease and answers 429 upload_limit to one more byte (R8 a)", async () => {
    const n = await takeUnit(t, t.ann);
    for (let i = 0; i < 8; i++) expect((await upload(n.lease, Buffer.alloc(MB, 0x61 + i))).status, `upload ${i}`).toBe(200);
    const refused = await upload(n.lease, "one more");
    expect(refused.status).toBe(429);
    expect(refused.text).toMatch(/^upload_limit/);
    const other = await takeUnit(t, t.bob);                // the limit is for each lease
    expect((await upload(other.lease, "one more")).status).toBe(200);
});

it("answers 507 store_full when the store passes its total limit (R8 b)", async () => {
    t.ctx.config.maxStoreBytes = 5000;
    const a = await takeUnit(t, t.ann), b = await takeUnit(t, t.bob);
    const first = Buffer.alloc(3000, 0x61);
    expect((await upload(a.lease, first)).status).toBe(200);
    const refused = await upload(b.lease, Buffer.alloc(3000, 0x62));
    expect(refused.status).toBe(507);
    expect(refused.text).toMatch(/^store_full/);
    expect((await upload(b.lease, first)).status).toBe(200);   // a blob that is already in the store adds no bytes
    expect((await upload(b.lease, Buffer.alloc(2000, 0x63))).status).toBe(200);
});

it("removes the blobs of a lease that ended by a submit, a release, or an expiry, unless a submission references them (R8 c)", async () => {
    const { ctx, ann, bob, cat } = t;
    // Submitted: the submitted patch stays, the other upload goes.
    const s = await takeUnit(t, ann);
    const submitted = shaOf((await upload(s.lease, await t.f.makePatch(writeMul))).text);
    const draft = shaOf((await upload(s.lease, "a draft that ann did not submit")).text);
    await submit(ctx, s.lease.token, { patchSha256: submitted, baseCommit: s.workTree.baseCommit, localCheck: "passed" });
    // Released.
    const r = await takeUnit(t, bob);
    const released = shaOf((await upload(r.lease, "the work of a released lease")).text);
    await release(ctx, r.lease.token, { reason: "too_hard" });
    // Expired. Cat takes unit 2 (unit 1 is held by the submission of ann).
    const e = await takeUnit(t, cat);
    const expired = shaOf((await upload(e.lease, "the work of an expired lease")).text);
    // A blob of an active lease stays. Bob takes unit 7: unit 2 is held by cat, and unit 3 overlaps units 1 and 2.
    await postUnit(ctx, t.owner.id, { ...t.unit3, id: "U-calc-0007", scopeWrite: ["docs/"] }, []);
    const live = await takeUnit(t, bob);
    expect(live.unit.id).toBe("U-calc-0007");
    const active = shaOf((await upload(live.lease, "the work of an active lease")).text);
    for (const sha of [submitted, draft, released, expired, active]) expect(await inStore(sha)).toBe(true);

    await rebuildProjections(ctx.db);                      // a rebuild does not touch the upload records
    expect((await ctx.db.query("SELECT count(*)::int AS n FROM uploads")).rows[0].n).toBe(5);

    t.advance(600);
    await beat(ctx, live.lease.token);                    // the lease of bob stays active
    t.advance(600);                                       // the lease of cat expires (900 s with no call)
    await workerTick(ctx);
    expect(await inStore(draft), "the draft of the submitted lease").toBe(false);
    expect(await inStore(released), "the blob of the released lease").toBe(false);
    expect(await inStore(expired), "the blob of the expired lease stays while its late path is open").toBe(true);
    expect(await inStore(active), "the blob of the active lease").toBe(true);
    expect(await inStore(submitted), "the blob of the submission").toBe(true);
    // A newer lease of unit 2 closes the late path of the expired lease: the cleanup now removes its blob.
    expect((await takeUnit(t, cat)).unit.id).toBe("U-calc-0002");
    await removeEndedUploads(ctx);
    expect(await inStore(expired), "the blob of the expired lease after a newer lease").toBe(false);
});

it("keeps the blob of a live submission and the bundle of a unit (R8)", async () => {
    const { ctx, ann, bob } = t;
    const s = await takeUnit(t, ann);
    const sha = shaOf((await upload(s.lease, await t.f.makePatch(writeMul))).text);
    await submit(ctx, s.lease.token, { patchSha256: sha, baseCommit: s.workTree.baseCommit, localCheck: "passed" });
    // Bob uploads the exact bytes of the bundle of unit 1, then releases his lease.
    const bundle = (await t.bundle("U-calc-0001"))!;
    const b = await takeUnit(t, bob);
    const bundleSha = shaOf((await upload(b.lease, bundle)).text);
    await release(ctx, b.lease.token, { reason: "too_hard" });
    await workerTick(ctx);                                 // the sweep, and the check of the submission
    expect(await inStore(sha)).toBe(true);
    expect(await inStore(bundleSha), "the bundle of unit 1 stays").toBe(true);
    for (let i = 0; i < 3; i++) await workerTick(ctx);
    expect(await inStore(sha), "the blob of a submission is never removed").toBe(true);
    expect(await processNextSubmission(ctx)).toEqual({ kind: "idle" });
    expect((await ctx.db.query("SELECT state FROM submissions")).rows[0].state).toBe("landed");
});

it("does not count the blobs of landed and rejected submissions against the store limit, and keeps them on disk (D4)", async () => {
    const { ctx, ann, bob, cat } = t;
    const landed = await landUnit1(t, ann);
    const wrong = await submitPatch(t, bob, await t.f.makePatch(writeMulAsAdd));
    expect(await processNextSubmission(ctx)).toMatchObject({ kind: "checked", submission: wrong.submission, verdict: "REJECTED" });
    expect([await submissionState(t, landed), await submissionState(t, wrong.submission)]).toEqual(["landed", "rejected"]);
    await removeEndedUploads(ctx);
    const blobs = (await ctx.db.query("SELECT patch_sha256, bytes FROM uploads")).rows;
    expect(blobs).toHaveLength(2);
    for (const row of blobs) expect(await inStore(row.patch_sha256), "the patch of a finished submission stays").toBe(true);
    // The store is full with the two finished patches. A new upload of a new lease must work.
    ctx.config.maxStoreBytes = blobs.reduce((sum, row) => sum + Number(row.bytes), 0);
    t.advance(1801);                                       // the repair window of bob on unit 2 ends
    await sweepHolds(ctx);
    const next = await takeUnit(t, cat);
    expect((await upload(next.lease, "a new patch after the store is full")).status).toBe(200);
});

it("does not count the blob of a rejected submission against the store limit (D4, V9)", async () => {
    const { ctx, bob, cat } = t;
    const wrong = await submitPatch(t, bob, await t.f.makePatch(writeMulAsAdd));
    expect(await processNextSubmission(ctx)).toMatchObject({ kind: "checked", submission: wrong.submission, verdict: "REJECTED" });
    const bytes = Number((await ctx.db.query("SELECT bytes FROM uploads")).rows[0].bytes);
    expect(bytes).toBeGreaterThan(100);
    // The limit is smaller than the rejected blob. A small upload fits only if the rejected blob does not count.
    ctx.config.maxStoreBytes = 100;
    const next = await takeUnit(t, cat);
    expect((await upload(next.lease, Buffer.alloc(50, 0x61))).status).toBe(200);
});

it("counts the blob of an accepted submission that is not landed against the store limit (D4, V10)", async () => {
    const { ctx, ann, cat } = t;
    await acceptedSubmission(t, ann, writeMul);
    const bytes = Number((await ctx.db.query("SELECT bytes FROM uploads")).rows[0].bytes);
    // The limit has room for 10 bytes more than the accepted blob. An upload of 50 bytes must not fit.
    ctx.config.maxStoreBytes = bytes + 10;
    const next = await takeUnit(t, cat);
    const refused = await upload(next.lease, Buffer.alloc(50, 0x61));
    expect(refused.status).toBe(507);
    expect(refused.text).toMatch(/^store_full/);
    expect((await upload(next.lease, Buffer.alloc(5, 0x62))).status).toBe(200);
});

it("keeps a blob that the submission of another lease references, when the lease that uploaded it ends (R8)", async () => {
    const { ctx, ann, bob } = t;
    const a = await takeUnit(t, ann);
    const sha = shaOf((await upload(a.lease, "the same bytes for two leases")).text);
    const b = await takeUnit(t, bob);
    // Bob uploads the same bytes under his own lease (the store keeps one blob), then submits them. A submit of a
    // blob that the lease did not upload is refused (M2), so bob needs an upload record of his own.
    expect(shaOf((await upload(b.lease, "the same bytes for two leases")).text)).toBe(sha);
    await submit(ctx, b.lease.token, { patchSha256: sha, baseCommit: b.workTree.baseCommit, localCheck: "not_run" });
    await release(ctx, a.lease.token, { reason: "too_hard" });
    await removeEndedUploads(ctx);
    expect(await inStore(sha)).toBe(true);
});

// ---- The temporary files of the uploads (final review, I3) ----

const storeDir = () => path.join(t.ctx.config.dataDir, "patches");
const tmpBytes = async (): Promise<number> => {
    let total = 0;
    for (const name of await readdir(storeDir()).catch(() => [] as string[])) {
        if (name.startsWith(".tmp-")) total += (await stat(path.join(storeDir(), name)).catch(() => ({ size: 0 }))).size;
    }
    return total;
};
const until = async (ok: () => Promise<boolean>): Promise<void> => {
    for (let i = 0; i < 100 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 50));
};

/** A chunked upload that sends `bytes` bytes and then waits: the upload stays open until `destroy`. */
function openUpload(url: string, token: string, bytes: number): { destroy(): void } {
    const u = new URL(url);
    const req = http.request({
        host: u.hostname, port: u.port, path: u.pathname, method: "PUT",
        headers: { authorization: `Bearer ${token}`, "transfer-encoding": "chunked" },
    });
    req.on("error", () => {});
    req.write(Buffer.alloc(bytes, 0x61));
    return { destroy: () => req.destroy() };
}

it("a lease has one open upload at a time: a second one gets 429, and an aborted upload leaves no temporary file (I3, M04)", async () => {
    const n = await takeUnit(t, t.ann);
    const open = openUpload(n.workTree.uploadUrl, n.lease.token, 200000);
    try {
        await until(async () => (await tmpBytes()) > 0);
        expect(await tmpBytes()).toBeGreaterThan(0);
        const second = await upload(n.lease, "a second upload while the first is open");
        expect(second.status).toBe(429);
        expect(second.text).toMatch(/^upload_limit/);
    } finally {
        open.destroy();
    }
    await until(async () => (await tmpBytes()) === 0);
    expect(await tmpBytes(), "the temporary file of an aborted upload is removed").toBe(0);
    expect((await upload(n.lease, "an upload after the first one ended")).status).toBe(200);
}, 30000);

it("the temporary files of one lease stay inside its byte quota (I3)", async () => {
    t.ctx.config.maxLeaseUploadBytes = 300000;
    const n = await takeUnit(t, t.ann);
    // The quota is 300000 bytes and the patch limit is 1 MB: the upload stops at the quota (429), not at the patch limit.
    const caps: number[] = [];
    const realStage = t.ctx.store.stage.bind(t.ctx.store);
    t.ctx.store.stage = (body, max) => {
        caps.push(max);
        return realStage(body, max);
    };
    const big = await upload(n.lease, Buffer.alloc(600000, 0x61));
    expect(caps, "the hub stages at most the bytes that the quota of the lease has left").toEqual([300000]);
    expect(big.status).toBe(429);
    expect(big.text).toMatch(/^upload_limit/);
    expect(await tmpBytes()).toBe(0);
    expect((await upload(n.lease, Buffer.alloc(250000, 0x62))).status).toBe(200);
}, 30000);

it("the open uploads of all leases together hold at most the limit of the store: 507 store_full (I3)", async () => {
    t.ctx.config.maxStoreBytes = 1000;
    const a = await takeUnit(t, t.ann);
    const b = await takeUnit(t, t.bob);
    const open = openUpload(a.workTree.uploadUrl, a.lease.token, 100);
    try {
        await until(async () => (await tmpBytes()) > 0);
        const refused = await upload(b.lease, "another lease, while the first upload is open");
        expect(refused.status).toBe(507);
        expect(refused.text).toMatch(/^store_full/);
    } finally {
        open.destroy();
    }
    await until(async () => (await tmpBytes()) === 0);
    expect((await upload(b.lease, "the same upload after the first one ended")).status).toBe(200);
}, 30000);

it("an upload to a lease that is not active gets 409 and the hub does not read the body (I3, minor 7)", async () => {
    const n = await takeUnit(t, t.ann);
    await release(t.ctx, n.lease.token, { reason: "too_hard" });
    let staged = 0;
    const realStage = t.ctx.store.stage.bind(t.ctx.store);
    t.ctx.store.stage = (...args: Parameters<PatchStore["stage"]>) => {
        staged += 1;
        return realStage(...args);
    };
    const refused = await upload(n.lease, Buffer.alloc(100000, 0x61));
    expect(refused.status).toBe(409);
    expect(staged, "the body of a lease that is not active is never staged").toBe(0);
    expect(await tmpBytes()).toBe(0);
});

it("PatchStore.stage removes its temporary file when the body stream fails (M04)", async () => {
    const store = new PatchStore(storeDir(), 1024 * 1024);
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (!sent) {
                sent = true;
                controller.enqueue(new Uint8Array(1000).fill(1));
            } else {
                controller.error(new Error("the client went away"));
            }
        },
    });
    await expect(store.stage(body, 1024 * 1024)).rejects.toThrow("the client went away");
    expect((await readdir(storeDir())).filter((name) => name.startsWith(".tmp-"))).toEqual([]);
});

it("PatchStore.removeTemporaryFiles removes each .tmp-* file and nothing else", async () => {
    const store = new PatchStore(storeDir(), 1024 * 1024);
    const sha = await store.put(Buffer.from("a stored patch"));
    await writeFile(path.join(storeDir(), ".tmp-aaa"), "x");
    await writeFile(path.join(storeDir(), ".tmp-bbb"), "y");
    const before = (await readdir(storeDir())).filter((name) => !name.startsWith(".tmp-")).sort();
    expect(before).toContain(sha);
    expect(await store.removeTemporaryFiles()).toBe(2);
    expect((await readdir(storeDir())).sort()).toEqual(before);
    expect(await new PatchStore(path.join(storeDir(), "none"), 1).removeTemporaryFiles()).toBe(0);
});

it("the stored blobs and the open uploads together stay inside the limit of the store: a body over its part is not written (final recheck, minor 2)", async () => {
    t.ctx.config.maxStoreBytes = 5000;
    const a = await takeUnit(t, t.ann), b = await takeUnit(t, t.bob);
    expect((await upload(a.lease, Buffer.alloc(3000, 0x61))).status).toBe(200); // 3000 of 5000 are stored
    const staged: [number, number | undefined][] = [];
    const realStage = t.ctx.store.stage.bind(t.ctx.store);
    t.ctx.store.stage = (body, max, soft) => {
        staged.push([max, soft]);
        return realStage(body, max, soft);
    };
    const refused = await upload(b.lease, Buffer.alloc(3000, 0x62)); // a new blob: 3000 + 3000 > 5000
    expect(refused.status).toBe(507);
    expect(refused.text).toMatch(/^store_full/);
    expect(staged.map(([, soft]) => soft), "the hub writes at most the free part of the store (2000 bytes)").toEqual([2000]);
    expect(await tmpBytes()).toBe(0);
    // A blob that the store has: 3000 bytes again. It is over the free part, hashed and not written, and it passes.
    expect((await upload(b.lease, Buffer.alloc(3000, 0x61))).status).toBe(200);
    // A new blob that fits in the free part passes.
    expect((await upload(b.lease, Buffer.alloc(1500, 0x63))).status).toBe(200);
});

it("PatchStore.stage hashes a body over its soft limit, writes no file for it, and commit works only for a blob that the store has", async () => {
    const store = new PatchStore(storeDir(), 1024 * 1024);
    const body = (bytes: Buffer) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(bytes)); c.close(); } });
    const known = Buffer.alloc(500, 0x61);
    const sha = await store.put(known);
    const same = (await store.stage(body(known), 1000, 100))!;
    expect(same).toMatchObject({ sha256: sha, bytes: 500, overflowed: true });
    expect((await readdir(storeDir())).filter((name) => name.startsWith(".tmp-"))).toEqual([]);
    await expect(same.commit()).resolves.toBeUndefined();
    const fresh = (await store.stage(body(Buffer.alloc(500, 0x62)), 1000, 100))!;
    expect(fresh.overflowed).toBe(true);
    await expect(fresh.commit()).rejects.toMatchObject({ code: "store_full" });
    expect(await store.has(fresh.sha256)).toBe(false);
});
