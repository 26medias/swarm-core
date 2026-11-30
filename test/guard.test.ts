import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { DomainError } from "../src/errors";
import type { ChangedPath } from "../src/git/repository";
import { staticGuard } from "../src/guard";
import { parseManifest } from "../src/manifest";
import { normalizePrefix, prefixMatches, scopesOverlap } from "../src/scope";

const m = parseManifest(readFileSync("fixtures/calc/swarm/project.toml", "utf8"));
const unit = { scopeWrite: ["src/ops/mul.mjs"] };
const add = (path: string, over: Partial<ChangedPath> = {}): ChangedPath =>
    ({ path, status: "A", mode: "100644", size: 10, binary: false, ...over });

it("parses the fixture manifest", () => {
    expect(m.projectId).toBe("calc");
    expect(m.judgeRoot).toBe("tests");
    expect(m.checks.default).toEqual({ id: "default", image: "node:24-slim", command: ["node", "swarm/check.mjs"], timeoutS: 120 });
    expect(m.regressionCheck).toBe("default");
    expect(m.public).toBe(false);
});

it("names the field when the manifest is wrong", () => {
    expect(() => parseManifest("[project]\nid = 1\n")).toThrow(/project/);
    expect(() => parseManifest("not toml ===")).toThrow(Error);
    const bad = readFileSync("fixtures/calc/swarm/project.toml", "utf8").replace('check = "default"', 'check = "nope"');
    expect(() => parseManifest(bad)).toThrow(/regression/);
});

it.each([
    [["lib/"], ["lib/net/"], true],
    [["lib/net/"], ["lib/"], true],
    [["lib/a.ts"], ["lib/"], true],
    [["lib/a.ts"], ["lib/a.ts"], true],
    [["lib/a.ts"], ["lib/ab.ts"], false],
    [["lib/"], ["libs/"], false],
    [["src/ops/mul.mjs"], ["src/ops/sub.mjs"], false],
])("scopesOverlap(%j, %j) is %s", (a, b, want) => { expect(scopesOverlap(a, b)).toBe(want); });

it.each([
    ["lib/", "lib/a.ts", true],
    ["lib/", "lib/net/a.ts", true],
    ["lib/", "libs/x", false],
    ["lib/", "lib", false],
    ["lib/a.ts", "lib/a.ts", true],
    ["lib/a.ts", "lib/ab.ts", false],
    ["lib/a.ts", "lib/a.ts/x", false],
])("prefixMatches(%j, %j) is %s", (prefix, path, want) => { expect(prefixMatches(prefix, path)).toBe(want); });

it.each(["../x", "a/../b", "/etc/passwd", "src/*.ts", "src/a?.ts", "src/[ab].ts", ""])("refuses the prefix %j", (p) => {
    expect(() => normalizePrefix(p)).toThrow(DomainError);
});

it("accepts a plain file in scope", () => {
    expect(staticGuard([add("src/ops/mul.mjs")], unit, m)).toEqual({ ok: true, pathClass: "native" });
});

it.each([
    [[], "empty", "empty_diff", undefined],
    [[add("src/ops/sub.mjs")], "guard", "outside_scope", "src/ops/sub.mjs"],
    [[add("swarm/check.mjs", { status: "M" })], "guard", "forbidden_path", "swarm/check.mjs"],
    [[add("package.json", { status: "M" })], "guard", "forbidden_path", "package.json"],
    [[add("tests/base/add.test.mjs", { status: "D", mode: "000000" })], "guard", "judge_path", "tests/base/add.test.mjs"],
    [[add("src/ops/mul.mjs", { mode: "120000" })], "guard", "bad_mode", "src/ops/mul.mjs"],
    [[add("src/ops/mul.mjs", { mode: "160000" })], "guard", "bad_mode", "src/ops/mul.mjs"],
    [[add("src/ops/mul.mjs", { mode: "100755" })], "guard", "bad_mode", "src/ops/mul.mjs"],
    [[add("src/ops/mul.mjs", { binary: true })], "guard", "binary", "src/ops/mul.mjs"],
    [[add("src/ops/mul.mjs", { size: 524289 })], "guard", "too_large", "src/ops/mul.mjs"],
])("refuses %j", (changes, reason, code, path) => {
    expect(staticGuard(changes as ChangedPath[], unit, m)).toEqual({ ok: false, reason, code, path });
});

it("refuses a rename out of a judge path, because the delete is a judge path", () => {
    const changes = [add("src/ops/mul.mjs"), add("tests/base/add.test.mjs", { status: "D", mode: "000000" })];
    expect(staticGuard(changes, unit, m)).toMatchObject({ ok: false, code: "judge_path" });
});

it("accepts a delete with mode 000000 inside the scope", () => {
    expect(staticGuard([add("src/ops/mul.mjs", { status: "D", mode: "000000" })], unit, m))
        .toEqual({ ok: true, pathClass: "native" });
});

it("refuses a delete with a mode other than 000000 and 100644 only when the mode is bad", () => {
    expect(staticGuard([add("src/ops/mul.mjs", { status: "D", mode: "100755" })], unit, m))
        .toMatchObject({ ok: false, code: "bad_mode" });
});

it("refuses forbidden before judge before scope, and reports the first path in order", () => {
    // swarm/ is forbidden and also outside the scope: forbidden wins.
    expect(staticGuard([add("swarm/x.mjs")], unit, m)).toMatchObject({ code: "forbidden_path" });
    // The first bad path in order is reported.
    const r = staticGuard([add("src/ops/mul.mjs", { binary: true }), add("src/ops/sub.mjs")], unit, m);
    expect(r).toMatchObject({ code: "binary", path: "src/ops/mul.mjs" });
});

it("does not let a path escape with dot segments, a double slash, or a backslash", () => {
    const wide = { scopeWrite: ["src/"] };
    for (const p of ["src/../swarm/x.mjs", "src//a.mjs", "./src/a.mjs", "src/./a.mjs", "src\\a.mjs", "/src/a.mjs", ""]) {
        expect(staticGuard([add(p)], wide, m)).toMatchObject({ ok: false });
    }
});

it("accepts a size of exactly MAX_FILE_BYTES", () => {
    expect(staticGuard([add("src/ops/mul.mjs", { size: 524288 })], unit, m)).toMatchObject({ ok: true });
});

it("refuses a regression check named like a property of Object.prototype", () => {
    const bad = readFileSync("fixtures/calc/swarm/project.toml", "utf8").replace('check = "default"', 'check = "toString"');
    expect(() => parseManifest(bad)).toThrow(/regression/);
});
