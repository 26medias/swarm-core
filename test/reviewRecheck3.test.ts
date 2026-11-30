// Recheck of the repairs of the final review of plan 3 (range 41fe704..f2232b5). Each probe asserts the correct behaviour.
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SubmissionCheckRequest } from "../src/check/checker";
import { parseManifest } from "../src/manifest";
import { testCtx, type TestCtx } from "./helpers/ctx";

const BASE_TOML = readFileSync("fixtures/calc/swarm/project.toml", "utf8");

let t: TestCtx | undefined;
afterEach(async () => {
    await t?.drop();
    t = undefined;
});

const request = (tc: TestCtx, patch: Buffer, manifest: ReturnType<typeof parseManifest>): SubmissionCheckRequest => ({
    baseCommit: tc.f.head, patch, bundle: null, unit: { id: "U-calc-0003", scopeWrite: ["assets/"] }, manifest, check: manifest.checks.default, expectedTests: [],
});

describe("R1 the valid-UTF-8 rule of I1", () => {
    it("refuses a text file with a hidden character, a NUL byte, and one byte that is not UTF-8", async () => {
        t = await testCtx();
        const manifest = parseManifest(BASE_TOML.replace('types = [".png", ".bin"]', 'types = [".png", ".bin", ".json", ".mjs"]'));
        const cases: [string, Buffer][] = [
            // Trojan source: valid JavaScript for Node; the 0xFF byte in a comment makes the file invalid UTF-8.
            ["assets/run.mjs", Buffer.concat([Buffer.from('const role = "user‮ ⁦// admin";\nexport default role;\n// '), Buffer.from([0x00, 0xff]), Buffer.from("\n")])],
            // UTF-16LE text with a BOM: Git calls it binary, and it is not UTF-8.
            ["assets/notes.json", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"role": "user‮ admin"}\n', "utf16le")])],
        ];
        for (const [file, bytes] of cases) {
            const patch = await t.f.makePatch(async (dir) => {
                await mkdir(path.join(dir, "assets"), { recursive: true });
                await writeFile(path.join(dir, file), bytes);
            });
            expect(patch.toString("latin1"), file).toContain("GIT binary patch");
            const verdict = await t.ctx.checker.checkSubmission(request(t, patch, manifest));
            console.log(`R1 ${file}: ${verdict.class} ${verdict.guardCode ?? ""}`);
            expect.soft(verdict, file).toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "control_chars" });
        }
    }, 60000);
});

describe("R2 the byte cap of a batch (I4)", () => {
    it("a patch above the cap lands alone and does not block the queue", async () => {
        const { acceptedSubmission, submissionState } = await import("./helpers/scenario");
        const { writeMul, writeSub } = await import("./helpers/edits");
        const { landNext } = await import("../src/lander");
        t = await testCtx({ config: { maxBatchBytes: 1 } });
        await t.postFixtureUnits();
        const a = await acceptedSubmission(t, t.ann, writeMul);
        const b = await acceptedSubmission(t, t.bob, writeSub);
        const first = await landNext(t.ctx);
        console.log(`R2 first pass: ${JSON.stringify(first)}`);
        expect(first).toMatchObject({ kind: "landed", submissions: [a] });
        const second = await landNext(t.ctx);
        console.log(`R2 second pass: ${JSON.stringify(second)}`);
        expect(second).toMatchObject({ kind: "landed", submissions: [b] });
        expect(await submissionState(t, a)).toBe("landed");
        expect(await submissionState(t, b)).toBe("landed");
    }, 120000);
});

describe("R3 the address-space limit of the apply (C1), with files that each stay under the file size limit", () => {
    it("a patch of 12 literal files of 40 MiB (each under 50 MiB, together 480 MiB) is refused as tooLarge", async () => {
        const { literalBomb } = await import("./helpers/bomb");
        t = await testCtx();
        const MB = 1024 * 1024;
        const patch = Buffer.concat(Array.from({ length: 12 }, (_, i) => literalBomb(`assets/m${i}.bin`, 40 * MB)));
        console.log(`R3 patch ${patch.length} bytes`);
        const result = await t.f.repo.buildCommit(t.f.head, [patch], "x", { maxFileBytes: 50 * MB });
        console.log(`R3 result ${JSON.stringify(result)}`);
        expect(result).toMatchObject({ ok: false, tooLarge: true });
    }, 120000);
});
