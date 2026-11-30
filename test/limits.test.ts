// Task 11: the limits are settings of the project owner. Binary files, sizes, uploads, and check resources.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalProcessChecker } from "../src/check/localChecker";
import { classifyApplyFailure, LocalGitRepository, type GitResult } from "../src/git/localRepo";
import type { SubmissionCheckRequest } from "../src/check/checker";
import { ownerChange, ownerRevert } from "../src/changes";
import { loadConfig } from "../src/config";
import { submit } from "../src/submit";
import { binaryEntryHidesText, guardReadsContent, hasControlChars, staticGuard } from "../src/guard";
import type { ChangedPath } from "../src/git/repository";
import { processNextSubmission } from "../src/intake";
import { landingRule, landNext } from "../src/lander";
import { rebuildProjections } from "../src/ledger";
import { maxApplyFileBytes, parseManifest, type CheckDefinition } from "../src/manifest";
import { PatchStore } from "../src/patchStore";
import { postUnit, loadManifestAt } from "../src/units";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { chunkedUpload } from "./helpers/chunkedUpload";
import { followSteps } from "./helpers/e2e";
import { deltaBomb, largestFile, literalBomb } from "./helpers/bomb";
import { applyFaultsOnce, spyChains } from "./helpers/faults";
import { commitToMain } from "./helpers/repo";
import { acceptedSubmission, latestVerdict, ownerPatch, projectionRows, submissionState, takeUnit, wipeProjections } from "./helpers/scenario";
import { writeMul, writeSub } from "./helpers/edits";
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

    it("cuts a max_patch_bytes above the ceiling of the hub and says so, and uses the ceiling when the project says nothing", () => {
        const withLimit = (s: string) => s.replace("[regression]", "[limits]\nmax_patch_bytes = 2000\n\n[regression]");
        const cut = manifestOf(withLimit, 1999);
        expect(cut.limits.maxPatchBytes).toBe(1999);
        expect(cut.cuts).toEqual(["limits.max_patch_bytes"]);
        expect(manifestOf(withLimit, 2000).limits.maxPatchBytes).toBe(2000);
        expect(manifestOf(withLimit, 2000).cuts).toEqual([]);
        expect(manifestOf((s) => s, 1000).limits.maxPatchBytes).toBe(1000);
        // The check of an owner change of the manifest is strict: an error, not a cut.
        expect(() => parseManifest(withLimit(BASE_TOML), { maxPatchBytes: 1999, strict: true })).toThrow(/limits\.max_patch_bytes: 2000 is above the limit of the hub, 1999/);
    });

    it("cuts max_file_bytes, of the text and of a binary entry, to the file ceiling of the hub", () => {
        const text = (s: string) => s.replace("[regression]", "[limits]\nmax_file_bytes = 9007199254740991\n\n[regression]")
            .replace("max_file_bytes = 3145728", "max_file_bytes = 9007199254740991");
        const parsed = parseManifest(text(BASE_TOML), { maxFileBytes: 1 * MB });
        expect(parsed.limits.maxFileBytes).toBe(1 * MB);
        expect(parsed.contained[1].maxFileBytes).toBe(1 * MB);
        expect(parsed.cuts).toEqual(["limits.max_file_bytes", "paths.contained[assets/].max_file_bytes"]);
        // The default of a binary entry (50 MB) and of the text (5 MB) never goes above the ceiling.
        expect(parseManifest(BASE_TOML.replace(", max_file_bytes = 3145728", ""), { maxFileBytes: 1 * MB }).contained[1].maxFileBytes).toBe(1 * MB);
        expect(() => parseManifest(text(BASE_TOML), { maxFileBytes: 1 * MB, strict: true })).toThrow(/max_file_bytes/);
        expect(maxApplyFileBytes(m)).toBe(5242880);
        expect(maxApplyFileBytes(parseManifest(BASE_TOML.replace("max_file_bytes = 3145728", "max_file_bytes = 9000000")))).toBe(9000000);
    });

    it("forbids the directory swarm/ always, also when the manifest omits it", () => {
        const open = manifestOf((s) => s.replace('forbidden = ["swarm/", ".github/",', 'forbidden = [".github/",'));
        expect(open.forbidden).toContain("swarm/");
        expect(staticGuard([change("swarm/project.toml", { status: "M" })], { scopeWrite: ["swarm/"] }, open))
            .toMatchObject({ ok: false, code: "forbidden_path", path: "swarm/project.toml" });
    });

    it("refuses cpus under 0.01 (Docker refuses it)", () => {
        const withCpus = (v: string) => (s: string) => s.replace("timeout_s = 120", `timeout_s = 120\ncpus = ${v}`);
        expect(() => manifestOf(withCpus("0.001"))).toThrow(/checks\.default\.cpus/);
        expect(manifestOf(withCpus("0.01")).checks.default.cpus).toBe(0.01);
    });

    it("applies the ceiling of the hub when it reads the manifest of a commit: a cut with a log line, not an error", async () => {
        const t = await testCtx({ config: { maxPatchBytes: 4 * MB } });
        const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        try {
            expect((await loadManifestAt(t.ctx, t.f.head)).limits.maxPatchBytes).toBe(4 * MB);
            const head = await commitToMain(t.f, async (dir) => {
                const file = path.join(dir, "swarm/project.toml");
                await writeFile(file, BASE_TOML.replace("[regression]", `[limits]\nmax_patch_bytes = ${4 * MB + 1}\n\n[regression]`));
            }, "raise the limit");
            await t.ctx.repo.headOfMain();
            expect((await loadManifestAt(t.ctx, head)).limits.maxPatchBytes).toBe(4 * MB);
            const lines = spy.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("manifest at "));
            expect(lines).toEqual([`manifest at ${head}: limits.max_patch_bytes cut to the ceilings of the hub\n`]);
        } finally {
            spy.mockRestore();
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

    it("refuses a modified binary file above max_file_bytes of its entry, as it refuses an added one", () => {
        for (const status of ["A", "M"] as const) {
            expect(staticGuard([binary("assets/tex.png", { status, size: 3 * MB + 1 })], wide, m), status).toMatchObject({ ok: false, code: "too_large", path: "assets/tex.png" });
            expect(staticGuard([binary("assets/tex.png", { status, size: 3 * MB })], wide, m), status).toMatchObject({ ok: true });
        }
    });

    it("gives the hidden-character rule to a text file in a binary entry (a text type with a NUL byte is binary for Git)", () => {
        const contents = (name: string, bytes: Buffer) => ({ contents: new Map([[name, bytes]]) });
        const hidden = "const role = \"user\u202e\u2066 // admin\";\n";
        // No NUL byte, and Git still calls it binary (for example a `.gitattributes` rule in the patch): the content is read.
        expect(staticGuard([binary("assets/x.bin")], wide, m, contents("assets/x.bin", Buffer.from(hidden)))).toMatchObject({ ok: false, code: "control_chars" });
        // The case of the review: a NUL byte makes the file binary, and a hidden character is in the text.
        expect(staticGuard([binary("assets/x.bin")], wide, m, contents("assets/x.bin", Buffer.from(`${hidden}\0`)))).toMatchObject({ ok: false, code: "control_chars" });
        // A real binary file is not UTF-8: it is not read as text.
        const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]), randomBytes(64)]);
        expect(staticGuard([binary("assets/x.png")], wide, m, contents("assets/x.png", png))).toMatchObject({ ok: true });
        // Clean text in a binary entry is accepted.
        expect(staticGuard([binary("assets/x.bin")], wide, m, contents("assets/x.bin", Buffer.from("plain text\n")))).toMatchObject({ ok: true });
    });

    it("reads the content of a binary file only when its entry allows it and the size fits", () => {
        expect(guardReadsContent(binary("assets/x.bin"), m)).toBe(true);
        expect(guardReadsContent(binary("assets/x.bin", { size: 3 * MB + 1 }), m)).toBe(false);
        expect(guardReadsContent(binary("assets/x.bin", { status: "D", mode: "000000", size: 0 }), m)).toBe(false);
        expect(guardReadsContent(binary("data/x.json"), m)).toBe(false);
        expect(guardReadsContent(binary("src/ops/x.png"), m)).toBe(false);
        expect(guardReadsContent(change("data/x.json"), m)).toBe(true);
    });

    it("refuses a binary file in a binary entry with a text type and a hidden character, in the real check", async () => {
        const t = await testCtx();
        try {
            const manifest = parseManifest(BASE_TOML.replace('types = [".png", ".bin"]', 'types = [".png", ".bin", ".json"]'));
            const patch = await t.f.makePatch(async (dir) => {
                await mkdir(path.join(dir, "assets"), { recursive: true });
                await writeFile(path.join(dir, "assets/config.json"), '{"role": "user\u202e\u2066"}\n\0');
            });
            const verdict = await t.ctx.checker.checkSubmission({
                baseCommit: t.f.head, patch, bundle: null, unit: { id: "U-calc-0003", scopeWrite: ["assets/"] }, manifest,
                check: manifest.checks.default, expectedTests: [],
            });
            expect(verdict).toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "control_chars" });
        } finally {
            await t.drop();
        }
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

    it("refuses an existing asset that a patch grows above max_file_bytes of its entry (status M)", async () => {
        const base = await commitToMain(t.f, writeBinary("assets/grow.png", randomBytes(1 * MB)), "a 1 MB asset");
        await t.ctx.repo.headOfMain();
        const grow = async (bytes: number) => t.ctx.checker.checkSubmission({
            ...request(await t.f.makePatchAt(base, writeBinary("assets/grow.png", randomBytes(bytes))), ["assets/"]), baseCommit: base,
        });
        expect(await grow(4 * MB)).toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "too_large" });
        expect(await grow(2 * MB)).toMatchObject({ class: "ACCEPTED" });
    }, 60000);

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
        expect(config.maxFileBytes).toBe(209715200);
        expect(config.maxBatchBytes).toBe(419430400);
        expect(config.checkCeilings).toEqual({ memoryMb: 4096, cpus: 4, pids: 4096, diskMb: 4096 });
    });

    it("reads the ceilings from the environment and names the variable of a bad value", () => {
        const config = loadConfig({
            ...base, SWARM_MAX_PATCH_BYTES: "1000", SWARM_CHECK_MAX_MEMORY_MB: "8192", SWARM_CHECK_MAX_CPUS: "8", SWARM_CHECK_MAX_DISK_MB: "10000",
            SWARM_CHECK_MAX_PIDS: "100", SWARM_MAX_FILE_BYTES: "2000", SWARM_BATCH_MAX_BYTES: "3000",
        });
        expect(config.maxPatchBytes).toBe(1000);
        expect(config.maxFileBytes).toBe(2000);
        expect(config.maxBatchBytes).toBe(3000);
        expect(config.checkCeilings).toEqual({ memoryMb: 8192, cpus: 8, pids: 100, diskMb: 10000 });
        expect(() => loadConfig({ ...base, SWARM_CHECK_MAX_PIDS: "0" })).toThrow("SWARM_CHECK_MAX_PIDS");
        expect(() => loadConfig({ ...base, SWARM_MAX_FILE_BYTES: "x" })).toThrow("SWARM_MAX_FILE_BYTES");
        expect(() => loadConfig({ ...base, SWARM_BATCH_MAX_BYTES: "0" })).toThrow("SWARM_BATCH_MAX_BYTES");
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
        const { args, lines } = await run(check({ memoryMb: 16384, cpus: 16, pids: 9000, diskMb: 99999 }), { ceilings: { memoryMb: 1024, cpus: 2, pids: 1000, diskMb: 50 } });
        expect([valueOf(args, "--memory"), valueOf(args, "--cpus"), valueOf(args, "--pids-limit")]).toEqual(["1024m", "2", "1000"]);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("memory_mb 16384 to 1024");
        expect(lines[0]).toContain("cpus 16 to 2");
        expect(lines[0]).toContain("pids 9000 to 1000");
        expect(lines[0]).toContain("disk_mb 99999 to 50");
    }, 60000);

    it("does not cut a value that is not above its ceiling", async () => {
        const { args, lines } = await run(check({ memoryMb: 1024, cpus: 2 }), { ceilings: { memoryMb: 1024, cpus: 2, pids: 4096, diskMb: 4096 } });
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

describe("the apply of a patch runs with limits for memory and file size", () => {
    let t: TestCtx;
    beforeEach(async () => { t = await testCtx(); });
    afterEach(async () => { await t.drop(); });

    const scratch = () => (t.f.repo as unknown as { scratchDir: string }).scratchDir;
    /** A commit on main with `assets/src.bin` of 64 KiB, the base of a delta. */
    async function withAsset(): Promise<{ base: string; src: Buffer }> {
        const src = randomBytes(65536);
        const base = await commitToMain(t.f, async (dir) => {
            await mkdir(path.join(dir, "assets"), { recursive: true });
            await writeFile(path.join(dir, "assets/src.bin"), src);
        }, "a 64 KiB asset");
        await t.ctx.repo.headOfMain();
        return { base, src };
    }
    /** Runs `work` and gives the largest file that the hub wrote in its scratch directory while it ran. */
    async function peakOf<T>(work: () => Promise<T>): Promise<{ result: T; peak: number }> {
        let peak = 0;
        const timer = setInterval(() => { peak = Math.max(peak, largestFile(scratch())); }, 5);
        try {
            return { result: await work(), peak };
        } finally {
            clearInterval(timer);
        }
    }

    it("buildCommit stops a delta bomb of 241 bytes at the file size limit, reports tooLarge, and leaves no file", async () => {
        const { base, src } = await withAsset();
        const bomb = deltaBomb("assets/src.bin", src, 16384); // 1 GiB result
        expect(bomb.length).toBeLessThan(1000);
        const { result, peak } = await peakOf(() => t.f.repo.buildCommit(base, [bomb], "x", { maxFileBytes: MB }));
        expect(result).toEqual({ ok: false, failedIndex: 0, tooLarge: true });
        expect(peak).toBeLessThanOrEqual(2 * MB + 65536); // the limit + 1 MiB, never 1 GiB
        expect((await readdir(scratch())).filter((name) => name.startsWith("wt-"))).toEqual([]);
    }, 60000);

    it("buildCommit stops a literal bomb (a patch of under 1 MB that inflates to 300 MiB) at the memory limit", async () => {
        const { base } = await withAsset();
        const bomb = literalBomb("assets/big.bin", 300 * MB);
        expect(bomb.length).toBeLessThan(2 * MB);
        expect(await t.f.repo.buildCommit(base, [bomb], "x", { maxFileBytes: MB })).toEqual({ ok: false, failedIndex: 0, tooLarge: true });
    }, 60000);

    it("buildChain reports tooLarge with the item and the patch, and the patch that does not apply is not tooLarge", async () => {
        const { base, src } = await withAsset();
        const good = await t.f.makePatchAt(base, async (dir) => {
            await mkdir(path.join(dir, "src/ops"), { recursive: true });
            await writeFile(path.join(dir, "src/ops/a.mjs"), "export default 1;\n");
        });
        const bomb = deltaBomb("assets/src.bin", src, 16384);
        expect(await t.f.repo.buildChain(base, [{ patches: [good], message: "a" }, { patches: [bomb], message: "b" }], { maxFileBytes: MB }))
            .toEqual({ ok: false, failedItem: 1, failedPatch: 0, tooLarge: true });
        // The same new file twice is a conflict, not a limit.
        const twice = await t.f.repo.buildChain(base, [{ patches: [good, good], message: "a" }], { maxFileBytes: MB });
        expect(twice).toEqual({ ok: false, failedItem: 0, failedPatch: 1 });
    }, 60000);

    it("applies a patch whose binary file has exactly max_file_bytes of random bytes (the object is a little larger than the file)", async () => {
        const { base } = await withAsset();
        const content = randomBytes(2 * MB);
        const patch = await t.f.makePatchAt(base, async (dir) => {
            await mkdir(path.join(dir, "assets"), { recursive: true });
            await writeFile(path.join(dir, "assets/exact.png"), content);
        });
        const built = await t.f.repo.buildCommit(base, [patch], "x", { maxFileBytes: 2 * MB });
        expect(built).toMatchObject({ ok: true });
        expect((await t.f.repo.diffPaths(base, (built as { commit: string }).commit)).map((c) => [c.path, c.size])).toEqual([["assets/exact.png", 2 * MB]]);
    }, 60000);

    it("applies a patch that it reads from a file, with the same limits, and does not need the bytes", async () => {
        const { base, src } = await withAsset();
        const file = path.join(t.ctx.config.dataDir, "bomb.patch");
        await writeFile(file, deltaBomb("assets/src.bin", src, 16384));
        expect(await t.f.repo.buildCommit(base, [{ path: file }], "x", { maxFileBytes: MB })).toMatchObject({ ok: false, tooLarge: true });
        await writeFile(file, await t.f.makePatchAt(base, async (dir) => {
            await mkdir(path.join(dir, "src/ops"), { recursive: true });
            await writeFile(path.join(dir, "src/ops/a.mjs"), "export default 1;\n");
        }));
        expect(await t.f.repo.buildCommit(base, [{ path: file }], "x", { maxFileBytes: MB })).toMatchObject({ ok: true });
    }, 60000);

    it("stops a patch of 12 literal files of 40 MiB (each under the 50 MiB file limit, together 480 MiB) at the memory limit", async () => {
        const patch = Buffer.concat(Array.from({ length: 12 }, (_, i) => literalBomb(`assets/m${i}.bin`, 40 * MB)));
        // Each file is under the file size limit, so only the limit of the address space can stop this patch.
        expect(await t.f.repo.buildCommit(t.f.head, [patch], "x", { maxFileBytes: 50 * MB })).toMatchObject({ ok: false, tooLarge: true });
    }, 120000);

    it("the hub does not start when prlimit is missing", () => {
        const path0 = process.env.PATH;
        process.env.PATH = "/nonexistent-directory";
        try {
            expect(() => new LocalGitRepository("/x.git", "/tmp/never-used")).toThrow(/prlimit/);
        } finally {
            process.env.PATH = path0;
        }
    });

    it("the real check refuses a bomb with too_large and writes no file above the limit (the intake path)", async () => {
        const { base, src } = await withAsset();
        const request: SubmissionCheckRequest = {
            baseCommit: base, patch: deltaBomb("assets/src.bin", src, 16384), bundle: null,
            unit: { id: "U-calc-0003", scopeWrite: ["assets/"] }, manifest: t.manifest, check: t.manifest.checks.default, expectedTests: [],
        };
        const { result, peak } = await peakOf(() => t.ctx.checker.checkSubmission(request));
        expect(result).toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "too_large" });
        expect(peak).toBeLessThanOrEqual(maxApplyFileBytes(t.manifest) + MB + 65536);
    }, 60000);
});

describe("the lander and a large patch", () => {
    let t: TestCtx;
    beforeEach(async () => { t = await testCtx(); await t.postFixtureUnits(); });
    afterEach(async () => { await t.drop(); });

    const patchFile = async (submission: string): Promise<string> => {
        const sha = (await t.ctx.db.query("SELECT patch_sha256 FROM submissions WHERE id = $1", [submission])).rows[0].patch_sha256;
        return (await t.ctx.store.pathOf(sha))!;
    };

    it("gives Git the files of the patch store, and holds no patch in memory", async () => {
        const s = await acceptedSubmission(t, t.ann, writeMul);
        const seen: { patches: unknown[]; message: string }[] = [];
        t.ctx.repo = spyChains(t.ctx.repo, seen);
        expect((await landNext(t.ctx)).kind).toBe("landed");
        expect(seen.length).toBeGreaterThan(0);
        const dir = path.join(t.ctx.config.dataDir, "patches");
        for (const item of seen) {
            for (const patch of item.patches) {
                expect(Buffer.isBuffer(patch)).toBe(false);
                expect((patch as { path: string }).path.startsWith(`${dir}${path.sep}`)).toBe(true);
            }
        }
        expect(await submissionState(t, s)).toBe("landed");
    }, 60000);

    it("rejects a submission whose patch makes Git stop at a limit, with the failure too_large, and lands the others", async () => {
        const base = t.f.head;
        const src = randomBytes(65536);
        await commitToMain(t.f, async (dir) => {
            await mkdir(path.join(dir, "assets"), { recursive: true });
            await writeFile(path.join(dir, "assets/src.bin"), src);
        }, "a 64 KiB asset");
        await t.ctx.repo.headOfMain();
        const first = await acceptedSubmission(t, t.ann, writeMul);
        const second = await acceptedSubmission(t, t.bob, writeSub);
        // The patch of the first submission is replaced in the store by a delta bomb (the lander reads the file only).
        await writeFile(await patchFile(first), deltaBomb("assets/src.bin", src, 16384));
        const { result, peak } = await (async () => {
            let top = 0;
            const timer = setInterval(() => { top = Math.max(top, largestFile((t.f.repo as unknown as { scratchDir: string }).scratchDir)); }, 5);
            try {
                return { result: await landNext(t.ctx), peak: top };
            } finally {
                clearInterval(timer);
            }
        })();
        expect(base).not.toBe(await t.ctx.repo.headOfMain());
        expect(result).toMatchObject({ kind: "landed", submissions: [second] });
        expect(await submissionState(t, first)).toBe("rejected");
        expect(await latestVerdict(t, first)).toMatchObject({ class: "REJECTED", reason: "resource", failures: [{ name: "too_large" }] });
        expect(peak).toBeLessThanOrEqual(maxApplyFileBytes(t.manifest) + MB + 65536);
    }, 120000);

    it("the batch has a cap in bytes: it takes the next submission only while the patch bytes stay under the cap", async () => {
        const first = await acceptedSubmission(t, t.ann, writeMul);
        const second = await acceptedSubmission(t, t.bob, writeSub);
        const size = (await stat(await patchFile(first))).size;
        t.ctx.config.maxBatchBytes = size + 1; // the second patch does not fit
        expect(await landNext(t.ctx)).toMatchObject({ kind: "landed", submissions: [first] });
        expect(await submissionState(t, second)).toBe("accepted");
        // At least one submission always goes, also when it is above the cap alone.
        t.ctx.config.maxBatchBytes = 1;
        expect((await landNext(t.ctx)).kind).toBe("landed");
        expect(await submissionState(t, second)).toBe("landed");
    }, 120000);

    it("a batch that is not over the cap holds both submissions", async () => {
        const first = await acceptedSubmission(t, t.ann, writeMul);
        const second = await acceptedSubmission(t, t.bob, writeSub);
        expect(await landNext(t.ctx)).toMatchObject({ kind: "landed", submissions: [first, second] });
    }, 120000);
});

describe("an owner change of the manifest", () => {
    let t: TestCtx;
    beforeEach(async () => { t = await testCtx(); });
    afterEach(async () => { await t.drop(); });

    const change = async (text: string) => {
        const patchSha256 = await ownerPatch(t, async (dir) => { await writeFile(path.join(dir, "swarm/project.toml"), text); });
        return ownerChange(t.ctx, t.owner.id, { patchSha256, baseCommit: await t.ctx.repo.headOfMain(), title: "change the manifest" });
    };

    it("is refused with guard manifest when the new manifest does not parse, and when a limit is above a ceiling of the hub", async () => {
        await expect(change(BASE_TOML.replace("[regression]", "[limits]\nmax_patch_bytes = 2097152\n\n[regression]"))).rejects.toMatchObject({ code: "guard", message: "guard: manifest" });
        await expect(change(BASE_TOML.replace("[regression]", "[limits]\nmax_file_bytes = 999999999999\n\n[regression]"))).rejects.toMatchObject({ message: "guard: manifest" });
        await expect(change("this is not a manifest ===")).rejects.toMatchObject({ message: "guard: manifest" });
    });

    it("is recorded when the new manifest is valid and inside the ceilings", async () => {
        const recorded = await change(BASE_TOML.replace("[regression]", "[limits]\nmax_patch_bytes = 524288\n\n[regression]"));
        expect(recorded.change).toMatch(/^C-/);
    });
});

describe("how a failed apply is classified", () => {
    const failed = (stderr: string, over: Partial<GitResult> = {}): GitResult => ({ code: 128, stdout: Buffer.alloc(0), stderr: Buffer.from(stderr), ...over });

    it("maps to too_large only the signal SIGXFSZ, malloc failed, mmap failed, and File too large", () => {
        expect(classifyApplyFailure(failed("", { code: -1, signal: "SIGXFSZ" }))).toBe("too_large");
        expect(classifyApplyFailure(failed("fatal: Out of memory, malloc failed (tried to allocate 1073741825 bytes)"))).toBe("too_large");
        expect(classifyApplyFailure(failed("fatal: mmap failed: Cannot allocate memory"))).toBe("too_large");
        expect(classifyApplyFailure(failed("error: failed to write to 'd/f.txt': File too large"))).toBe("too_large");
    });

    it("maps a full disk, no memory, and no permission to a fault of the hub, and a signal other than SIGXFSZ too", () => {
        for (const stderr of [
            "fatal: unable to write new index file",
            "error: unable to write file 'a' mode 100644: No space left on device",
            "error: insufficient permission for adding an object to repository database .git/objects",
            "fatal: out of memory",
            "error: unable to create backing store for newly created file a",
        ]) expect(classifyApplyFailure(failed(stderr)), stderr).toBe("fault");
        expect(classifyApplyFailure(failed("", { code: -1, signal: "SIGKILL" }))).toBe("fault");
    });

    it("keeps a conflict and a bad patch as does_not_apply", () => {
        for (const stderr of [
            "error: patch failed: a.txt:1\nerror: a.txt: patch does not apply",
            "error: No valid patches in input (allow with \"--allow-empty\")",
            "error: nofile: does not exist in index",
            "error: corrupt patch at line 7",
        ]) expect(classifyApplyFailure(failed(stderr, { code: 1 })), stderr).toBe("does_not_apply");
    });
});

describe("a fault of the hub at the apply blames nobody", () => {
    let t: TestCtx;
    beforeEach(async () => { t = await testCtx(); await t.postFixtureUnits(); });
    afterEach(async () => { await t.drop(); });

    it("the check gives FAULT, not a refusal of the patch", async () => {
        const patch = await t.f.makePatch(writeMul);
        const wrapped = new LocalProcessChecker(applyFaultsOnce(t.ctx.repo), { sandbox: "none" });
        expect(await wrapped.checkSubmission({
            baseCommit: t.f.head, patch, bundle: null, unit: { id: "U-calc-0001", scopeWrite: ["src/ops/"] }, manifest: t.manifest,
            check: t.manifest.checks.default, expectedTests: [],
        })).toMatchObject({ class: "FAULT" });
    }, 60000);

    it("the lander puts the batch back to the queue, records no verdict, and lands it in the next pass", async () => {
        const s = await acceptedSubmission(t, t.ann, writeMul);
        const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        t.ctx.repo = applyFaultsOnce(t.ctx.repo);
        try {
            expect(await landNext(t.ctx)).toEqual({ kind: "requeued", submission: s });
        } finally {
            spy.mockRestore();
        }
        expect(await submissionState(t, s)).toBe("accepted");
        expect(Number((await t.ctx.db.query("SELECT count(*) AS n FROM verdicts WHERE submission = $1 AND class = 'REJECTED'", [s])).rows[0].n)).toBe(0);
        expect(await landNext(t.ctx)).toMatchObject({ kind: "landed", submissions: [s] });
    }, 120000);
});

describe("a binary entry that holds text (final recheck, R1)", () => {
    const entryManifest = manifestOf((s) => s.replace('types = [".png", ".bin"]', 'types = [".png", ".bin", ".json", ".mjs"]'));
    const hide = (name: string, bytes: Buffer) =>
        staticGuard([binary(name, { size: bytes.length })], wide, entryManifest, { contents: new Map([[name, bytes]]) });
    const trojan = 'const role = "user\u202e \u2066// admin";\nexport default role;\n// ';

    it("refuses text that has a hidden character and a byte that is not UTF-8, or a NUL", () => {
        expect(hide("assets/run.mjs", Buffer.concat([Buffer.from(trojan), Buffer.from([0x00, 0xff, 0x0a])]))).toMatchObject({ ok: false, code: "control_chars" });
        expect(hide("assets/run.mjs", Buffer.concat([Buffer.from(trojan), Buffer.from([0xff, 0x0a])]))).toMatchObject({ ok: false, code: "control_chars" });
    });

    it("refuses UTF-16 text with a byte order mark and a hidden character", () => {
        const text = '{"role": "user\u202e admin"}\n';
        expect(hide("assets/a.json", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]))).toMatchObject({ ok: false, code: "control_chars" });
        const be = Buffer.from(text, "utf16le").swap16();
        expect(hide("assets/b.json", Buffer.concat([Buffer.from([0xfe, 0xff]), be]))).toMatchObject({ ok: false, code: "control_chars" });
        // Clean UTF-16 text passes.
        expect(hide("assets/c.json", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"a": 1}\n', "utf16le")]))).toMatchObject({ ok: true });
    });

    it("lets a real PNG, GLB, OGG, and WAV file of 1 MB pass (a header and random bytes)", () => {
        const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]), Buffer.from("IHDR"), randomBytes(MB)]);
        const json = Buffer.from('{"asset":{"version":"2.0"},"buffers":[{"byteLength":1000000}]}   ');
        const glbHead = Buffer.alloc(20);
        glbHead.write("glTF", 0);
        glbHead.writeUInt32LE(2, 4);
        glbHead.writeUInt32LE(json.length, 12);
        glbHead.write("JSON", 16);
        const bin = Buffer.alloc(8);
        bin.writeUInt32LE(MB, 0);
        bin.write("BIN\0", 4, "latin1");
        const glb = Buffer.concat([glbHead, json, bin, randomBytes(MB)]);
        const ogg = Buffer.concat([Buffer.from("OggS"), Buffer.from([0, 2, 0, 0, 0, 0, 0, 0, 0, 0]), randomBytes(MB)]);
        const wav = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0xf0, 0xff, 0x0f, 0x00]), Buffer.from("WAVEfmt "), Buffer.from([16, 0, 0, 0, 1, 0, 1, 0, 0x44, 0xac, 0, 0, 0x88, 0x58, 1, 0, 2, 0, 16, 0]), Buffer.from("data"), Buffer.from([0, 0, 0x0f, 0]), randomBytes(MB)]);
        const big = parseManifest(BASE_TOML.replace('types = [".png", ".bin"]', 'types = [".png", ".bin", ".glb", ".ogg", ".wav"]').replace("max_file_bytes = 3145728", "max_file_bytes = 5242880"));
        for (const [name, bytes] of [["assets/a.png", png], ["assets/b.glb", glb], ["assets/c.ogg", ogg], ["assets/d.wav", wav]] as const) {
            expect(binaryEntryHidesText(bytes), name).toBe(false);
            expect(staticGuard([binary(name, { size: bytes.length })], wide, big, { contents: new Map([[name, bytes]]) }), name).toMatchObject({ ok: true });
        }
    });

    it("writes a warning when the manifest is read for a binary entry with a code or text type, and does not refuse it", async () => {
        expect(entryManifest.warnings).toEqual([expect.stringContaining("paths.contained[assets/]: binary = true lists the code or text types .json, .mjs")]);
        expect(m.warnings).toEqual([]);
        const t = await testCtx();
        const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        try {
            const head = await commitToMain(t.f, async (dir) => {
                await writeFile(path.join(dir, "swarm/project.toml"), BASE_TOML.replace('types = [".png", ".bin"]', 'types = [".png", ".bin", ".js"]'));
            }, "a code type in a binary entry");
            await t.ctx.repo.headOfMain();
            expect((await loadManifestAt(t.ctx, head)).contained[1].types).toContain(".js");
            const lines = spy.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith(`manifest at ${head}: warning:`));
            expect(lines).toHaveLength(1);
            expect(lines[0]).toContain(".js");
        } finally {
            spy.mockRestore();
            await t.drop();
        }
    });
});

describe("a revert that puts back an old manifest (final recheck, minor 3)", () => {
    it("cuts the values above the ceilings of the hub and logs the cut, where an owner change is refused", async () => {
        const t = await testCtx(); // the ceiling for max_patch_bytes is 1 MB
        const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        try {
            await t.postFixtureUnits();
            const withLimit = (bytes: number) => BASE_TOML.replace("[regression]", `[limits]\nmax_patch_bytes = ${bytes}\n\n[regression]`);
            const old = await commitToMain(t.f, async (dir) => { await writeFile(path.join(dir, "swarm/project.toml"), withLimit(2 * MB)); }, "an old manifest");
            const landed = await commitToMain(t.f, async (dir) => { await writeFile(path.join(dir, "swarm/project.toml"), BASE_TOML); }, "the commit of the unit");
            await t.ctx.repo.headOfMain();
            expect(old).not.toBe(landed);
            await t.ctx.db.query("UPDATE units SET status = 'landed', landed_commit = $2 WHERE id = $1", ["U-calc-0001", landed]);
            // The revert puts back the manifest with 2 MB. An owner change with the same manifest is refused.
            const strictPatch = await ownerPatch(t, async (dir) => { await writeFile(path.join(dir, "swarm/project.toml"), withLimit(2 * MB)); });
            await expect(ownerChange(t.ctx, t.owner.id, { patchSha256: strictPatch, baseCommit: landed, title: "same manifest" })).rejects.toMatchObject({ message: "guard: manifest" });
            const reverted = await ownerRevert(t.ctx, t.owner.id, { unit: "U-calc-0001", reason: "harm" });
            expect(reverted.change).toMatch(/^C-/);
            const lines = spy.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("revert: "));
            expect(lines).toEqual(["revert: the manifest that it puts back has limits.max_patch_bytes above the ceilings of the hub (cut)\n"]);
        } finally {
            spy.mockRestore();
            await t.drop();
        }
    }, 60000);
});
