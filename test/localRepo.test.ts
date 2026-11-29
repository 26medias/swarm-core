import { existsSync } from "node:fs";
import { mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul } from "./helpers/edits";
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
