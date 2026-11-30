import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { git, LocalGitRepository } from "../../src/git/localRepo";

const FIXTURE = fileURLToPath(new URL("../../fixtures/calc", import.meta.url));

export interface FixtureRepo {
    barePath: string;
    head: string;
    repo: LocalGitRepository;
    /** Clones the bare repository at `head`, runs `edit` in the clone, and returns the patch of the change. */
    makePatch(edit: (workDir: string) => Promise<void>): Promise<Buffer>;
    /** The same as `makePatch`, with a checkout of `base` in place of `head`. */
    makePatchAt(base: string, edit: (workDir: string) => Promise<void>): Promise<Buffer>;
    cleanup(): Promise<void>;
}

/** Copies the template `fixtures/calc` to a temporary directory, commits it, and makes a bare repository from it. */
export async function makeFixtureRepo(): Promise<FixtureRepo> {
    const root = await mkdtemp(path.join(tmpdir(), "swarm-fixture-"));
    const cleanup = () => rm(root, { recursive: true, force: true });
    try {
        const source = path.join(root, "source");
        const barePath = path.join(root, "bare.git");
        await cp(FIXTURE, source, { recursive: true });
        await git(["init", "--quiet", "-b", "main"], { cwd: source });
        await git(["add", "-A"], { cwd: source });
        await git(["commit", "--quiet", "-m", "fixture"], { cwd: source });
        await git(["clone", "--quiet", "--bare", source, barePath]);
        const head = (await git(["rev-parse", "HEAD"], { cwd: source })).toString().trim();
        const repo = new LocalGitRepository(barePath, path.join(root, "scratch"));
        // Make the clone of the repository now. A later push of a foreign commit then moves the remote
        // after the clone, so the next fetch must update a reference.
        await repo.headOfMain();
        let count = 0;
        const makePatchAt = async (base: string, edit: (workDir: string) => Promise<void>): Promise<Buffer> => {
            const dir = path.join(root, `patch-${count++}`);
            try {
                await git(["clone", "--quiet", barePath, dir]);
                await git(["checkout", "--quiet", "--detach", base], { cwd: dir });
                await edit(dir);
                await git(["add", "-A"], { cwd: dir });
                return await git(["diff", "--cached", "--binary", "--src-prefix=a/", "--dst-prefix=b/", "HEAD"], { cwd: dir });
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        };
        return {
            barePath,
            head,
            repo,
            makePatch: (edit) => makePatchAt(head, edit),
            makePatchAt,
            cleanup,
        };
    } catch (error) {
        await cleanup();
        throw error;
    }
}

let foreignCount = 0;

/** From a second clone, pushes one commit with no trailer to `main` of the bare repository. Returns the new commit. */
export async function pushForeignCommit(f: FixtureRepo): Promise<string> {
    const dir = await mkdtemp(path.join(path.dirname(f.barePath), "foreign-"));
    try {
        await git(["clone", "--quiet", f.barePath, dir]);
        await writeFile(path.join(dir, `foreign-${foreignCount++}.txt`), "foreign\n");
        await git(["add", "-A"], { cwd: dir });
        await git(["commit", "--quiet", "-m", "foreign commit"], { cwd: dir });
        await git(["push", "--quiet", "origin", "HEAD:refs/heads/main"], { cwd: dir });
        return (await git(["rev-parse", "HEAD"], { cwd: dir })).toString().trim();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

/** From a second clone, pushes one commit to `main` that writes `file` with `content`, with the message `message`. */
export async function pushCommitWith(f: FixtureRepo, file: string, content: string, message: string): Promise<void> {
    const dir = await mkdtemp(path.join(path.dirname(f.barePath), "foreign-"));
    try {
        await git(["clone", "--quiet", f.barePath, dir]);
        await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
        await writeFile(path.join(dir, file), content);
        await git(["add", file], { cwd: dir });
        await git(["commit", "--quiet", "-m", message], { cwd: dir });
        await git(["push", "--quiet", "origin", "HEAD:refs/heads/main"], { cwd: dir });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

/**
 * From a second clone at the head of `main`, runs `edit` (it can delete files), commits all changes with `message`,
 * pushes to `main`, and returns the new commit. The commit has no trailer, so the lander sees it as foreign.
 */
export async function commitToMain(f: FixtureRepo, edit: (workDir: string) => Promise<void>, message: string): Promise<string> {
    const dir = await mkdtemp(path.join(path.dirname(f.barePath), "foreign-"));
    try {
        await git(["clone", "--quiet", f.barePath, dir]);
        await edit(dir);
        await git(["add", "-A"], { cwd: dir });
        await git(["commit", "--quiet", "-m", message], { cwd: dir });
        await git(["push", "--quiet", "origin", "HEAD:refs/heads/main"], { cwd: dir });
        return (await git(["rev-parse", "HEAD"], { cwd: dir })).toString().trim();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}
