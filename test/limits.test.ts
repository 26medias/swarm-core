// Task 11: the limits are settings of the project owner. Binary files, sizes, uploads, and check resources.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalProcessChecker } from "../src/check/localChecker";
import type { SubmissionCheckRequest } from "../src/check/checker";
import { loadConfig } from "../src/config";
import { submit } from "../src/submit";
import { hasControlChars, staticGuard } from "../src/guard";
import type { ChangedPath } from "../src/git/repository";
import { processNextSubmission } from "../src/intake";
import { landingRule, landNext } from "../src/lander";
import { rebuildProjections } from "../src/ledger";
import { parseManifest, type CheckDefinition } from "../src/manifest";
import { PatchStore } from "../src/patchStore";
import { postUnit, loadManifestAt } from "../src/units";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { chunkedUpload } from "./helpers/chunkedUpload";
import { followSteps } from "./helpers/e2e";
import { commitToMain } from "./helpers/repo";
import { projectionRows, takeUnit, wipeProjections } from "./helpers/scenario";
import { startTestServer } from "./helpers/wire";

const MB = 1024 * 1024;
const BASE_TOML = readFileSync("fixtures/calc/swarm/project.toml", "utf8");
const manifestOf = (edit: (text: string) => string = (text) => text, ceiling?: number) =>
    parseManifest(edit(BASE_TOML), ceiling === undefined ? undefined : { maxPatchBytes: ceiling });
const m = manifestOf();

const change = (file: string, over: Partial<ChangedPath> = {}): ChangedPath =>
    ({ path: file, status: "A", mode: "100644", size: 10, binary: false, ...over });
const binary = (file: string, over: Partial<ChangedPath> = {}): ChangedPath => change(file, { binary: true, size: 2 * MB, ...over });
const wide = { scopeWrite: ["assets/", "data/", "src/ops/", "tests/", "bin/"] };

describe("the manifest", () => {
    it("gives the defaults of the limits, of a binary entry, and of the resources of a check", () => {
        expect(m.limits).toEqual({ maxFileBytes: 5242880, maxPatchBytes: 209715200 });
        expect(m.contained).toEqual([
            { prefix: "data/", types: [".json"], binary: false, maxFileBytes: 52428800 },
            { prefix: "assets/", types: [".png", ".bin"], binary: true, maxFileBytes: 3145728 },
        ]);
        expect(m.checks.default).toEqual({
            id: "default", image: "node:24-slim", command: ["node", "swarm/check.mjs"], timeoutS: 120,
            memoryMb: 4096, cpus: 4, pids: 512, diskMb: 4096,
        });
    });

    it("reads the table [limits] and the resources of a check", () => {
        const text = (s: string) => s.replace("[regression]", "[limits]\nmax_file_bytes = 1000\nmax_patch_bytes = 2000\n\n[regression]")
            .replace("timeout_s = 120", "timeout_s = 120\nmemory_mb = 512\ncpus = 1.5\npids = 64\ndisk_mb = 100");
        const parsed = manifestOf(text);
        expect(parsed.limits).toEqual({ maxFileBytes: 1000, maxPatchBytes: 2000 });
        expect(parsed.checks.default).toMatchObject({ memoryMb: 512, cpus: 1.5, pids: 64, diskMb: 100 });
    });

    it("refuses a value that is not a positive number, and a key that it does not know", () => {
        const withCheckKey = (line: string) => (s: string) => s.replace("timeout_s = 120", `timeout_s = 120\n${line}`);
        expect(() => manifestOf(withCheckKey("memory_mb = 0"))).toThrow(/checks\.default\.memory_mb/);
        expect(() => manifestOf(withCheckKey("cpus = -1"))).toThrow(/checks\.default\.cpus/);
        expect(() => manifestOf(withCheckKey("pids = 1.5"))).toThrow(/checks\.default\.pids/);
        expect(() => manifestOf(withCheckKey("disk_mb = 0"))).toThrow(/checks\.default\.disk_mb/);
        expect(() => manifestOf(withCheckKey("gpus = 1"))).toThrow(/checks\.default/);
        expect(() => manifestOf((s) => s.replace("[regression]", "[limits]\nmax_file_bytes = 0\n\n[regression]"))).toThrow(/limits\.max_file_bytes/);
        expect(() => manifestOf((s) => s.replace("binary = true", "binary = 1"))).toThrow(/paths\.contained/);
        expect(() => manifestOf((s) => s.replace("max_file_bytes = 3145728", "max_file_bytes = 0"))).toThrow(/paths\.contained/);
    });

    it("refuses a max_patch_bytes above the ceiling of the hub, and uses the ceiling when the project says nothing", () => {
        const withLimit = (s: string) => s.replace("[regression]", "[limits]\nmax_patch_bytes = 2000\n\n[regression]");
        expect(() => manifestOf(withLimit, 1999)).toThrow(/limits\.max_patch_bytes/);
        expect(manifestOf(withLimit, 2000).limits.maxPatchBytes).toBe(2000);
        expect(manifestOf((s) => s, 1000).limits.maxPatchBytes).toBe(1000);
    });

    it("applies the ceiling of the hub when it reads the manifest of a commit", async () => {
        const t = await testCtx({ config: { maxPatchBytes: 4 * MB } });
        try {
            expect((await loadManifestAt(t.ctx, t.f.head)).limits.maxPatchBytes).toBe(4 * MB);
            const head = await commitToMain(t.f, async (dir) => {
                const file = path.join(dir, "swarm/project.toml");
                await writeFile(file, BASE_TOML.replace("[regression]", `[limits]\nmax_patch_bytes = ${4 * MB + 1}\n\n[regression]`));
            }, "raise the limit");
            await t.ctx.repo.headOfMain();
            await expect(loadManifestAt(t.ctx, head)).rejects.toThrow(/limits\.max_patch_bytes/);
        } finally {
            await t.drop();
        }
    });
});

describe("the guard and the binary files", () => {
    it("accepts a binary file that is added, changed, or deleted in a contained path with binary = true", () => {
        for (const status of ["A", "M"] as const) {
            expect(staticGuard([binary("assets/tex.png", { status })], wide, m)).toEqual({ ok: true, pathClass: "contained" });
        }
        expect(staticGuard([binary("assets/tex.png", { status: "D", mode: "000000", size: 0 })], wide, m)).toEqual({ ok: true, pathClass: "contained" });
        expect(staticGuard([binary("assets/deep/er/tex.bin", { size: 3 * MB })], wide, m)).toMatchObject({ ok: true });
    });

    it("refuses a binary file outside a contained path with binary = true", () => {
        const scope = { scopeWrite: ["src/ops/", "data/", "assets.png", "other/"] };
        for (const file of ["src/ops/x.png", "data/x.json", "assets.png", "other/x.png"]) {
            expect(staticGuard([binary(file)], scope, m), file).toMatchObject({ ok: false, code: "binary", path: file });
        }
        expect(staticGuard([binary("data/x.json", { status: "D", mode: "000000", size: 0 })], wide, m)).toMatchObject({ ok: false, code: "binary" });
        // A protected path under a contained prefix is a protected path, not a contained one.
        const locked = manifestOf((s) => s.replace('protected = ["bin/"]', 'protected = ["bin/", "assets/locked/"]'));
        expect(staticGuard([binary("assets/locked/x.png")], wide, locked)).toMatchObject({ ok: false, code: "binary" });
    });

    it("refuses a binary file with a type that the entry does not list, also a deleted one", () => {
        expect(staticGuard([binary("assets/a.jpg")], wide, m)).toMatchObject({ ok: false, code: "file_type", path: "assets/a.jpg" });
        expect(staticGuard([binary("assets/a.jpg", { status: "D", mode: "000000", size: 0 })], wide, m)).toMatchObject({ ok: false, code: "file_type" });
        expect(staticGuard([binary("assets/png")], wide, m)).toMatchObject({ ok: false, code: "file_type" });
    });

    it("refuses a binary file above max_file_bytes of its entry, and accepts exactly that size", () => {
        expect(staticGuard([binary("assets/a.png", { size: 3 * MB })], wide, m)).toMatchObject({ ok: true });
        expect(staticGuard([binary("assets/a.png", { size: 3 * MB + 1 })], wide, m)).toMatchObject({ ok: false, code: "too_large", path: "assets/a.png" });
        const big = manifestOf((s) => s.replace("max_file_bytes = 3145728", "max_file_bytes = 52428800"));
        expect(staticGuard([binary("assets/a.png", { size: 50 * MB })], wide, big)).toMatchObject({ ok: true });
        expect(staticGuard([binary("assets/a.png", { size: 50 * MB + 1 })], wide, big)).toMatchObject({ ok: false, code: "too_large" });
        const plain = manifestOf((s) => s.replace(/, max_file_bytes = 3145728/, ""));
        expect(staticGuard([binary("assets/a.png", { size: 50 * MB })], wide, plain)).toMatchObject({ ok: true });
        expect(staticGuard([binary("assets/a.png", { size: 50 * MB + 1 })], wide, plain)).toMatchObject({ ok: false, code: "too_large" });
    });

    it("keeps the rules of the judge, the forbidden names, and the write scope for a binary file", () => {
        const cases: [string, string, { scopeWrite: string[] }][] = [
            ["tests/units/x.png", "judge_path", wide],
            ["tests/x.png", "judge_path", wide],
            ["assets/CLAUDE.md", "forbidden_name", wide],
            ["assets/.claude/x.png", "forbidden_name", wide],
            ["assets/Package.json", "forbidden_name", wide],
            ["swarm/x.png", "forbidden_path", wide],
            ["assets/x.png", "outside_scope", { scopeWrite: ["src/ops/"] }],
        ];
        for (const [file, code, scope] of cases) {
            expect(staticGuard([binary(file)], scope, m), file).toMatchObject({ ok: false, code, path: file });
        }
    });

    it("refuses a binary file whose name has a hidden character", () => {
        for (const file of ["assets/a‮.png", "assets/a​.png", "assets/a\n.png", "assets/͏.png"]) {
            expect(staticGuard([binary(file)], wide, m), JSON.stringify(file)).toMatchObject({ ok: false, code: "forbidden_path" });
        }
    });

    it("refuses a binary file with a mode change, a symbolic link, or a submodule", () => {
        for (const mode of ["100755", "120000", "160000"]) {
            expect(staticGuard([binary("assets/a.png", { mode })], wide, m), mode).toMatchObject({ ok: false, code: "bad_mode" });
        }
    });

    it("gives the class contained to a binary file, so the landing rule treats it as contained code", () => {
        const guard = staticGuard([binary("assets/a.png"), binary("assets/b.bin")], wide, m);
        expect(guard).toEqual({ ok: true, pathClass: "contained" });
        if (!guard.ok) throw new Error("not ok");
        expect(landingRule(m, guard.pathClass)).toBe("land");
        expect(landingRule({ ...m, public: true }, guard.pathClass)).toBe("needs_review");
        // The strictest class of all paths still decides.
        expect(staticGuard([binary("assets/a.png"), change("bin/calc.mjs")], wide, m)).toEqual({ ok: true, pathClass: "protected" });
    });

    it("lets a binary file of the owner pass only in a contained path with binary = true", () => {
        const owner = { owner: true };
        expect(staticGuard([binary("assets/a.png")], { scopeWrite: [] }, m, owner)).toEqual({ ok: true, pathClass: "contained" });
        expect(staticGuard([binary("src/ops/a.png")], { scopeWrite: [] }, m, owner)).toMatchObject({ ok: false, code: "binary" });
        expect(staticGuard([binary("assets/a.png", { size: 3 * MB + 1 })], { scopeWrite: [] }, m, owner)).toMatchObject({ ok: false, code: "too_large" });
    });

    it("uses max_file_bytes of [limits] for a text file", () => {
        expect(staticGuard([change("src/ops/mul.mjs", { size: 5 * MB })], wide, m)).toMatchObject({ ok: true });
        expect(staticGuard([change("src/ops/mul.mjs", { size: 5 * MB + 1 })], wide, m)).toMatchObject({ ok: false, code: "too_large" });
        const small = manifestOf((s) => s.replace("[regression]", "[limits]\nmax_file_bytes = 1000\n\n[regression]"));
        expect(staticGuard([change("src/ops/mul.mjs", { size: 1000 })], wide, small)).toMatchObject({ ok: true });
        expect(staticGuard([change("src/ops/mul.mjs", { size: 1001 })], wide, small)).toMatchObject({ ok: false, code: "too_large" });
    });

    it("still refuses a hidden character in the content of a text file", () => {
        const contents = new Map([["src/ops/mul.mjs", Buffer.from("a‮b")]]);
        expect(hasControlChars(contents.get("src/ops/mul.mjs")!)).toBe(true);
        expect(staticGuard([change("src/ops/mul.mjs")], wide, m, { contents })).toMatchObject({ ok: false, code: "control_chars" });
    });
});

describe("the real check of a patch with a binary file", () => {
    let t: TestCtx;
    beforeEach(async () => { t = await testCtx(); });
    afterEach(async () => { await t.drop(); });

    const writeBinary = (file: string, content: Buffer) => async (dir: string) => {
        await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
        await writeFile(path.join(dir, file), content);
    };
    const request = (patch: Buffer, scopeWrite: string[]): SubmissionCheckRequest => ({
        baseCommit: t.f.head, patch, bundle: null, unit: { id: "U-calc-0003", scopeWrite }, manifest: t.manifest,
        check: t.manifest.checks.default, expectedTests: [],
    });
    const verdictOf = async (file: string, content: Buffer, scopeWrite = ["assets/", "data/", "src/ops/"]) =>
        t.ctx.checker.checkSubmission(request(await t.f.makePatch(writeBinary(file, content)), scopeWrite));
    const random = randomBytes(2 * MB);

    it("accepts a random binary file in an asset path", async () => {
        expect(await verdictOf("assets/tex.png", random)).toMatchObject({ class: "ACCEPTED", pathClass: "contained" });
    });

    it("refuses the same file in a path with no binary = true, with the code binary", async () => {
        expect(await verdictOf("data/blob.json", random)).toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "binary" });
        expect(await verdictOf("src/ops/blob.png", random)).toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "binary" });
    });

    it("refuses a wrong extension, and a file above max_file_bytes", async () => {
        expect(await verdictOf("assets/tex.jpg", random)).toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "file_type" });
        expect(await verdictOf("assets/big.png", randomBytes(3 * MB + 1))).toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "too_large" });
        expect(await verdictOf("assets/edge.png", randomBytes(3 * MB))).toMatchObject({ class: "ACCEPTED" });
    });

    it("refuses a binary file at a judge path, with a forbidden name, or outside the scope of the unit", async () => {
        expect(await verdictOf("tests/tex.png", random, ["tests/"])).toMatchObject({ guardCode: "judge_path" });
        expect(await verdictOf("assets/CLAUDE.md", random)).toMatchObject({ guardCode: "forbidden_name" });
        expect(await verdictOf("assets/tex.png", random, ["src/ops/"])).toMatchObject({ guardCode: "outside_scope" });
    });

    it("refuses a binary file whose name has a hidden character", async () => {
        expect(await verdictOf("assets/tex‮.png", random)).toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "forbidden_path" });
    });

    it("refuses a mode change of a binary file", async () => {
        const patch = await t.f.makePatch(async (dir) => {
            await writeBinary("assets/run.png", random)(dir);
            await (await import("node:fs/promises")).chmod(path.join(dir, "assets/run.png"), 0o755);
        });
        expect(await t.ctx.checker.checkSubmission(request(patch, ["assets/"]))).toMatchObject({ guardCode: "bad_mode" });
    });
});

describe("a binary file through the upload, the intake, and the lander", () => {
    let t: TestCtx;
    let server: { url: string; close(): Promise<void> };
    beforeEach(async () => {
        t = await testCtx({ config: { maxPatchBytes: 64 * MB, maxLeaseUploadBytes: 64 * MB } });
        await postUnit(t.ctx, t.owner.id, { ...t.unit3, id: "U-calc-0007", scopeWrite: ["assets/", "data/"] }, []);
        server = await startTestServer(t.ctx);
    });
    afterEach(async () => {
        await server.close();
        await t.drop();
    });

    const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
    const SECRET = randomBytes(2 * MB);

    async function land(file: string, content: Buffer) {
        const patch = await t.f.makePatch(async (dir) => {
            await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
            await writeFile(path.join(dir, file), content);
        });
        const n = await takeUnit(t, t.ann);
        const up = await fetch(n.workTree.uploadUrl, { method: "PUT", body: new Uint8Array(patch), headers: { authorization: `Bearer ${n.lease.token}` } });
        expect(up.status).toBe(200);
        const { patch_sha256 } = (await up.json()) as { patch_sha256: string };
        expect(patch_sha256).toBe(sha256(patch));
        const s = await submit(t.ctx, n.lease.token, { patchSha256: patch_sha256, baseCommit: n.workTree.baseCommit, localCheck: "passed" });
        return { submission: s.submission, checked: await processNextSubmission(t.ctx), patch };
    }

    it("lands a 2 MB random file, and the file on main has the same SHA-256", async () => {
        const { submission, checked } = await land("assets/tex.png", SECRET);
        expect(checked).toEqual({ kind: "checked", submission, verdict: "ACCEPTED" });
        const landed = await landNext(t.ctx);
        expect(landed).toMatchObject({ kind: "landed", submission });
        const head = await t.ctx.repo.headOfMain();
        const onMain = await t.ctx.repo.readFile(head, "assets/tex.png");
        expect(onMain).not.toBeNull();
        expect(sha256(onMain!)).toBe(sha256(SECRET));
        expect(onMain!.equals(SECRET)).toBe(true);
    }, 60000);

    it("refuses the same file in a path with no binary = true", async () => {
        const { submission, checked } = await land("data/tex.json", SECRET);
        expect(checked).toEqual({ kind: "checked", submission, verdict: "REJECTED" });
        const verdict = (await t.ctx.db.query("SELECT reason, guard_code FROM verdicts WHERE submission = $1", [submission])).rows[0];
        expect(verdict).toEqual({ reason: "guard", guard_code: "binary" });
        expect(await t.ctx.repo.readFile(await t.ctx.repo.headOfMain(), "data/tex.json")).toBeNull();
    }, 60000);

    it("keeps the content of the file out of the ledger, the verdicts, the check logs, and the inbox", async () => {
        await land("assets/tex.png", SECRET);
        await landNext(t.ctx);
        const marks = [SECRET.subarray(0, 48), SECRET.subarray(1000, 1048)].flatMap((piece) => [
            piece.toString("base64"), piece.toString("hex"), piece.toString("latin1"),
        ]);
        for (const table of ["ledger", "verdicts", "check_logs", "inbox", "alerts", "submissions", "units", "uploads"]) {
            const text = JSON.stringify((await t.ctx.db.query(`SELECT * FROM ${table}`)).rows);
            expect(text, table).not.toContain("GIT binary patch");
            for (const mark of marks) expect(text, table).not.toContain(mark);
        }
    }, 60000);

    it("gives the same tables after a rebuild from the ledger that follows a binary landing", async () => {
        await land("assets/tex.png", SECRET);
        expect((await landNext(t.ctx)).kind).toBe("landed");
        const before = await projectionRows(t);
        expect(before.submissions.map((row) => row.state)).toEqual(["landed"]);
        await wipeProjections(t);
        await rebuildProjections(t.ctx.db);
        const after = await projectionRows(t);
        const different = Object.keys(before).filter((table) => JSON.stringify(before[table]) !== JSON.stringify(after[table]));
        expect(different).toEqual([]);
    }, 60000);
});

describe("the size of a patch at the upload", () => {
    let t: TestCtx;
    let server: { url: string; close(): Promise<void> } | undefined;
    let before: string[];
    afterEach(async () => {
        await server?.close();
        server = undefined;
        await t.drop();
    });

    const put = (lease: { workTree: { uploadUrl: string }; lease: { token: string } }, body: Buffer) =>
        fetch(lease.workTree.uploadUrl, { method: "PUT", body: new Uint8Array(body), headers: { authorization: `Bearer ${lease.lease.token}` } });
    /** The files that the uploads of the test added to the store (the bundles of the units are not in it). */
    const added = async (): Promise<string[]> =>
        (await readdir(path.join(t.ctx.config.dataDir, "patches")).catch(() => [])).filter((name) => !before.includes(name));

    async function setup(limit: number | null) {
        t = await testCtx({ config: { maxPatchBytes: 8 * MB, maxLeaseUploadBytes: 64 * MB } });
        if (limit !== null) {
            await commitToMain(t.f, async (dir) => {
                await writeFile(path.join(dir, "swarm/project.toml"), BASE_TOML.replace("[regression]", `[limits]\nmax_patch_bytes = ${limit}\n\n[regression]`));
            }, "set the limit");
        }
        await t.postFixtureUnits();
        server = await startTestServer(t.ctx);
        before = await readdir(path.join(t.ctx.config.dataDir, "patches")).catch(() => []);
        return takeUnit(t, t.ann);
    }

    it("refuses a patch above max_patch_bytes of the manifest with 413, and accepts exactly that size", async () => {
        const n = await setup(1000);
        expect((await put(n, Buffer.alloc(1001, 0x61))).status).toBe(413);
        expect(await added()).toEqual([]);
        expect((await put(n, Buffer.alloc(1000, 0x61))).status).toBe(200);
        expect(await added()).toHaveLength(1);
    });

    it("refuses a chunked body above max_patch_bytes with 413 and leaves no file in the store", async () => {
        const n = await setup(100 * 1024);
        const r = await chunkedUpload(n.workTree.uploadUrl, { authorization: `Bearer ${n.lease.token}` }, 4 * MB);
        expect(r.status === 413 || r.closed, `status ${r.status}, closed ${r.closed}`).toBe(true);
        expect(r.sent).toBeLessThan(4 * MB);
        expect(await added()).toEqual([]);
    });

    it("uses the ceiling of the hub when the manifest has no [limits]", async () => {
        const n = await setup(null);
        expect((await put(n, Buffer.alloc(8 * MB + 1, 0x61))).status).toBe(413);
        expect((await put(n, Buffer.alloc(8 * MB, 0x61))).status).toBe(200);
    });

    it("leaves no temporary file in the store after a refused upload of a lease that is not active", async () => {
        const n = await setup(null);
        await t.ctx.db.query("UPDATE leases SET state = 'released' WHERE id = $1", [n.lease.id]);
        expect((await put(n, Buffer.alloc(1000, 0x61))).status).toBe(409);
        expect(await added()).toEqual([]);
    });

    it("stores a streamed body under the SHA-256 of its bytes, with no temporary file left", async () => {
        t = await testCtx();
        const store = new PatchStore(path.join(t.ctx.config.dataDir, "streamed"), 10 * MB);
        const bytes = randomBytes(3 * MB);
        const staged = await store.stage(new Response(new Uint8Array(bytes)).body, 10 * MB);
        expect(staged).not.toBeNull();
        expect(staged!.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
        expect(staged!.bytes).toBe(bytes.length);
        await staged!.commit();
        expect((await store.get(staged!.sha256))!.equals(bytes)).toBe(true);
        expect(await readdir(path.join(t.ctx.config.dataDir, "streamed"))).toEqual([staged!.sha256]);
        const refused = await store.stage(new Response(new Uint8Array(bytes)).body, 1 * MB);
        expect(refused).toBeNull();
        expect(await readdir(path.join(t.ctx.config.dataDir, "streamed"))).toEqual([staged!.sha256]);
    });
});

describe("the configuration of the hub", () => {
    const base = { DATABASE_URL: "postgres://x", SWARM_REPO: "/r.git", SWARM_SECRET: "s".repeat(32) };

    it("has the generous defaults", () => {
        const config = loadConfig(base);
        expect(config.maxPatchBytes).toBe(209715200);
        expect(config.maxLeaseUploadBytes).toBe(536870912);
        expect(config.maxStoreBytes).toBe(21474836480);
        expect(config.checkCeilings).toEqual({ memoryMb: 4096, cpus: 4, diskMb: 4096 });
    });

    it("reads the ceilings from the environment and names the variable of a bad value", () => {
        const config = loadConfig({
            ...base, SWARM_MAX_PATCH_BYTES: "1000", SWARM_CHECK_MAX_MEMORY_MB: "8192", SWARM_CHECK_MAX_CPUS: "8", SWARM_CHECK_MAX_DISK_MB: "10000",
        });
        expect(config.maxPatchBytes).toBe(1000);
        expect(config.checkCeilings).toEqual({ memoryMb: 8192, cpus: 8, diskMb: 10000 });
        expect(() => loadConfig({ ...base, SWARM_MAX_PATCH_BYTES: "0" })).toThrow("SWARM_MAX_PATCH_BYTES");
        expect(() => loadConfig({ ...base, SWARM_CHECK_MAX_MEMORY_MB: "x" })).toThrow("SWARM_CHECK_MAX_MEMORY_MB");
        expect(() => loadConfig({ ...base, SWARM_CHECK_MAX_CPUS: "0" })).toThrow("SWARM_CHECK_MAX_CPUS");
        expect(() => loadConfig({ ...base, SWARM_CHECK_MAX_DISK_MB: "-1" })).toThrow("SWARM_CHECK_MAX_DISK_MB");
    });
});

describe("the resources of a check container", () => {
    let t: TestCtx;
    beforeEach(async () => { t = await testCtx(); });
    afterEach(async () => { await t.drop(); });

    const verdictWriter = `require("fs").writeFileSync(process.env.SWARM_VERDICT_FILE, JSON.stringify({schema:"swarm-verdict/1",nonce:process.env.SWARM_NONCE,tests:[{id:"t",outcome:"passed"}]}));`;
    const check = (over: Partial<CheckDefinition> = {}): CheckDefinition =>
        ({ id: "x", image: "node:24-slim", command: ["node", "-e", verdictWriter], timeoutS: 30, ...over });
    const valueOf = (args: string[], flag: string): string => args[args.indexOf(flag) + 1];

    async function run(def: CheckDefinition, options: ConstructorParameters<typeof LocalProcessChecker>[1] = {}) {
        let args: string[] = [];
        const lines: string[] = [];
        const checker = new LocalProcessChecker(t.f.repo, { sandbox: "docker", log: (line) => lines.push(line), ...options, onDockerRun: (a) => { args = a; } });
        const verdict = await checker.checkCommit({ commit: t.f.head, check: def });
        return { args, lines, verdict };
    }

    it("gives the defaults 4096 MB, 4 CPUs, and 512 processes when the check has no value", async () => {
        const { args, lines, verdict } = await run(check());
        expect(verdict.class).toBe("ACCEPTED");
        expect([valueOf(args, "--memory"), valueOf(args, "--cpus"), valueOf(args, "--pids-limit")]).toEqual(["4096m", "4", "512"]);
        expect(lines).toEqual([]);
    }, 60000);

    it("gives the values of the manifest", async () => {
        const { args, lines } = await run(check({ memoryMb: 512, cpus: 1.5, pids: 64, diskMb: 100 }));
        expect([valueOf(args, "--memory"), valueOf(args, "--cpus"), valueOf(args, "--pids-limit")]).toEqual(["512m", "1.5", "64"]);
        expect(lines).toEqual([]);
    }, 60000);

    it("cuts the memory and the CPUs to the ceilings, and writes one log line", async () => {
        const { args, lines } = await run(check({ memoryMb: 16384, cpus: 16, pids: 9000, diskMb: 99999 }), { ceilings: { memoryMb: 1024, cpus: 2, diskMb: 50 } });
        expect([valueOf(args, "--memory"), valueOf(args, "--cpus"), valueOf(args, "--pids-limit")]).toEqual(["1024m", "2", "9000"]);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("memory_mb 16384 to 1024");
        expect(lines[0]).toContain("cpus 16 to 2");
        expect(lines[0]).toContain("disk_mb 99999 to 50");
        expect(lines[0]).not.toContain("pids");
    }, 60000);

    it("does not cut a value that is not above its ceiling", async () => {
        const { args, lines } = await run(check({ memoryMb: 1024, cpus: 2 }), { ceilings: { memoryMb: 1024, cpus: 2, diskMb: 4096 } });
        expect([valueOf(args, "--memory"), valueOf(args, "--cpus")]).toEqual(["1024m", "2"]);
        expect(lines).toEqual([]);
    }, 60000);

    it("limits the growth of /work to disk_mb of the check, cut to the ceiling", async () => {
        const writer = (megabytes: number) => `require("fs").writeFileSync("/work/big", Buffer.alloc(${megabytes * MB}, 0x61)); setTimeout(() => {}, 60000);`;
        const disk = { intervalMs: 100 };
        // The manifest limit of 8 MB applies, and the ceiling of 4096 MB does not cut it.
        const own = await run(check({ command: ["node", "-e", writer(32)], diskMb: 8 }), { disk });
        expect(own.verdict).toMatchObject({ class: "REJECTED", reason: "resource", failures: [{ name: "disk_limit" }] });
        // The manifest asks 4096 MB, the ceiling is 8 MB: the ceiling applies.
        const cut = await run(check({ command: ["node", "-e", writer(32)], diskMb: 4096 }), { disk, ceilings: { memoryMb: 4096, cpus: 4, diskMb: 8 } });
        expect(cut.verdict).toMatchObject({ class: "REJECTED", reason: "resource", failures: [{ name: "disk_limit" }] });
        expect(cut.lines).toHaveLength(1);
        expect(cut.lines[0]).toContain("disk_mb 4096 to 8");
        // A check under its limit still passes.
        const fine = await run(check({ command: ["node", "-e", `require("fs").writeFileSync("/work/ok", Buffer.alloc(${2 * MB}, 0x61)); ${verdictWriter}`], diskMb: 8 }), { disk });
        expect(fine.verdict.class).toBe("ACCEPTED");
    }, 120000);
});

describe("the steps of the agent", () => {
    let t: TestCtx;
    let server: { url: string; close(): Promise<void> };
    beforeEach(async () => {
        t = await testCtx({ config: { maxPatchBytes: 64 * MB, maxLeaseUploadBytes: 64 * MB } });
        await postUnit(t.ctx, t.owner.id, { ...t.unit3, id: "U-calc-0007", scopeWrite: ["assets/"] }, []);
        server = await startTestServer(t.ctx);
    });
    afterEach(async () => {
        await server.close();
        await t.drop();
    });

    it("make a patch that includes a binary file: it lands, and the file on main has the same SHA-256", async () => {
        const content = randomBytes(2 * MB);
        const n = await takeUnit(t, t.ann);
        const done = await followSteps(n, async (work) => {
            await mkdir(path.join(work, "assets"), { recursive: true });
            await writeFile(path.join(work, "assets/tex.png"), content);
        });
        try {
            const submitted = await submit(t.ctx, n.lease.token, { patchSha256: done.patchSha256, baseCommit: n.workTree.baseCommit, localCheck: "passed" });
            expect(await processNextSubmission(t.ctx)).toEqual({ kind: "checked", submission: submitted.submission, verdict: "ACCEPTED" });
            expect(await landNext(t.ctx)).toMatchObject({ kind: "landed" });
            const onMain = await t.ctx.repo.readFile(await t.ctx.repo.headOfMain(), "assets/tex.png");
            expect(createHash("sha256").update(onMain!).digest("hex")).toBe(createHash("sha256").update(content).digest("hex"));
        } finally {
            await rm(done.dir, { recursive: true, force: true });
        }
    }, 120000);

    it("send the patch from a file, so the shell does not hold it in memory", async () => {
        const n = await takeUnit(t, t.ann);
        expect(n.workTree.steps[6]).toContain("--binary");
        expect(n.workTree.steps[6]).toContain(" -T ");
        expect(n.workTree.steps[6]).not.toContain("--data-binary");
        expect(n.workTree.steps[6]).toContain(n.workTree.uploadUrl);
    });
});
