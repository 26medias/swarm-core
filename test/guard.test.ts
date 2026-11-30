import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { DomainError } from "../src/errors";
import type { ChangedPath } from "../src/git/repository";
import { classifyPath, hasControlChars, hasHiddenNameChars, staticGuard } from "../src/guard";
import { parseManifest } from "../src/manifest";
import { normalizePrefix, prefixMatches, scopesOverlap } from "../src/scope";

const m = parseManifest(readFileSync("fixtures/calc/swarm/project.toml", "utf8"));
const unit = { scopeWrite: ["src/ops/mul.mjs"] };
const add = (path: string, over: Partial<ChangedPath> = {}): ChangedPath =>
    ({ path, status: "A", mode: "100644", size: 10, binary: false, ...over });

it("parses the fixture manifest", () => {
    expect(m.projectId).toBe("calc");
    expect(m.judgeRoot).toBe("tests");
    expect(m.checks.default).toEqual({
        id: "default", image: "node:24-slim", command: ["node", "swarm/check.mjs"], timeoutS: 120,
        memoryMb: 4096, cpus: 4, pids: 512, diskMb: 4096,
    });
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
    [[add("src/ops/mul.mjs", { size: 5242881 })], "guard", "too_large", "src/ops/mul.mjs"],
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

it("accepts a size of exactly max_file_bytes of [limits] (5 MB by default)", () => {
    expect(staticGuard([add("src/ops/mul.mjs", { size: 5242880 })], unit, m)).toMatchObject({ ok: true });
});

it("refuses a regression check named like a property of Object.prototype", () => {
    const bad = readFileSync("fixtures/calc/swarm/project.toml", "utf8").replace('check = "default"', 'check = "toString"');
    expect(() => parseManifest(bad)).toThrow(/regression/);
});

const wide = { scopeWrite: ["src/ops/", "data/", "bin/", "lib/"] };

it("parses the path classes of the fixture manifest", () => {
    expect(m.forbiddenNames).toContain("build.rs");
    expect(m.forbiddenNames).toContain("GNUmakefile");
    expect(m.protectedPaths).toEqual(["bin/"]);
    expect(m.contained).toEqual([
        { prefix: "data/", types: [".json"], binary: false, maxFileBytes: 52428800 },
        { prefix: "assets/", types: [".png", ".bin"], binary: true, maxFileBytes: 3145728 },
    ]);
});

it.each([
    [`contained = [{ prefix = "data/" }]`, /paths\.contained/],
    [`contained = [{ prefix = "data/", types = ["json"] }]`, /paths\.contained/],
])("refuses the manifest line %s", (line, error) => {
    const text = readFileSync("fixtures/calc/swarm/project.toml", "utf8").replace(/^contained = .*$/m, line);
    expect(() => parseManifest(text)).toThrow(error);
});

it.each([
    ["swarm/check.mjs", "forbidden"],
    ["src/ops/package.json", "forbidden"],
    ["src/ops/x/Package.json", "forbidden"],
    ["lib/.claude/settings.json", "forbidden"],
    ["tests/base/add.test.mjs", "judge"],
    ["bin/calc.mjs", "protected"],
    ["data/a.json", "contained"],
    ["src/ops/add.mjs", "native"],
    ["README.md", "native"],
])("classifies %s as %s", (path, pathClass) => {
    expect(classifyPath(path, m)).toBe(pathClass);
});

it.each([
    ["src/ops/deep/package.json", "forbidden_name"],
    ["src/ops/x/Package.json", "forbidden_name"],
    ["src/ops/pac\u212Aage.json", "forbidden_name"],
    ["src/ops/makefile", "forbidden_name"],
    ["src/ops/GNUmakefile", "forbidden_name"],
    ["src/ops/build.rs", "forbidden_name"],
    ["lib/.claude/settings.json", "forbidden_name"],
    ["lib/x/Makefile", "forbidden_name"],
    ["src/ops/a\u202Eb.mjs", "forbidden_path"],
    ["src/ops/a\nb.mjs", "forbidden_path"],
    ["data/level.js", "file_type"],
    ["data/deep/level.JSON", "file_type"],
])("refuses %j with %s", (path, code) => {
    expect(staticGuard([add(path)], wide, m)).toEqual({ ok: false, reason: "guard", code, path });
});

it.each([
    [["data/level.json"], "contained"],
    [["src/ops/mul.mjs"], "native"],
    [["data/a.json", "src/ops/mul.mjs"], "native"],
    [["bin/calc.mjs", "data/a.json"], "protected"],
])("records the strictest class of %j as %s", (paths, pathClass) => {
    expect(staticGuard(paths.map((p) => add(p)), wide, m)).toEqual({ ok: true, pathClass });
});

it("permits the delete of a file whose type the contained path does not permit", () => {
    expect(staticGuard([add("data/old.txt", { status: "D", mode: "000000" })], wide, m)).toEqual({ ok: true, pathClass: "contained" });
});

it.each([
    ["a right-to-left override", Buffer.from("a\u202Eb\n")],
    ["a zero-width space", Buffer.from("a\u200Bb\n")],
    ["a soft hyphen", Buffer.from("a\u00ADb\n")],
    ["an Arabic letter mark", Buffer.from("a\u061Cb\n")],
    ["a line separator", Buffer.from("a\u2028b\n")],
    ["a Hangul filler letter", Buffer.from("const a\u{3164} = 1;\n")],
    ["a leading byte order mark", Buffer.from("\uFEFFexport default 1;\n")],
    ["an escape character", Buffer.from("a\u001b[31mb\n")],
    ["bytes that are not UTF-8", Buffer.from([0x61, 0xff, 0x0a])],
])("refuses a text file with %s", (_name, content) => {
    const contents = new Map([["src/ops/mul.mjs", content]]);
    expect(staticGuard([add("src/ops/mul.mjs")], wide, m, { contents }))
        .toEqual({ ok: false, reason: "guard", code: "control_chars", path: "src/ops/mul.mjs" });
});

it("accepts tabs, carriage returns, a no-break space, and accented letters", () => {
    const contents = new Map([["src/ops/mul.mjs", Buffer.from("a\tb\r\n\u00A0\u00E9\n")]]);
    expect(staticGuard([add("src/ops/mul.mjs")], wide, m, { contents })).toEqual({ ok: true, pathClass: "native" });
});

it("lets an owner change touch judge and forbidden paths, and keeps the other rules", () => {
    const none = { scopeWrite: [] };
    expect(staticGuard([add("swarm/project.toml", { status: "M" }), add("tests/base/x.test.mjs")], none, m, { owner: true }))
        .toEqual({ ok: true, pathClass: "forbidden" });
    expect(staticGuard([add("tests/base/x.test.mjs")], none, m, { owner: true })).toEqual({ ok: true, pathClass: "judge" });
    expect(staticGuard([add("src/link", { mode: "120000" })], none, m, { owner: true })).toMatchObject({ ok: false, code: "bad_mode" });
    expect(staticGuard([add("src/a\u202Eb")], none, m, { owner: true })).toMatchObject({ ok: false, code: "forbidden_path" });
    expect(staticGuard([], none, m, { owner: true })).toMatchObject({ ok: false, code: "empty_diff" });
});

it.each([
    ["U+00AD", "\u00AD"], ["U+061C", "\u061C"], ["U+180E", "\u180E"], ["U+2028", "\u2028"], ["U+2029", "\u2029"],
    ["U+3164", "\u3164"], ["U+115F", "\u115F"], ["U+1160", "\u1160"], ["U+FFA0", "\uFFA0"], ["U+202E", "\u202E"],
    ["U+200B", "\u200B"], ["U+200D", "\u200D"], ["U+2066", "\u2066"], ["U+0000", "\0"], ["U+001B", "\x1b"],
    ["U+007F", "\x7f"], ["U+0085", "\u0085"], ["U+000B", "\x0b"], ["U+000C", "\x0c"],
    ["U+FE00", "\u{FE00}"], ["U+FE0F", "\u{FE0F}"], ["U+E0100", "\u{E0100}"], ["U+E01EF", "\u{E01EF}"],
    ["U+034F", "\u{034F}"], ["U+17B4", "\u{17B4}"], ["U+17B5", "\u{17B5}"],
])("hasControlChars refuses %s and hasHiddenNameChars refuses it in a name", (_n, ch) => {
    expect(hasControlChars(Buffer.from(`a${ch}b`))).toBe(true);
    expect(hasHiddenNameChars(`src/a${ch}b`)).toBe(true);
});

it("hasControlChars passes tab, LF, CR, e acute, space, no-break space, and a CJK letter; a name refuses tab, LF, CR", () => {
    expect(hasControlChars(Buffer.from("a\tb\nc\rd \u00E9\u00A0\u4E2D"))).toBe(false);
    for (const ch of ["\t", "\n", "\r"]) expect(hasHiddenNameChars(`src/a${ch}b`)).toBe(true);
    for (const p of ["src/ops/a b.mjs", "src/\u00E9.mjs"]) expect(hasHiddenNameChars(p)).toBe(false);
});

it("refuses a name that has a zero width joiner, in each path class", () => {
    for (const p of ["src/ops/a\u200Db.mjs", "data/a\u200Cb.json", "bin/a\u200Db"]) {
        expect(staticGuard([add(p)], wide, m)).toMatchObject({ ok: false, code: "forbidden_path", path: p });
    }
});
