// Final review of plan 3 (branch plan3-github-and-deployment, head 41fe704): the probes of the reviewer, now tests.
// Each probe asserts the CORRECT behaviour. P1 to P5 were red on 41fe704 (see `review-final.md`). P2 asserts the file
// size limit of the apply (largest file that the manifest allows + 1 MiB), P6 asserts that cpus below 0.01 is refused.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SubmissionCheckRequest } from "../src/check/checker";
import { ownerChange } from "../src/changes";
import { git } from "../src/git/localRepo";
import { landNext } from "../src/lander";
import { maxApplyFileBytes, parseManifest } from "../src/manifest";
import { loadManifestAt } from "../src/units";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { deltaBomb, largestFile } from "./helpers/bomb";
import { commitToMain } from "./helpers/repo";
import { ownerPatch, takeUnit } from "./helpers/scenario";
import { startTestServer } from "./helpers/wire";

const MB = 1024 * 1024;
const BASE_TOML = readFileSync("fixtures/calc/swarm/project.toml", "utf8");

let t: TestCtx | undefined;
afterEach(async () => {
    await t?.drop();
    t = undefined;
});

const request = (tc: TestCtx, base: string, patch: Buffer, manifest = tc.manifest, scopeWrite = ["assets/", "data/", "src/ops/", "tests/"]): SubmissionCheckRequest => ({
    baseCommit: base, patch, bundle: null, unit: { id: "U-calc-0003", scopeWrite }, manifest, check: manifest.checks.default, expectedTests: [],
});

describe("P1 the hidden-character rule and a text type in a binary = true entry", () => {
    it("refuses a .json file with one NUL byte and a hidden character, when the binary entry lists .json", async () => {
        t = await testCtx();
        const manifest = parseManifest(BASE_TOML.replace('types = [".png", ".bin"]', 'types = [".png", ".bin", ".json", ".mjs"]'));
        for (const [file, text] of [
            ["assets/config.json", '{"role": "user‮⁦ // admin"}\n\0'],
            ["assets/run.mjs", 'const ok = "‮ } if (admin) { ⁦";\n// \0\n'],
        ] as const) {
            const patch = await t.f.makePatch(async (dir) => {
                await mkdir(path.join(dir, "assets"), { recursive: true });
                await writeFile(path.join(dir, file), text);
            });
            const verdict = await t.ctx.checker.checkSubmission(request(t, t.f.head, patch, manifest));
            expect(verdict, file).toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "control_chars" });
        }
    }, 60000);
});

describe("P2 a delta bomb in a binary patch, at apply time on the hub", () => {
    it("a 300-byte patch must not make the hub write a file far above max_file_bytes before the guard", async () => {
        t = await testCtx();
        const src = randomBytes(65536);
        const base = await commitToMain(t.f, async (dir) => {
            await mkdir(path.join(dir, "assets"), { recursive: true });
            await writeFile(path.join(dir, "assets/src.bin"), src);
        }, "a 64 KiB asset");
        expect(await t.ctx.repo.headOfMain()).toBe(base);
        const patch = deltaBomb("assets/src.bin", src, 4096); // 256 MiB result
        expect(patch.length).toBeLessThan(1000);
        const scratch = (t.f.repo as unknown as { scratchDir: string }).scratchDir;
        let peak = 0;
        const timer = setInterval(() => {
            peak = Math.max(peak, largestFile(scratch));
        }, 5);
        let verdict;
        try {
            verdict = await t.ctx.checker.checkSubmission(request(t, base, patch));
        } finally {
            clearInterval(timer);
        }
        console.log(`P2: patch ${patch.length} bytes, verdict ${JSON.stringify(verdict)}, largest file on the hub disk ${peak} bytes`);
        expect(verdict).toMatchObject({ class: "REJECTED" });
        // The apply runs with a file size limit: the largest file that the manifest allows (text 5 MiB here, assets/
        // 3 MiB) + 1 MiB. The hub wrote `peak` bytes at the most. Without the limit it wrote 256 MiB.
        expect(peak).toBeLessThanOrEqual(maxApplyFileBytes(t.manifest) + MB + 65536);
    }, 120000);
});

describe("P3 a hub ceiling above 200 MB", () => {
    it("a commit whose manifest has max_patch_bytes above 200 MB and under the ceiling of the hub can be checked", async () => {
        t = await testCtx({ config: { maxPatchBytes: 300 * MB } });
        const head = await commitToMain(t.f, async (dir) => {
            await writeFile(path.join(dir, "swarm/project.toml"), BASE_TOML.replace("[regression]", `[limits]\nmax_patch_bytes = ${250 * MB}\n\n[regression]`));
        }, "a larger patch limit");
        expect(await t.ctx.repo.headOfMain()).toBe(head);
        const manifest = await loadManifestAt(t.ctx, head);
        expect(manifest.limits.maxPatchBytes).toBe(250 * MB);
        const verdict = await t.ctx.checker.checkCommit({ commit: head, check: manifest.checks.default });
        console.log(`P3: ${verdict.class} ${verdict.logTail}`);
        expect(verdict.class).toBe("ACCEPTED");
    }, 60000);
});

describe("P4 an owner change that sets max_patch_bytes above the ceiling", () => {
    it("is refused when it is recorded, and the lander does not throw on it", async () => {
        t = await testCtx(); // ceiling 1 MB
        const patchSha256 = await ownerPatch(t, async (dir) => {
            await writeFile(path.join(dir, "swarm/project.toml"), BASE_TOML.replace("[regression]", `[limits]\nmax_patch_bytes = ${2 * MB}\n\n[regression]`));
        });
        let recorded: unknown = null;
        try {
            recorded = await ownerChange(t.ctx, t.owner.id, { patchSha256, baseCommit: await t.ctx.repo.headOfMain(), title: "raise the patch limit" });
        } catch (error) {
            recorded = { refused: (error as Error).message };
        }
        let landed: unknown;
        try {
            landed = await landNext(t.ctx);
        } catch (error) {
            landed = { threw: (error as Error).message };
        }
        let again: unknown;
        try {
            again = await landNext(t.ctx);
        } catch (error) {
            again = { threw: (error as Error).message };
        }
        const state = (await t.ctx.db.query("SELECT state FROM changes")).rows;
        console.log(`P4: second pass -> ${JSON.stringify(again)}; changes ${JSON.stringify(state)}`);
        console.log(`P4: ownerChange -> ${JSON.stringify(recorded)}; landNext -> ${JSON.stringify(landed)}`);
        expect(recorded).toHaveProperty("refused");
        expect(landed).not.toHaveProperty("threw");
    }, 60000);
});

describe("P5 concurrent uploads of one lease", () => {
    it("the temporary files of one lease never hold more than maxLeaseUploadBytes, and an aborted upload leaves no file", async () => {
        t = await testCtx({ config: { maxPatchBytes: 8 * MB, maxLeaseUploadBytes: 4 * MB } });
        await t.postFixtureUnits();
        const server = await startTestServer(t.ctx);
        const reqs: http.ClientRequest[] = [];
        try {
            const n = await takeUnit(t, t.ann);
            const dir = path.join(t.ctx.config.dataDir, "patches");
            const tmpBytes = async () => {
                let total = 0;
                for (const name of await readdir(dir).catch(() => [] as string[])) {
                    if (name.startsWith(".tmp-")) total += (await stat(path.join(dir, name)).catch(() => ({ size: 0 }))).size;
                }
                return total;
            };
            const u = new URL(n.workTree.uploadUrl);
            const chunk = Buffer.alloc(65536, 0x61);
            for (let i = 0; i < 6; i++) {
                const req = http.request({
                    host: u.hostname, port: u.port, path: u.pathname, method: "PUT",
                    headers: { authorization: `Bearer ${n.lease.token}`, "transfer-encoding": "chunked" },
                });
                req.on("error", () => {});
                reqs.push(req);
                let sent = 0;
                const pump = () => {
                    while (sent < 3 * MB) {
                        sent += chunk.length;
                        if (!req.write(chunk)) return void req.once("drain", pump);
                    }
                };
                pump();
            }
            let peak = 0;
            for (let i = 0; i < 50; i++) {
                peak = Math.max(peak, await tmpBytes());
                if (peak >= 6 * 3 * MB) break;
                await new Promise((r) => setTimeout(r, 100));
            }
            console.log(`P5: temporary bytes of one lease at the same time: ${peak} (quota ${4 * MB})`);
            for (const req of reqs) req.destroy();
            await new Promise((r) => setTimeout(r, 1000));
            const left = await tmpBytes();
            console.log(`P5: temporary bytes after the clients aborted: ${left}`);
            expect(left).toBe(0);
            expect(peak).toBeLessThanOrEqual(4 * MB);
        } finally {
            for (const req of reqs) req.destroy();
            await server.close();
        }
    }, 60000);
});

describe("P6 values of the manifest", () => {
    const withCheck = (line: string) => BASE_TOML.replace("timeout_s = 120", `timeout_s = 120\n${line}`);
    it("refuses inf and nan for cpus", () => {
        expect(() => parseManifest(withCheck("cpus = inf"))).toThrow();
        expect(() => parseManifest(withCheck("cpus = nan"))).toThrow();
    });
    it("records what a huge value gives (no assertion on pids: it has no ceiling by design)", () => {
        const m = parseManifest(withCheck("pids = 9007199254740991\nmemory_mb = 9007199254740991"));
        console.log(`P6: pids ${m.checks.default.pids}, memory_mb ${m.checks.default.memoryMb}`);
        const big = parseManifest(BASE_TOML.replace("max_file_bytes = 3145728", "max_file_bytes = 9007199254740991")
            .replace("[regression]", "[limits]\nmax_file_bytes = 9007199254740991\n\n[regression]"));
        console.log(`P6: binary max_file_bytes ${big.contained[1].maxFileBytes}, text max_file_bytes ${big.limits.maxFileBytes} (no ceiling)`);
        expect(() => parseManifest(withCheck("cpus = 0.001"))).toThrow(/cpus/);
    });
});

describe("P7 a rename or a copy of a binary file", () => {
    it("a binary file that moves from assets/ to a judge path, to a native path, or to a text type is refused", async () => {
        t = await testCtx();
        const src = randomBytes(4096);
        const base = await commitToMain(t.f, async (dir) => {
            await mkdir(path.join(dir, "assets"), { recursive: true });
            await writeFile(path.join(dir, "assets/a.png"), src);
        }, "an asset");
        await t.ctx.repo.headOfMain();
        const cases: [string, string][] = [["tests/a.png", "judge_path"], ["src/ops/a.png", "binary"], ["data/a.json", "binary"]];
        for (const [to, code] of cases) {
            const patch = await t.f.makePatchAt(base, async (dir) => {
                await mkdir(path.dirname(path.join(dir, to)), { recursive: true });
                await git(["mv", "assets/a.png", to], { cwd: dir });
            });
            expect(patch.toString("latin1")).toContain("rename");
            expect(await t.ctx.checker.checkSubmission(request(t, base, patch)), to).toMatchObject({ class: "REJECTED", guardCode: code });
            // A copy: the same patch with "copy from/to" in place of "rename from/to", and the source kept.
            const copy = Buffer.from(patch.toString("latin1").replace("rename from", "copy from").replace("rename to", "copy to"), "latin1");
            expect(await t.ctx.checker.checkSubmission(request(t, base, copy)), `copy ${to}`).toMatchObject({ class: "REJECTED", guardCode: code });
        }
    }, 120000);
});

describe("P8 rebuild from the ledger after a push timeout", () => {
    it("gives the same tables after a push to main that hangs after the server accepted it, and the next pass", async () => {
        const { fakeSsh, remoteOver } = await import("./helpers/fakeSsh");
        const { afterCommitRun } = await import("./helpers/faults");
        const { writeMul } = await import("./helpers/edits");
        const { acceptedSubmission, projectionRows, submissionState, wipeProjections } = await import("./helpers/scenario");
        const { rebuildProjections } = await import("../src/ledger");
        const { vi } = await import("vitest");
        const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        t = await testCtx();
        const fake = await fakeSsh();
        try {
            remoteOver(t, fake, { fetchIntervalMs: 600000, limits: { mainPushMs: 2000 } });
            await t.postFixtureUnits();
            const s = await acceptedSubmission(t, t.ann, writeMul);
            let pushing!: () => void;
            const inPush = new Promise<void>((r) => { pushing = r; });
            t.ctx.checker = afterCommitRun(t.ctx.checker, 1, async () => { await fake.setMode("hang-after"); pushing(); });
            const pass = landNext(t.ctx);
            await inPush;
            expect(await pass).toEqual({ kind: "requeued", submission: s });
            const mid = await projectionRows(t);
            await wipeProjections(t);
            await rebuildProjections(t.ctx.db);
            const midAfter = await projectionRows(t);
            expect(Object.keys(mid).filter((k) => JSON.stringify(mid[k]) !== JSON.stringify(midAfter[k]))).toEqual([]);
            await fake.setMode("normal");
            await landNext(t.ctx);
            expect(await submissionState(t, s)).toBe("landed");
            const before = await projectionRows(t);
            await wipeProjections(t);
            await rebuildProjections(t.ctx.db);
            const after = await projectionRows(t);
            expect(Object.keys(before).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))).toEqual([]);
        } finally {
            spy.mockRestore();
            await fake.setMode("normal");
            await fake.cleanup();
        }
    }, 60000);
});
