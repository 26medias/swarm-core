import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DomainError } from "../errors";
import type { BuildResult, ChainResult, ChangedPath, RepositoryBackend } from "./repository";

// The user's Git configuration must not change a result.
const GIT_OPTIONS = [
    "-c", "commit.gpgsign=false",
    "-c", "core.autocrlf=false",
    "-c", "core.hooksPath=/dev/null",
    "--literal-pathspecs",
];
const PATCH_ARGS = ["--binary", "--src-prefix=a/", "--dst-prefix=b/"];

export interface GitResult {
    code: number;
    stdout: Buffer;
    stderr: Buffer;
}

function gitEnv(): NodeJS.ProcessEnv {
    return {
        ...process.env,
        GIT_AUTHOR_NAME: "swarm",
        GIT_AUTHOR_EMAIL: "swarm@localhost",
        GIT_COMMITTER_NAME: "swarm",
        GIT_COMMITTER_EMAIL: "swarm@localhost",
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C",
    };
}

/** Runs git with an argument list. A non-zero exit code is a result, not an error. */
export function runGit(args: string[], opts: { cwd?: string; input?: Buffer | string } = {}): Promise<GitResult> {
    return new Promise((resolve, reject) => {
        const child = execFile(
            "git",
            [...GIT_OPTIONS, ...args],
            { cwd: opts.cwd, env: gitEnv(), encoding: "buffer", maxBuffer: 1 << 30 },
            (error, stdout, stderr) => {
                if (error && typeof error.code !== "number") reject(error);
                else resolve({ code: error ? (error.code as number) : 0, stdout, stderr });
            },
        );
        if (opts.input !== undefined) {
            child.stdin?.on("error", () => {});
            child.stdin?.end(opts.input);
        }
    });
}

/** Runs git and throws when the exit code is not 0. */
export async function git(args: string[], opts: { cwd?: string; input?: Buffer | string } = {}): Promise<Buffer> {
    const result = await runGit(args, opts);
    if (result.code !== 0) {
        throw new Error(`git ${args.join(" ")} failed (exit ${result.code}): ${result.stderr.toString().trim()}`);
    }
    return result.stdout;
}

const text = (buffer: Buffer): string => buffer.toString("utf8").trim();

const COMMIT_ID = /^[0-9a-f]{40}$/;

/** Refuses a value that is not a full commit id. A value such as `--output=x` or `+<id>` must never reach Git. */
function assertCommit(value: string): void {
    if (typeof value !== "string" || !COMMIT_ID.test(value)) {
        throw new DomainError("path", `not a commit id: ${JSON.stringify(String(value).slice(0, 60))}`);
    }
}

export class LocalGitRepository implements RepositoryBackend {
    private tail: Promise<unknown> = Promise.resolve();
    private clonePath: string | undefined;

    constructor(
        private readonly barePath: string,
        private readonly scratchDir: string,
    ) {}

    /** Runs `work` after all earlier work of this instance. A failure does not block the queue. */
    private enqueue<T>(work: () => Promise<T>): Promise<T> {
        const result = this.tail.then(work);
        this.tail = result.catch(() => undefined);
        return result;
    }

    /** The clone of the bare repository. Call it only from inside the queue. */
    private async clone(): Promise<string> {
        if (this.clonePath) return this.clonePath;
        const target = path.join(this.scratchDir, "clone");
        await mkdir(this.scratchDir, { recursive: true });
        await git(["clone", "--quiet", this.barePath, target]);
        // A `.gitattributes` file in a patch must not hide a file from `git archive` (`export-ignore`).
        // The file `info/attributes` of the clone has priority over the attributes of the tree.
        await mkdir(path.join(target, ".git/info"), { recursive: true });
        await writeFile(path.join(target, ".git/info/attributes"), "* -export-ignore -export-subst\n");
        this.clonePath = target;
        return target;
    }

    private async fetch(): Promise<string> {
        const clone = await this.clone();
        await git(["fetch", "--quiet", "origin"], { cwd: clone });
        return clone;
    }

    /** Runs `work` in a detached worktree of `base`. `tmp` is a directory next to the worktree for other files. */
    private async withWorktree<T>(base: string, work: (dir: string, tmp: string) => Promise<T>): Promise<T> {
        const clone = await this.clone();
        const tmp = await mkdtemp(path.join(this.scratchDir, "wt-"));
        const dir = path.join(tmp, "tree");
        try {
            await git(["worktree", "add", "--quiet", "--detach", "--end-of-options", dir, base], { cwd: clone });
            try {
                return await work(dir, tmp);
            } finally {
                await runGit(["worktree", "remove", "--force", dir], { cwd: clone });
            }
        } finally {
            await rm(tmp, { recursive: true, force: true });
        }
    }

    cloneUrl(): string {
        return this.barePath;
    }

    headOfMain(): Promise<string> {
        return this.enqueue(async () => {
            const clone = await this.fetch();
            return text(await git(["rev-parse", "origin/main"], { cwd: clone }));
        });
    }

    async readFile(commit: string, filePath: string): Promise<Buffer | null> {
        assertCommit(commit);
        return this.enqueue(async () => {
            const clone = await this.clone();
            const entry = (await git(["ls-tree", "-z", "--end-of-options", commit, "--", filePath], { cwd: clone })).toString("utf8");
            const match = /^(\d+) (\w+) ([0-9a-f]+)\t([^\0]*)\0/.exec(entry);
            if (!match || match[2] !== "blob" || match[4] !== filePath) return null;
            return git(["cat-file", "blob", match[3]], { cwd: clone });
        });
    }

    async buildCommit(base: string, patches: Buffer[], message: string): Promise<BuildResult> {
        assertCommit(base);
        return this.enqueue(() =>
            this.withWorktree(base, async (dir, tmp): Promise<BuildResult> => {
                for (const [index, patch] of patches.entries()) {
                    if (patch.length === 0) continue; // `git apply` exits with 128 for a file of zero bytes
                    const file = path.join(tmp, `p${index}.patch`);
                    await writeFile(file, patch);
                    const applied = await runGit(["apply", "--index", "--whitespace=nowarn", file], { cwd: dir });
                    if (applied.code !== 0) return { ok: false, failedIndex: index };
                }
                await git(["commit", "--quiet", "--allow-empty", "-m", message], { cwd: dir });
                return { ok: true, commit: text(await git(["rev-parse", "HEAD"], { cwd: dir })) };
            }),
        );
    }

    /** One commit for each item, each on the one before. The first patch that does not apply gives its item and its index. */
    async buildChain(base: string, items: { patches: Buffer[]; message: string }[]): Promise<ChainResult> {
        assertCommit(base);
        return this.enqueue(() =>
            this.withWorktree(base, async (dir, tmp): Promise<ChainResult> => {
                const commits: string[] = [];
                for (const [itemIndex, item] of items.entries()) {
                    for (const [patchIndex, patch] of item.patches.entries()) {
                        if (patch.length === 0) continue; // `git apply` exits with 128 for a file of zero bytes
                        const file = path.join(tmp, `p${itemIndex}-${patchIndex}.patch`);
                        await writeFile(file, patch);
                        const applied = await runGit(["apply", "--index", "--whitespace=nowarn", file], { cwd: dir });
                        if (applied.code !== 0) return { ok: false, failedItem: itemIndex, failedPatch: patchIndex };
                    }
                    await git(["commit", "--quiet", "--allow-empty", "-m", item.message], { cwd: dir });
                    commits.push(text(await git(["rev-parse", "HEAD"], { cwd: dir })));
                }
                return { ok: true, commits };
            }),
        );
    }

    /** The patch that undoes a commit: the diff from the commit to its parent. A landed commit always has a parent. */
    async makeRevertPatch(commit: string): Promise<Buffer> {
        assertCommit(commit);
        return this.enqueue(async () => {
            const clone = await this.clone();
            return git(["diff", ...PATCH_ARGS, "--end-of-options", commit, `${commit}^`], { cwd: clone });
        });
    }

    async makeAddPatch(base: string, files: { path: string; content: Buffer }[]): Promise<Buffer> {
        assertCommit(base);
        return this.enqueue(() =>
            this.withWorktree(base, async (dir) => {
                const paths: string[] = [];
                for (const file of files) {
                    const normal = path.posix.normalize(file.path);
                    if (path.posix.isAbsolute(normal) || normal === ".." || normal.startsWith("../") || normal === ".") {
                        throw new DomainError("path", file.path);
                    }
                    // Read the base tree with Git, not with the file system: a symbolic link must not be followed.
                    const parts = normal.split("/");
                    for (let n = 1; n <= parts.length; n++) {
                        const prefix = parts.slice(0, n).join("/");
                        const entry = text(await git(["ls-tree", "HEAD", "--", prefix], { cwd: dir }));
                        if (entry === "") break;
                        if (n === parts.length) throw new DomainError("exists", file.path);
                        if (!entry.startsWith("040000 tree ")) throw new DomainError("path", `${file.path}: ${prefix} is not a directory`);
                    }
                    paths.push(normal);
                }
                // No file is written to the file system: a symbolic link in the base tree must not lead a write
                // out of the worktree. The blobs go to the object store, and then to the index.
                for (const [index, file] of files.entries()) {
                    const sha = text(await git(["hash-object", "-w", "--stdin"], { cwd: dir, input: file.content }));
                    const added = await runGit(["update-index", "--add", "--cacheinfo", `100644,${sha},${paths[index]}`], {
                        cwd: dir,
                    });
                    if (added.code !== 0) throw new DomainError("path", `${file.path}: ${text(added.stderr)}`);
                }
                return git(["diff", "--cached", ...PATCH_ARGS, "HEAD"], { cwd: dir });
            }),
        );
    }

    async diffPaths(base: string, commit: string): Promise<ChangedPath[]> {
        assertCommit(base);
        assertCommit(commit);
        return this.enqueue(async () => {
            const clone = await this.clone();
            const raw = (await git(["diff", "--raw", "-z", "--no-renames", "--end-of-options", base, commit], { cwd: clone }))
                .toString("utf8")
                .split("\0");
            const numstat = (await git(["diff", "--numstat", "-z", "--no-renames", "--end-of-options", base, commit], { cwd: clone }))
                .toString("utf8")
                .split("\0");
            const binary = new Set<string>();
            for (const record of numstat) {
                if (record.startsWith("-\t-\t")) binary.add(record.slice(4));
            }
            const entries: { path: string; status: string; mode: string; sha: string }[] = [];
            for (let i = 0; i + 1 < raw.length; i += 2) {
                // ":<old mode> <new mode> <old sha> <new sha> <status>"
                const fields = raw[i].slice(1).split(" ");
                entries.push({ path: raw[i + 1], status: fields[4], mode: fields[1], sha: fields[3] });
            }
            // A deleted file and a submodule link have no blob to measure.
            const measured = entries.filter((e) => e.status !== "D" && e.mode !== "160000");
            const sizes = new Map<string, number>();
            if (measured.length > 0) {
                const out = await git(["cat-file", "--batch-check=%(objectsize)"], {
                    cwd: clone,
                    input: measured.map((e) => `${e.sha}\n`).join(""),
                });
                const lines = out.toString("utf8").split("\n");
                measured.forEach((e, i) => sizes.set(e.sha, Number(lines[i])));
            }
            return entries.map((e) => ({
                path: e.path,
                // A change of type (for example a file that becomes a link) is a modification.
                status: (e.status === "A" || e.status === "D" ? e.status : "M") as ChangedPath["status"],
                mode: e.mode,
                size: e.status === "D" || e.mode === "160000" ? 0 : (sizes.get(e.sha) ?? 0),
                binary: binary.has(e.path),
            }));
        });
    }

    async materialize(commit: string, dir: string): Promise<void> {
        assertCommit(commit);
        return this.enqueue(async () => {
            const clone = await this.clone();
            await mkdir(dir, { recursive: true });
            // Two child processes joined by a pipe, with no shell.
            const archive = spawn("git", [...GIT_OPTIONS, "archive", "--format=tar", "--end-of-options", commit], {
                cwd: clone,
                env: gitEnv(),
                stdio: ["ignore", "pipe", "pipe"],
            });
            const tar = spawn("tar", ["-x", "-C", dir], { stdio: ["pipe", "ignore", "pipe"] });
            const errors: Buffer[] = [];
            archive.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
            tar.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
            archive.stdout.pipe(tar.stdin);
            const exit = (child: ChildProcess) =>
                new Promise<number | null>((resolve, reject) => {
                    child.once("error", reject);
                    child.once("close", resolve);
                });
            const [archiveCode, tarCode] = await Promise.all([exit(archive), exit(tar)]);
            if (archiveCode !== 0 || tarCode !== 0) {
                throw new Error(`materialize failed (git archive ${archiveCode}, tar ${tarCode}): ${text(Buffer.concat(errors))}`);
            }
        });
    }

    async pushStaging(commit: string): Promise<void> {
        assertCommit(commit);
        return this.enqueue(async () => {
            const clone = await this.clone();
            await git(["push", "--quiet", "--force", "--end-of-options", this.barePath, `${commit}:refs/heads/swarm-staging`], { cwd: clone });
        });
    }

    async fastForwardMain(commit: string): Promise<{ ok: true } | { ok: false; reason: "not_fast_forward" }> {
        assertCommit(commit);
        return this.enqueue(async () => {
            const clone = await this.clone();
            const result = await runGit(["push", "--porcelain", "--end-of-options", this.barePath, `${commit}:refs/heads/main`], { cwd: clone });
            if (result.code === 0) return { ok: true } as const;
            if (result.code === 1 && result.stdout.toString("utf8").includes("[rejected]")) {
                return { ok: false, reason: "not_fast_forward" } as const;
            }
            throw new Error(`git push failed (exit ${result.code}): ${text(result.stderr)} ${text(result.stdout)}`);
        });
    }

    async trailersSince(commit: string): Promise<{ commit: string; trailers: Record<string, string> }[]> {
        assertCommit(commit);
        return this.enqueue(async () => {
            const clone = await this.fetch();
            const log = await git(
                ["log", "--reverse", "--format=%H%x00%(trailers:only,unfold)%x1e", "--end-of-options", `${commit}..origin/main`],
                { cwd: clone },
            );
            const out: { commit: string; trailers: Record<string, string> }[] = [];
            for (const record of log.toString("utf8").split("\x1e")) {
                const trimmed = record.trim();
                if (trimmed === "") continue;
                const [sha, rest = ""] = trimmed.split("\0");
                const trailers: Record<string, string> = {};
                for (const line of rest.split("\n")) {
                    const colon = line.indexOf(":");
                    if (colon > 0) trailers[line.slice(0, colon)] = line.slice(colon + 1).trim();
                }
                out.push({ commit: sha, trailers });
            }
            return out;
        });
    }
}
