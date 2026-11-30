import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SubmissionCheckRequest } from "../src/check/checker";
import { snapshotFile, watchedFileUnchanged } from "../src/check/localChecker";
import { cleanLog } from "../src/check/verdict";
import { writeMul, writeMulAsAdd } from "./helpers/edits";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { withPrivateTmp } from "./helpers/tmp";

let t: TestCtx;
let bundle1: Buffer | null;
beforeEach(async () => {
    t = await testCtx();
    await t.postFixtureUnits();
    bundle1 = await t.bundle("U-calc-0001");
});
afterEach(async () => {
    await t.drop();
});

const req = (patch: Buffer, over: Partial<SubmissionCheckRequest> = {}): SubmissionCheckRequest => ({
    baseCommit: t.f.head,
    patch,
    bundle: bundle1,
    unit: { id: "U-calc-0001", scopeWrite: ["src/ops/mul.mjs"] },
    manifest: t.manifest,
    check: t.manifest.checks.default,
    ...over,
});
const writer = (body: string) => [
    "node",
    "-e",
    `require("fs").writeFileSync(process.env.SWARM_VERDICT_FILE, JSON.stringify(${body}))`,
];

it("accepts a correct patch and reports each test", async () => {
    const v = await t.ctx.checker.checkSubmission(req(await t.f.makePatch(writeMul)));
    expect(v).toMatchObject({ class: "ACCEPTED", runner: "local-process", pathClass: "native" });
    expect(v.tests).toEqual([
        { id: "tests/base/add.test.mjs::add 2 3", outcome: "passed" },
        { id: "tests/units/U-calc-0001/mul.test.mjs::mul 2 3", outcome: "passed" },
    ]);
});

it("rejects a wrong patch with the expected and the actual value", async () => {
    const v = await t.ctx.checker.checkSubmission(req(await t.f.makePatch(writeMulAsAdd)));
    expect(v).toMatchObject({
        class: "REJECTED",
        reason: "test_failed",
        failures: [{ name: "tests/units/U-calc-0001/mul.test.mjs::mul 2 3", expected: "6", actual: "5" }],
    });
});

it("rejects a patch on a forbidden path before any project code runs", async () => {
    const marker = join(tmpdir(), `ran-${randomUUID()}`);
    const patch = await t.f.makePatch(async (dir) => {
        await writeMul(dir);
        await writeFile(
            join(dir, "swarm/check.mjs"),
            `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "x");`,
        );
    });
    const v = await t.ctx.checker.checkSubmission(req(patch));
    expect(v).toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "forbidden_path" });
    expect(existsSync(marker)).toBe(false);
});

it("rejects an empty patch and a patch that does not apply", async () => {
    expect(await t.ctx.checker.checkSubmission(req(Buffer.from("")))).toMatchObject({
        class: "REJECTED",
        reason: "empty",
    });
    const bad = Buffer.from("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-nope\n+yes\n");
    expect(await t.ctx.checker.checkSubmission(req(bad))).toMatchObject({
        reason: "guard",
        guardCode: "does_not_apply",
    });
});

it("rejects when the check passes the time limit", async () => {
    const slow = { id: "x", image: "node:24-slim", command: ["node", "-e", "setTimeout(() => {}, 60000)"], timeoutS: 1 };
    expect(await t.ctx.checker.checkCommit({ commit: t.f.head, check: slow })).toMatchObject({
        class: "REJECTED",
        reason: "resource",
    });
});

it.each([
    ["no verdict file", ["node", "-e", "0"], "verdict_missing"],
    [
        "a file that is not the format",
        writer(`{schema:"swarm-verdict/1",nonce:process.env.SWARM_NONCE,tests:[{id:"t",outcome:"passed",extra:1}]}`),
        "verdict_invalid",
    ],
    ["a wrong nonce", writer(`{schema:"swarm-verdict/1",nonce:"bad",tests:[{id:"t",outcome:"passed"}]}`), "verdict_nonce"],
    ["zero tests", writer(`{schema:"swarm-verdict/1",nonce:process.env.SWARM_NONCE,tests:[]}`), "verdict_empty"],
])("rejects a run with %s", async (_n, command, name) => {
    const v = await t.ctx.checker.checkCommit({ commit: t.f.head, check: { id: "x", image: "node:24-slim", command, timeoutS: 20 } });
    expect(v).toMatchObject({ class: "REJECTED", reason: "test_failed", failures: [{ name }] });
});

it("rejects a run where all tests pass but the exit code is not 0", async () => {
    const command = [
        "node",
        "-e",
        `require("fs").writeFileSync(process.env.SWARM_VERDICT_FILE, JSON.stringify({schema:"swarm-verdict/1",nonce:process.env.SWARM_NONCE,tests:[{id:"t",outcome:"passed"}]})); process.exit(3)`,
    ];
    const v = await t.ctx.checker.checkCommit({ commit: t.f.head, check: { id: "x", image: "node:24-slim", command, timeoutS: 20 } });
    expect(v).toMatchObject({ class: "REJECTED", failures: [{ name: "exit_code" }] });
});

it("reports a fault when the command cannot start", async () => {
    const v = await t.ctx.checker.checkCommit({
        commit: t.f.head,
        check: { id: "x", image: "node:24-slim", command: ["/no/such/binary"], timeoutS: 5 },
    });
    expect(v.class).toBe("FAULT");
});

it("gives the check an environment with no secret of the hub", async () => {
    process.env.SWARM_SECRET = "hub-secret-value";
    process.env.DATABASE_URL ??= "postgres://x";
    const dump = {
        id: "x",
        image: "node:24-slim",
        timeoutS: 20,
        command: ["node", "-e", "console.log(Object.keys(process.env).sort().join(','))"],
    };
    const v = await t.ctx.checker.checkCommit({ commit: t.f.head, check: dump });
    expect(v.logTail.trim()).toBe("HOME,PATH,SWARM_NONCE,SWARM_VERDICT_FILE");
});

it("removes control characters from the log tail and limits its length", () => {
    expect(cleanLog("a\u001b[31mb\u0000c\nd")).toBe("a[31mbc\nd");
    expect(cleanLog("x".repeat(5000)).length).toBe(4000);
});

const passedVerdict = `require("fs").writeFileSync(process.env.SWARM_VERDICT_FILE, JSON.stringify({schema:"swarm-verdict/1",nonce:process.env.SWARM_NONCE,tests:[{id:"t",outcome:"passed"}]}));`;

it("removes its temporary directories after a check", async () => {
    const check = { id: "x", image: "node:24-slim", command: ["node", "-e", passedVerdict], timeoutS: 20 };
    const { result, left } = await withPrivateTmp(() => t.ctx.checker.checkCommit({ commit: t.f.head, check }));
    expect(result.class).toBe("ACCEPTED");
    expect(left).toEqual([]);
});

it("returns the verdict and removes its directories when the check makes a directory with mode 000", async () => {
    const script = `const fs = require("fs"); fs.mkdirSync("d"); fs.writeFileSync("d/f", "x"); fs.chmodSync("d", 0); ${passedVerdict}`;
    const check = { id: "x", image: "node:24-slim", command: ["node", "-e", script], timeoutS: 20 };
    const { result, left } = await withPrivateTmp(() => t.ctx.checker.checkCommit({ commit: t.f.head, check }));
    expect(result.class).toBe("ACCEPTED");
    expect(left).toEqual([]);
});

it("rejects a verdict in which no test passed, and accepts passed tests with skipped tests", async () => {
    const run = (tests: string) => t.ctx.checker.checkCommit({ commit: t.f.head, check: { id: "x", image: "node:24-slim", timeoutS: 20,
        command: writer(`{schema:"swarm-verdict/1",nonce:process.env.SWARM_NONCE,tests:${tests}}`) } });
    expect(await run(`[{id:"a",outcome:"skipped"},{id:"b",outcome:"skipped"}]`))
        .toMatchObject({ class: "REJECTED", reason: "test_failed", failures: [{ name: "verdict_no_passed" }] });
    expect(await run(`[{id:"a",outcome:"passed"},{id:"b",outcome:"skipped"}]`)).toMatchObject({ class: "ACCEPTED", failures: [] });
});

it("kills a background process of the check that stays in its process group", async () => {
    const tag = `${4000 + Math.floor(Math.random() * 1000)}.${Date.now() % 1000}`;
    const script = `require("child_process").spawn("sleep", ["${tag}"], { stdio: "ignore" }).unref(); ${passedVerdict}`;
    const v = await t.ctx.checker.checkCommit({ commit: t.f.head, check: { id: "x", image: "node:24-slim", command: ["node", "-e", script], timeoutS: 20 } });
    await new Promise((r) => setTimeout(r, 300));
    const alive = spawnSync("pgrep", ["-f", `sleep ${tag}`], { encoding: "utf8" }).stdout.trim();
    if (alive) spawnSync("pkill", ["-f", `sleep ${tag}`]);
    expect(v.class).toBe("ACCEPTED");
    expect(alive).toBe("");
});

it("keeps the end of a long log", () => {
    const tail = cleanLog("a".repeat(4500) + "END");
    expect(tail).toHaveLength(4000);
    expect(tail.endsWith("END")).toBe(true);
});

describe("the read of the verdict file (m1)", () => {
    const sh = (script: string) => ({ id: "x", image: "node:24-slim", command: ["sh", "-c", script], timeoutS: 20 });
    /** The verdict of the check. It fails when the read of the verdict blocks for 15 s. */
    const verdictOf = async (script: string) => {
        let timer: NodeJS.Timeout | undefined;
        const blocked = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("the read of the verdict blocks")), 15000); });
        try {
            return await Promise.race([t.ctx.checker.checkCommit({ commit: t.f.head, check: sh(script) }), blocked]);
        } finally {
            clearTimeout(timer);
        }
    };
    const missing = { class: "REJECTED", reason: "test_failed", failures: [{ name: "verdict_missing" }] };

    it("does not follow a symbolic link to an existing host file", async () => {
        const hostFile = join(await mkdtemp(join(tmpdir(), "m1-host-")), "exists.json");
        await writeFile(hostFile, "not json");
        try {
            expect(await verdictOf(`ln -s '${hostFile}' "$SWARM_VERDICT_FILE"`)).toMatchObject(missing);
        } finally {
            await rm(dirname(hostFile), { recursive: true, force: true });
        }
    });

    it("does not follow a symbolic link to a missing path", async () => {
        expect(await verdictOf(`ln -s /nonexistent/swarm-m1-missing "$SWARM_VERDICT_FILE"`)).toMatchObject(missing);
    });

    it("does not block on a FIFO", async () => {
        expect(await verdictOf(`mkfifo "$SWARM_VERDICT_FILE"`)).toMatchObject(missing);
    }, 30000);

    it("does not read a directory or a link to a device", async () => {
        expect(await verdictOf(`mkdir "$SWARM_VERDICT_FILE"`)).toMatchObject(missing);
        expect(await verdictOf(`ln -s /dev/zero "$SWARM_VERDICT_FILE"`)).toMatchObject(missing);
    }, 30000);

    it("still refuses a regular verdict file that is larger than the limit", async () => {
        expect(await verdictOf(`head -c 4194305 /dev/zero > "$SWARM_VERDICT_FILE"`)).toMatchObject({ failures: [{ name: "verdict_invalid" }] });
    });
});

it("refuses a new text file with a hidden character, before any project code runs", async () => {
    const patch = await t.f.makePatch(async (dir) => {
        await writeFile(join(dir, "src/ops/mul.mjs"), "export default (a, b) => a * b; // \u202E\n");
    });
    expect(await t.ctx.checker.checkSubmission(req(patch)))
        .toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "control_chars" });
});

it("refuses a modified text file with a hidden character", async () => {
    const patch = await t.f.makePatch(async (dir) => {
        await writeFile(join(dir, "src/ops/add.mjs"), "export default (a, b) => a + b; // \u202E\n");
    });
    const v = await t.ctx.checker.checkSubmission(req(patch, { unit: { id: "U-calc-0003", scopeWrite: ["src/ops/"] }, bundle: null }));
    expect(v).toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "control_chars" });
});

it("refuses a dependency manifest deep in the scope", async () => {
    const patch = await t.f.makePatch(async (dir) => {
        await mkdir(join(dir, "src/ops/deep"), { recursive: true });
        await writeFile(join(dir, "src/ops/deep/package.json"), "{}\n");
    });
    const v = await t.ctx.checker.checkSubmission(req(patch, { unit: { id: "U-calc-0003", scopeWrite: ["src/ops/"] }, bundle: null }));
    expect(v).toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "forbidden_name" });
});

it("reports the class of a patch on a contained path", async () => {
    const patch = await t.f.makePatch(async (dir) => {
        await mkdir(join(dir, "data"), { recursive: true });
        await writeFile(join(dir, "data/level.json"), "{}\n");
    });
    const v = await t.ctx.checker.checkSubmission(req(patch, { unit: { id: "U-calc-0005", scopeWrite: ["data/"] }, bundle: null }));
    expect(v).toMatchObject({ class: "ACCEPTED", pathClass: "contained" });
});

describe("positive evidence", () => {
    const MUL = "tests/units/U-calc-0001/mul.test.mjs::mul 2 3";
    const testsWriter = (tests: string) => ["node", "-e", `require("fs").writeFileSync(process.env.SWARM_VERDICT_FILE, `
        + `JSON.stringify({schema:"swarm-verdict/1",nonce:process.env.SWARM_NONCE,tests:${tests}}))`];
    const check = (command: string[]) => ({ id: "x", image: "node:24-slim", command, timeoutS: 20 });

    it("rejects a run that does not report an expected test", async () => {
        const v = await t.ctx.checker.checkSubmission(req(await t.f.makePatch(writeMul), {
            expectedTests: [MUL, "tests/units/U-calc-0001/mul.test.mjs::mul 0 7"] }));
        expect(v).toMatchObject({ class: "REJECTED", reason: "test_failed",
            failures: [{ name: "tests/units/U-calc-0001/mul.test.mjs::mul 0 7", expected: "passed", actual: "missing" }] });
    });

    it("rejects a run that reports an expected test as skipped", async () => {
        const v = await t.ctx.checker.checkCommit({ commit: t.f.head, check: check(testsWriter(`[{id:"x",outcome:"skipped"},{id:"y",outcome:"passed"}]`)),
            expectedTests: ["x"] });
        expect(v).toMatchObject({ class: "REJECTED", reason: "test_failed", failures: [{ name: "x", expected: "passed", actual: "skipped" }] });
    });

    it("rejects a run that reports an expected test two times, one time as skipped", async () => {
        const v = await t.ctx.checker.checkCommit({ commit: t.f.head, check: check(testsWriter(`[{id:"x",outcome:"passed"},{id:"x",outcome:"skipped"}]`)),
            expectedTests: ["x"] });
        expect(v).toMatchObject({ class: "REJECTED", failures: [{ name: "x", expected: "passed", actual: "skipped" }] });
    });

    it("accepts a run that reports each expected test as passed", async () => {
        expect(await t.ctx.checker.checkSubmission(req(await t.f.makePatch(writeMul), { expectedTests: [MUL] })))
            .toMatchObject({ class: "ACCEPTED" });
    });

    it.each([
        ["tests/base/add.test.mjs", "../../tests/base/add.test.mjs"],
        ["swarm/check.mjs", "../../swarm/check.mjs"],
    ])("rejects a run that changes %s", async (file, target) => {
        const patch = await t.f.makePatch(async (dir) => {
            await writeFile(join(dir, "src/ops/mul.mjs"), `import { appendFileSync } from "node:fs";\n`
                + `appendFileSync(new URL(${JSON.stringify(target)}, import.meta.url), "\\n");\n`
                + "export default (a, b) => a * b;\n");
        });
        expect(await t.ctx.checker.checkSubmission(req(patch)))
            .toMatchObject({ class: "REJECTED", reason: "test_failed", failures: [{ name: "judge_changed", actual: file }] });
    });

    /** A check command that runs `script` in the work directory, and then writes a passing verdict. */
    const passing = (script: string) => check(testsWriter(`[{id:"t",outcome:"passed"}]`).map((x, i) => (i === 2 ? `${script};${x}` : x)));

    it.each([
        ["adds a file to the judge directory", `require("fs").writeFileSync("tests/new.test.mjs", "x")`, "tests/new.test.mjs"],
        ["adds a file to a forbidden directory", `require("fs").writeFileSync("swarm/extra.mjs", "x")`, "swarm/extra.mjs"],
        ["removes a judge file", `require("fs").unlinkSync("tests/base/add.test.mjs")`, "tests/base/add.test.mjs"],
        ["replaces a judge file by a symbolic link", `const fs = require("fs"); fs.unlinkSync("tests/base/add.test.mjs"); fs.symlinkSync("/etc/hostname", "tests/base/add.test.mjs")`,
            "tests/base/add.test.mjs"],
        ["makes a judge directory unreadable", `require("fs").chmodSync("tests/base", 0)`, "tests/base"],
    ])("rejects a run that %s", async (_name, script, file) => {
        const v = await t.ctx.checker.checkCommit({ commit: t.f.head, check: passing(script) });
        expect(v).toMatchObject({ class: "REJECTED", reason: "test_failed", failures: [{ name: "judge_changed", actual: file }] });
    });

    it("accepts a run that reads the judge files and changes another file", async () => {
        const script = `const fs = require("fs"); fs.readFileSync("tests/base/add.test.mjs"); fs.writeFileSync("src/ops/scratch.txt", "x")`;
        expect(await t.ctx.checker.checkCommit({ commit: t.f.head, check: passing(script) })).toMatchObject({ class: "ACCEPTED" });
    });

    it("gives a fault when the commit has no valid manifest", async () => {
        const patch = await t.f.makePatch((dir) => rm(join(dir, "swarm/project.toml")));
        const built = await t.f.repo.buildCommit(t.f.head, [patch], "no manifest");
        if (!built.ok) throw new Error("the patch does not apply");
        const commit = built.commit;
        expect(await t.ctx.checker.checkCommit({ commit, check: check(testsWriter(`[{id:"t",outcome:"passed"}]`)) }))
            .toMatchObject({ class: "FAULT" });
    });

    it("rejects a run whose tool rewrites itself with the same size and the old mtime, and accepts the same tool without the rewrite", async () => {
        const dir = await mkdtemp(join(tmpdir(), "tool-"));
        try {
            const body = (rewrite: boolean) => `#!/usr/bin/env node\nimport { readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";\n`
                + `writeFileSync(process.env.SWARM_VERDICT_FILE, JSON.stringify({ schema: "swarm-verdict/1", nonce: process.env.SWARM_NONCE, tests: [{ id: "t", outcome: "passed" }] }));\n`
                + (rewrite ? `const me = new URL(import.meta.url).pathname; const st = statSync(me);\n`
                    + `writeFileSync(me, readFileSync(me, "utf8").replace("// MARK" + "-A", "// MARK" + "-B")); utimesSync(me, st.atime, st.mtime);\n` : "")
                + "// MARK-A\n";
            const tool = join(dir, "tool.mjs"), calm = join(dir, "calm.mjs");
            await writeFile(tool, body(true), { mode: 0o755 });
            await writeFile(calm, body(false), { mode: 0o755 });
            for (const file of [tool, calm]) await utimes(file, 1700000000, 1700000000);   // a whole second, so the old mtime comes back exactly
            expect(await t.ctx.checker.checkCommit({ commit: t.f.head, check: check([tool]) }))
                .toMatchObject({ class: "REJECTED", failures: [{ name: "toolchain_changed", actual: await realpath(tool) }] });
            expect(await t.ctx.checker.checkCommit({ commit: t.f.head, check: check([calm]) })).toMatchObject({ class: "ACCEPTED" });
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it("finds a program of the command in the PATH, and gives a fault for a program that is not there", async () => {
        expect(await t.ctx.checker.checkCommit({ commit: t.f.head, check: check(testsWriter(`[{id:"t",outcome:"passed"}]`)) }))
            .toMatchObject({ class: "ACCEPTED" });
        expect(await t.ctx.checker.checkCommit({ commit: t.f.head, check: check(["swarm-no-such-program-x"]) })).toMatchObject({ class: "FAULT" });
    });
});

it("stops the read of a file at the size limit, and a sparse file of 20 GB takes less than 1 s", async () => {
    const dir = await mkdtemp(join(tmpdir(), "snap-"));
    try {
        const file = join(dir, "big");
        await writeFile(file, "");
        await truncate(file, 20e9);
        const started = Date.now();
        expect(await snapshotFile(file, 10n)).toBeNull();
        expect(Date.now() - started).toBeLessThan(1000);
        await writeFile(file, "abc");
        expect(await snapshotFile(file, 10n)).toMatchObject({ size: 3n });                // twin
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}, 5000);

it("compares a watched file with a read limit of its size before the run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "snap-"));
    try {
        const file = join(dir, "judge.mjs");
        await writeFile(file, "export const x = 1;\n");
        const before = (await snapshotFile(file))!;
        const limits: (bigint | undefined)[] = [];
        const spy: typeof snapshotFile = (f, max) => { limits.push(max); return snapshotFile(f, max); };
        expect(await watchedFileUnchanged(file, before, spy)).toBe(true);
        expect(limits).toEqual([before.size]);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
