import { existsSync } from "node:fs";
import { mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { git } from "../src/git/localRepo";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul, writeMulAsAdd, writeSub } from "./helpers/edits";
import { pushForeignCommit, type FixtureRepo } from "./helpers/repo";

let t: TestCtx;
let f: FixtureRepo;
beforeEach(async () => {
    t = await testCtx();
    f = t.f;
});
afterEach(async () => {
    await t.drop();
});

it("reads the head and a file", async () => {
    expect(await f.repo.headOfMain()).toBe(f.head);
    expect((await f.repo.readFile(f.head, "src/ops/add.mjs"))?.toString()).toContain("a + b");
    expect(await f.repo.readFile(f.head, "nope.txt")).toBeNull();
});

it("builds a commit from a patch and reports the changed paths", async () => {
    const built = await f.repo.buildCommit(f.head, [await f.makePatch(writeMul)], "test");
    if (!built.ok) throw new Error("patch must apply");
    expect(await f.repo.diffPaths(f.head, built.commit)).toEqual([
        { path: "src/ops/mul.mjs", status: "A", mode: "100644", size: 32, binary: false },
    ]);
});

it("skips a patch of zero bytes, and reports the index of a patch that does not apply", async () => {
    const empty = await f.repo.buildCommit(f.head, [Buffer.from("")], "t");
    if (!empty.ok) throw new Error("an empty patch must give a commit");
    expect(await f.repo.diffPaths(f.head, empty.commit)).toEqual([]);
    const bad = Buffer.from("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-nope\n+yes\n");
    const good = await f.makePatch(async (dir) => {
        await writeFile(join(dir, "a.txt"), "a\n");
    });
    expect(await f.repo.buildCommit(f.head, [good, bad], "t")).toEqual({ ok: false, failedIndex: 1 });
});

it("makes a patch that adds files, and refuses a path that exists", async () => {
    const patch = await f.repo.makeAddPatch(f.head, [
        { path: "tests/units/U-x-0001/a.test.mjs", content: Buffer.from("x\n") },
    ]);
    const built = await f.repo.buildCommit(f.head, [patch], "t");
    if (!built.ok) throw new Error("patch must apply");
    expect((await f.repo.diffPaths(f.head, built.commit)).map((p) => [p.path, p.status])).toEqual([
        ["tests/units/U-x-0001/a.test.mjs", "A"],
    ]);
    await expect(
        f.repo.makeAddPatch(f.head, [{ path: "src/ops/add.mjs", content: Buffer.from("x") }]),
    ).rejects.toMatchObject({ code: "exists" });
});

it("shows a rename as a delete and an add, and reports the mode of a symbolic link", async () => {
    const patch = await f.makePatch(async (dir) => {
        await rename(join(dir, "tests/base/add.test.mjs"), join(dir, "src/add.test.mjs"));
        await symlink("/etc/passwd", join(dir, "src/link"));
    });
    const built = await f.repo.buildCommit(f.head, [patch], "t");
    if (!built.ok) throw new Error("patch must apply");
    const paths = await f.repo.diffPaths(f.head, built.commit);
    expect(paths.find((p) => p.path === "tests/base/add.test.mjs")?.status).toBe("D");
    expect(paths.find((p) => p.path === "src/add.test.mjs")?.status).toBe("A");
    expect(paths.find((p) => p.path === "src/link")?.mode).toBe("120000");
});

it("reports the mode of a submodule link, with size 0", async () => {
    const gitlink = Buffer.from(
        "diff --git a/src/sub b/src/sub\nnew file mode 160000\nindex 0000000..1111111111111111111111111111111111111111\n--- /dev/null\n+++ b/src/sub\n@@ -0,0 +1 @@\n+Subproject commit 1111111111111111111111111111111111111111\n",
    );
    const built = await f.repo.buildCommit(f.head, [gitlink], "t");
    if (!built.ok) throw new Error("patch must apply");
    expect(await f.repo.diffPaths(f.head, built.commit)).toEqual([
        { path: "src/sub", status: "A", mode: "160000", size: 0, binary: false },
    ]);
});

it("marks a binary file, also when its name has special characters", async () => {
    const patch = await f.makePatch(async (dir) => {
        await writeFile(join(dir, "src/é bin.bin"), Buffer.from([0, 1, 2, 0, 255]));
    });
    const built = await f.repo.buildCommit(f.head, [patch], "t");
    if (!built.ok) throw new Error("patch must apply");
    expect(await f.repo.diffPaths(f.head, built.commit)).toMatchObject([{ path: "src/é bin.bin", binary: true }]);
});

it("materializes a commit with no .git directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mat-"));
    await f.repo.materialize(f.head, dir);
    expect(existsSync(join(dir, "bin/calc.mjs"))).toBe(true);
    expect(existsSync(join(dir, ".git"))).toBe(false);
});

it("materializes a file that a .gitattributes file marks with export-ignore", async () => {
    const patch = await f.makePatch(async (dir) => {
        await writeFile(join(dir, ".gitattributes"), "src/ops/add.mjs export-ignore\n");
    });
    const built = await f.repo.buildCommit(f.head, [patch], "t");
    if (!built.ok) throw new Error("patch must apply");
    const dir = await mkdtemp(join(tmpdir(), "mat-"));
    try {
        await f.repo.materialize(built.commit, dir);
        expect(existsSync(join(dir, "src/ops/add.mjs"))).toBe(true);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

it("moves main forward only by a fast-forward, and reads trailers", async () => {
    const p = await f.makePatch(async (dir) => {
        await writeFile(join(dir, "a.txt"), "a\n");
    });
    const c1 = await f.repo.buildCommit(f.head, [p], "land a\n\nSwarm-Unit: U-calc-0001\nSwarm-Submission: S-1");
    if (!c1.ok) throw new Error("must build");
    await f.repo.pushStaging(c1.commit);
    expect(await f.repo.fastForwardMain(c1.commit)).toEqual({ ok: true });
    expect(await f.repo.trailersSince(f.head)).toEqual([
        { commit: c1.commit, trailers: { "Swarm-Unit": "U-calc-0001", "Swarm-Submission": "S-1" } },
    ]);
    const p2 = await f.makePatch(async (dir) => {
        await writeFile(join(dir, "b.txt"), "b\n");
    });
    const c2 = await f.repo.buildCommit(f.head, [p2], "sibling of c1");
    if (!c2.ok) throw new Error("must build");
    expect(await f.repo.fastForwardMain(c2.commit)).toEqual({ ok: false, reason: "not_fast_forward" });
    expect(await f.repo.headOfMain()).toBe(c1.commit);
});

it("gives correct results when calls come at the same time and the remote moved", async () => {
    const newHead = await pushForeignCommit(f); // the next fetch must update a reference
    const heads = await Promise.all(Array.from({ length: 12 }, () => f.repo.headOfMain()));
    expect(new Set(heads)).toEqual(new Set([newHead]));
});

it("refuses a commit argument that is not 40 hex characters, and creates no file from an option", async () => {
    const out = join(await mkdtemp(join(tmpdir(), "inject-")), "out");
    const dir = await mkdtemp(join(tmpdir(), "mat-"));
    await expect(f.repo.diffPaths(f.head, `--output=${out}`)).rejects.toMatchObject({ code: "path" });
    await expect(f.repo.diffPaths(`--output=${out}`, f.head)).rejects.toMatchObject({ code: "path" });
    await expect(f.repo.materialize(`--output=${out}`, dir)).rejects.toMatchObject({ code: "path" });
    expect(existsSync(out)).toBe(false);
    for (const bad of ["main", "HEAD", "origin/main", "--all", "+" + f.head, f.head.slice(0, 39), f.head.toUpperCase(), f.head + "\n", ""]) {
        await expect(f.repo.readFile(bad, "src/ops/add.mjs")).rejects.toMatchObject({ code: "path" });
        await expect(f.repo.buildCommit(bad, [], "t")).rejects.toMatchObject({ code: "path" });
        await expect(f.repo.makeAddPatch(bad, [{ path: "x.txt", content: Buffer.from("x") }])).rejects.toMatchObject({ code: "path" });
        await expect(f.repo.diffPaths(bad, f.head)).rejects.toMatchObject({ code: "path" });
        await expect(f.repo.diffPaths(f.head, bad)).rejects.toMatchObject({ code: "path" });
        await expect(f.repo.materialize(bad, dir)).rejects.toMatchObject({ code: "path" });
        await expect(f.repo.pushStaging(bad)).rejects.toMatchObject({ code: "path" });
        await expect(f.repo.fastForwardMain(bad)).rejects.toMatchObject({ code: "path" });
        await expect(f.repo.trailersSince(bad)).rejects.toMatchObject({ code: "path" });
    }
    await rm(dir, { recursive: true, force: true });
});

it("does not force-push main when the commit argument starts with a plus sign", async () => {
    const p1 = await f.makePatch(async (dir) => {
        await writeFile(join(dir, "a.txt"), "a\n");
    });
    const c1 = await f.repo.buildCommit(f.head, [p1], "c1");
    const p2 = await f.makePatch(async (dir) => {
        await writeFile(join(dir, "b.txt"), "b\n");
    });
    const c2 = await f.repo.buildCommit(f.head, [p2], "c2");
    if (!c1.ok || !c2.ok) throw new Error("must build");
    expect(await f.repo.fastForwardMain(c1.commit)).toEqual({ ok: true });
    await expect(f.repo.fastForwardMain("+" + c2.commit)).rejects.toMatchObject({ code: "path" });
    expect(await f.repo.headOfMain()).toBe(c1.commit);
});

it("makes an add patch that does not write through a symbolic link of the base tree", async () => {
    const outside = await mkdtemp(join(tmpdir(), "outside-"));
    const dir = await mkdtemp(join(tmpdir(), "link-"));
    try {
        await git(["clone", "--quiet", f.barePath, dir]);
        await symlink(outside, join(dir, "tests/units"));
        await git(["add", "tests/units"], { cwd: dir });
        await git(["commit", "--quiet", "-m", "link"], { cwd: dir });
        await git(["push", "--quiet", "origin", "HEAD:refs/heads/main"], { cwd: dir });
        const head = await f.repo.headOfMain();
        await expect(
            f.repo.makeAddPatch(head, [{ path: "tests/units/U-x-0001/a.mjs", content: Buffer.from("pwn\n") }]),
        ).rejects.toMatchObject({ code: "path" });
        expect(existsSync(join(outside, "U-x-0001/a.mjs"))).toBe(false);
        expect(existsSync(join(outside, "U-x-0001"))).toBe(false);
    } finally {
        await rm(dir, { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
    }
});

it("makes an add patch with the right content and mode, also for a file in a new directory", async () => {
    const patch = await f.repo.makeAddPatch(f.head, [
        { path: "tests/units/U-x-0001/a.mjs", content: Buffer.from("one\n") },
        { path: "tests/units/U-x-0001/b.bin", content: Buffer.from([0, 1, 2, 255]) },
    ]);
    const built = await f.repo.buildCommit(f.head, [patch], "t");
    if (!built.ok) throw new Error("patch must apply");
    expect(await f.repo.diffPaths(f.head, built.commit)).toMatchObject([
        { path: "tests/units/U-x-0001/a.mjs", status: "A", mode: "100644", size: 4, binary: false },
        { path: "tests/units/U-x-0001/b.bin", status: "A", mode: "100644", size: 4, binary: true },
    ]);
    expect((await f.repo.readFile(built.commit, "tests/units/U-x-0001/a.mjs"))?.toString()).toBe("one\n");
});

it.each(["../x.txt", "a/../../x.txt", "/etc/x.txt", "..", ".", "tests/../../x.txt"])(
    "refuses the add-patch path %s with a domain error, and writes no file",
    async (path) => {
        const outside = join(f.barePath, "..", "x.txt");
        await expect(
            f.repo.makeAddPatch(f.head, [{ path, content: Buffer.from("x") }]),
        ).rejects.toMatchObject({ code: "path" });
        expect(existsSync(outside)).toBe(false);
        expect(existsSync("/etc/x.txt")).toBe(false);
    },
);

it("refuses an add-patch path inside the .git directory", async () => {
    await expect(
        f.repo.makeAddPatch(f.head, [{ path: ".git/hooks/x", content: Buffer.from("x") }]),
    ).rejects.toMatchObject({ code: "path" });
});

it("builds one commit for each item, each on the one before", async () => {
    const r = await f.repo.buildChain(f.head, [
        { patches: [await f.makePatch(writeMul)], message: "one" },
        { patches: [await f.makePatch(writeSub), Buffer.from("")], message: "two" },
    ]);
    if (!r.ok) throw new Error("the chain must build");
    expect(r.commits).toHaveLength(2);
    expect((await f.repo.diffPaths(f.head, r.commits[0])).map((p) => p.path)).toEqual(["src/ops/mul.mjs"]);
    expect((await f.repo.diffPaths(r.commits[0], r.commits[1])).map((p) => p.path)).toEqual(["src/ops/sub.mjs"]);
});

it("reports the first item and the patch in it that does not apply", async () => {
    expect(await f.repo.buildChain(f.head, [
        { patches: [await f.makePatch(writeMul)], message: "a" },
        { patches: [await f.makePatch(writeSub), await f.makePatch(writeMulAsAdd)], message: "b" },
    ])).toEqual({ ok: false, failedItem: 1, failedPatch: 1 });
});

it("makes a patch that undoes a commit, and it applies on a later commit", async () => {
    const r = await f.repo.buildChain(f.head, [
        { patches: [await f.makePatch(writeMul)], message: "mul" },
        { patches: [await f.makePatch(writeSub)], message: "sub" },
    ]);
    if (!r.ok) throw new Error("the chain must build");
    const after = await f.repo.buildChain(r.commits[1], [{ patches: [await f.repo.makeRevertPatch(r.commits[0])], message: "revert" }]);
    if (!after.ok) throw new Error("the revert must apply");
    expect(await f.repo.readFile(after.commits[0], "src/ops/mul.mjs")).toBeNull();
    expect(await f.repo.readFile(after.commits[0], "src/ops/sub.mjs")).not.toBeNull();
});

it.each(["main", "HEAD", "--all", "+" + "a".repeat(40), "a".repeat(39)])("refuses the commit argument %j", async (bad) => {
    await expect(f.repo.buildChain(bad, [])).rejects.toMatchObject({ code: "path" });
    await expect(f.repo.makeRevertPatch(bad)).rejects.toMatchObject({ code: "path" });
});
