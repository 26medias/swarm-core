import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { DomainError } from "../errors";
import { GIT_CLONE_MS, GIT_FETCH_MS, GIT_STAGING_PUSH_MS, MAIN_PUSH_MS } from "../limits";
import type { BuildOptions, BuildResult, ChainResult, ChangedPath, PatchInput, RepositoryBackend } from "./repository";

// The user's Git configuration must not change a result.
const GIT_OPTIONS = [
    "-c", "commit.gpgsign=false",
    "-c", "core.autocrlf=false",
    "-c", "core.hooksPath=/dev/null",
    // The hub runs `git commit` in its clone. No detached `git gc --auto` or maintenance may start there: it would
    // hold locks that `removeStaleLocks` could remove, and it would use the memory of the hub in the background.
    "-c", "gc.auto=0",
    "-c", "maintenance.auto=false",
    "--literal-pathspecs",
];
const PATCH_ARGS = ["--binary", "--src-prefix=a/", "--dst-prefix=b/"];

export interface GitResult {
    code: number;
    stdout: Buffer;
    stderr: Buffer;
    /** Set only for a command with `limits` that a signal ended (for example SIGXFSZ). `code` is then -1. */
    signal?: string;
}

/** Limits of the process of one Git command. They are set with `prlimit` (util-linux) before Git starts. */
export interface ProcessLimits {
    /** The most address space of the process, in bytes (`prlimit --as`). */
    asBytes: number;
    /** The largest file that the process can write, in bytes (`prlimit --fsize`). */
    fileBytes: number;
}

/** The apply of a patch needs `prlimit`. A hub that cannot find it must not start. It calls `prlimit --version`. */
export function requirePrlimit(): void {
    try {
        execFileSync("prlimit", ["--version"], { stdio: "ignore", timeout: 10000 });
    } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        throw new Error(`the apply of a patch needs prlimit (util-linux), and "prlimit --version" failed: ${why}`);
    }
}

function limited(args: string[], limits: ProcessLimits | undefined): [string, string[]] {
    if (limits === undefined) return ["git", args];
    return ["prlimit", [`--as=${limits.asBytes}`, `--fsize=${limits.fileBytes}`, "--", "git", ...args]];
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

/** Thrown when a git command with a time limit gives no result in time. It carries no URL, no path, and no output. */
export class GitTimeout extends Error {
    constructor(
        readonly operation: string,
        readonly limitMs: number,
    ) {
        super(`git ${operation}: no result in ${limitMs} ms`);
        this.name = "GitTimeout";
    }
}

export interface SshOptions {
    /** The private key file. */
    keyPath: string;
    /** The pinned host keys. */
    knownHostsPath: string;
    /** Default "ssh". A test gives the fake program. */
    program?: string;
}

export const SSH_PATH = /^\/[A-Za-z0-9/._-]+$/;

/** The variable GIT_SSH_COMMAND for these options. Git runs it with a shell, so each path must be safe. */
export function sshCommand(ssh: SshOptions): string {
    for (const [name, value] of [["key", ssh.keyPath], ["known hosts", ssh.knownHostsPath], ["program", ssh.program]] as const) {
        if (value !== undefined && !SSH_PATH.test(value)) {
            throw new Error(`ssh ${name} path must be an absolute path of the characters A-Z a-z 0-9 / . _ -`);
        }
    }
    return [
        ssh.program ?? "ssh",
        "-F /dev/null",
        `-i ${ssh.keyPath}`,
        "-o IdentitiesOnly=yes",
        "-o IdentityAgent=none",
        "-o BatchMode=yes",
        "-o StrictHostKeyChecking=yes",
        `-o UserKnownHostsFile=${ssh.knownHostsPath}`,
        "-o GlobalKnownHostsFile=/dev/null",
        "-o ConnectTimeout=10",
    ].join(" ");
}

/** The environment of a network command. A global or system Git setting must not change its URL. */
export function networkEnv(ssh?: SshOptions): Record<string, string> {
    return {
        ...(ssh ? { GIT_SSH_COMMAND: sshCommand(ssh) } : {}),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
    };
}

export interface RunGitOptions {
    cwd?: string;
    input?: Buffer | string;
    /** Added to the environment of the command. */
    env?: Record<string, string>;
    /**
     * A time limit in ms. The command then runs in its own process group. When the time passes, the group (git, ssh,
     * and their children) gets SIGKILL, and the promise rejects with `GitTimeout`.
     */
    timeoutMs?: number;
    /** Tests only: called with the process id (and so the process group id) of a timed command. */
    onSpawn?: (pid: number) => void;
    /** Limits of the address space and of the file size of the process. A signal then gives a result, not an error. */
    limits?: ProcessLimits;
}

/** Runs git with an argument list. A non-zero exit code is a result, not an error. */
export function runGit(args: string[], opts: RunGitOptions = {}): Promise<GitResult> {
    const env = { ...gitEnv(), ...opts.env };
    if (opts.timeoutMs === undefined) {
        const [program, programArgs] = limited([...GIT_OPTIONS, ...args], opts.limits);
        return new Promise((resolve, reject) => {
            const child = execFile(
                program,
                programArgs,
                { cwd: opts.cwd, env, encoding: "buffer", maxBuffer: 1 << 30 },
                (error, stdout, stderr) => {
                    if (error && typeof error.code !== "number") {
                        if (opts.limits !== undefined && typeof error.signal === "string") {
                            resolve({ code: -1, stdout, stderr, signal: error.signal });
                        } else {
                            reject(error);
                        }
                    } else resolve({ code: error ? (error.code as number) : 0, stdout, stderr });
                },
            );
            if (opts.input !== undefined) {
                child.stdin?.on("error", () => {});
                child.stdin?.end(opts.input);
            }
        });
    }
    const timeoutMs = opts.timeoutMs;
    return new Promise((resolve, reject) => {
        const [program, programArgs] = limited([...GIT_OPTIONS, ...args], opts.limits);
        const child = spawn(program, programArgs, {
            cwd: opts.cwd,
            env,
            detached: true,
            stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
        });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
        child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
        // The timer is the only place that kills. `close` clears it, so a late kill of a gone group cannot happen.
        const timer = setTimeout(() => {
            try {
                process.kill(-(child.pid as number), "SIGKILL");
            } catch {
                // The group is already gone (ESRCH). An exception in a timer would stop the hub process.
            }
            reject(new GitTimeout(args[0] ?? "git", timeoutMs));
        }, timeoutMs);
        child.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.once("close", (code, signal) => {
            clearTimeout(timer);
            if (code === null) reject(new Error(`git ${args[0] ?? ""} ended with the signal ${signal}`));
            else resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
        });
        if (opts.input !== undefined) {
            child.stdin?.on("error", () => {});
            child.stdin?.end(opts.input);
        }
        if (child.pid !== undefined) opts.onSpawn?.(child.pid);
    });
}

/** Runs git and throws when the exit code is not 0. */
export async function git(args: string[], opts: RunGitOptions = {}): Promise<Buffer> {
    const result = await runGit(args, opts);
    if (result.code !== 0) {
        throw new Error(`git ${args.join(" ")} failed (exit ${result.code}): ${result.stderr.toString().trim()}`);
    }
    return result.stdout;
}

const text = (buffer: Buffer): string => buffer.toString("utf8").trim();

export type ApplyOutcome = "ok" | "does_not_apply" | "too_large" | "fault";

/** The default of `BuildOptions.maxFileBytes`: the default ceiling of the hub for a file, 200 MB. */
export const DEFAULT_APPLY_FILE_BYTES = 209715200;
/** The address space of the apply that is not for the patch and the files: Git and its libraries. */
const APPLY_MEMORY_SLACK = 256 * 1024 * 1024;
/** A loose object of a file of `max` bytes can be a little larger than the file. */
const APPLY_FILE_SLACK = 1024 * 1024;

/**
 * The limits of one `git apply`. Git reads the whole patch, inflates the hunks of all binary files before it writes
 * any of them, and then writes them. A measure of a patch of 194 MiB with three random files of 50 MiB: peak
 * RSS 511 MB, and Git needs 591 MiB of address space at the least. So the address space is 2 x the patch + 4 x the
 * largest allowed file + 256 MiB (844 MiB for that patch). A patch whose files inflate to more than that is refused
 * as too large. The file size limit is the largest allowed file (+ 1 MiB for the object header and the
 * compression overhead).
 */
export function applyLimits(patchBytes: number, maxFileBytes: number): ProcessLimits {
    return {
        asBytes: 2 * patchBytes + 4 * maxFileBytes + APPLY_MEMORY_SLACK,
        fileBytes: maxFileBytes + APPLY_FILE_SLACK,
    };
}

const failureFlags = (outcome: ApplyOutcome): { tooLarge?: true; fault?: true } =>
    outcome === "too_large" ? { tooLarge: true } : outcome === "fault" ? { fault: true } : {};

/**
 * How a failed `git apply` under process limits ended. `too_large`: it stopped at a limit (the signal SIGXFSZ, or Git
 * says "malloc failed", "mmap failed", or "File too large"). `fault`: the hub could not do the work (a full disk, no
 * memory, no permission, an I/O error): this is not the fault of the author, and the caller must not blame the patch.
 * Else `does_not_apply`: the patch is wrong for the base (a conflict, a bad format).
 */
export function classifyApplyFailure(result: GitResult): ApplyOutcome {
    const stderr = result.stderr.toString("utf8");
    if (result.signal === "SIGXFSZ" || /malloc failed|mmap failed|file too large/i.test(stderr)) return "too_large";
    if (result.signal !== undefined) return "fault";
    if (/unable to (write|create|index)|failed to (insert|write)|insufficient permission|no space left|read-only file system|cannot allocate memory|out of memory|input\/output error|too many open files|resource temporarily unavailable|disk quota/i.test(stderr)) {
        return "fault";
    }
    return "does_not_apply";
}

const COMMIT_ID = /^[0-9a-f]{40}$/;

/** Refuses a value that is not a full commit id. A value such as `--output=x` or `+<id>` must never reach Git. */
function assertCommit(value: string): void {
    if (typeof value !== "string" || !COMMIT_ID.test(value)) {
        throw new DomainError("path", `not a commit id: ${JSON.stringify(String(value).slice(0, 60))}`);
    }
}

export interface RemoteOptions {
    /** The URL that contributors clone. Default: the remote itself. */
    publicUrl?: string;
    /** For an SSH remote. */
    ssh?: SshOptions;
    /** Default "main". The opt-in GitHub tests use a branch of their own. */
    mainBranch?: string;
    /** Default "swarm-staging". */
    stagingBranch?: string;
    /** A fetch younger than this many ms is used again. Default 0: each read fetches (a local repository). */
    fetchIntervalMs?: number;
    limits?: Partial<{ cloneMs: number; fetchMs: number; stagingPushMs: number; mainPushMs: number }>;
    /** Tests only: awaited at the start of each queue task, with the name of the method. */
    beforeTask?: (name: string) => Promise<void>;
    /** Tests only: called with the arguments of each network git process (clone, fetch, push) that the backend spawns. */
    onSpawn?: (args: string[]) => void;
}

const BRANCH_NAME = /^[A-Za-z0-9._/-]{1,100}$/;
export const PUBLIC_URL = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._/-]+$/;

export class LocalGitRepository implements RepositoryBackend {
    private tail: Promise<unknown> = Promise.resolve();
    private clonePath: string | undefined;
    private readonly publicUrl: string | undefined;
    private readonly mainBranch: string;
    private readonly stagingBranch: string;
    private readonly fetchIntervalMs: number;
    private readonly limits: { cloneMs: number; fetchMs: number; stagingPushMs: number; mainPushMs: number };
    private readonly env: Record<string, string>;
    /** When the last fetch ended (ms), and the commit of `origin/<mainBranch>` after it. */
    private fetchedAt = 0;
    private head: string | undefined;

    constructor(
        private readonly remote: string,
        private readonly scratchDir: string,
        private readonly options: RemoteOptions = {},
    ) {
        requirePrlimit();
        this.mainBranch = options.mainBranch ?? "main";
        this.stagingBranch = options.stagingBranch ?? "swarm-staging";
        for (const name of [this.mainBranch, this.stagingBranch]) {
            if (!BRANCH_NAME.test(name) || name.startsWith("-")) throw new Error("not a valid branch name");
        }
        if (options.publicUrl !== undefined && !PUBLIC_URL.test(options.publicUrl)) {
            throw new Error("the public URL must be an https URL of the characters A-Z a-z 0-9 . - / _");
        }
        this.publicUrl = options.publicUrl;
        this.fetchIntervalMs = options.fetchIntervalMs ?? 0;
        this.limits = {
            cloneMs: GIT_CLONE_MS,
            fetchMs: GIT_FETCH_MS,
            stagingPushMs: GIT_STAGING_PUSH_MS,
            mainPushMs: MAIN_PUSH_MS,
            ...options.limits,
        };
        this.env = networkEnv(options.ssh);
    }

    /** Sets `fetchedAt = 0`: the next read fetches. For tests and for an operator tool. */
    forgetFetch(): void {
        this.fetchedAt = 0;
    }

    /** Runs `work` after all earlier work of this instance. A failure does not block the queue. */
    private enqueue<T>(name: string, work: () => Promise<T>): Promise<T> {
        const result = this.tail.then(async () => {
            await this.options.beforeTask?.(name);
            return work();
        });
        this.tail = result.catch(() => undefined);
        return result;
    }

    /** Runs a network git command with the environment and the time limit of the backend. A non-zero exit code is a result. */
    private networkRun(args: string[], timeoutMs: number, cwd?: string): Promise<GitResult> {
        this.options.onSpawn?.(args);
        return runGit(args, { cwd, env: this.env, timeoutMs });
    }

    /** As `networkRun`, and it throws when the exit code is not 0. */
    private async networkGit(args: string[], timeoutMs: number, cwd?: string): Promise<Buffer> {
        const result = await this.networkRun(args, timeoutMs, cwd);
        if (result.code !== 0) {
            throw new Error(`git ${args.join(" ")} failed (exit ${result.code}): ${result.stderr.toString().trim()}`);
        }
        return result.stdout;
    }

    /**
     * The clone of the remote. Call it only from inside the queue. The clone is never removed while the hub runs: a
     * commit that the hub built and did not push lives only here. A killed clone leaves a partial directory, so each
     * clone first removes the target directory. (No clone exists at that time, so no built commit is lost.)
     */
    private async clone(): Promise<string> {
        if (this.clonePath) return this.clonePath;
        const target = path.join(this.scratchDir, "clone");
        await mkdir(this.scratchDir, { recursive: true });
        await rm(target, { recursive: true, force: true });
        await this.networkGit(["clone", "--quiet", this.remote, target], this.limits.cloneMs);
        // A `.gitattributes` file in a patch must not hide a file from `git archive` (`export-ignore`).
        // The file `info/attributes` of the clone has priority over the attributes of the tree.
        await mkdir(path.join(target, ".git/info"), { recursive: true });
        await writeFile(path.join(target, ".git/info/attributes"), "* -export-ignore -export-subst\n");
        this.clonePath = target;
        return target;
    }

    /**
     * Removes each stale lock file of the clone. A fetch that is killed can leave one, and each later fetch then fails
     * with `cannot lock ref`. This is safe: the queue runs one task at a time, and only this instance runs Git in this
     * clone. No other Git process can hold a lock there: `GIT_OPTIONS` turns off `gc --auto` and the maintenance
     * (they start a detached process). It looks only where Git makes locks: `.git/*.lock`, `.git/refs`, and
     * `.git/worktrees/*`. It does not walk `.git/objects`.
     */
    private async removeStaleLocks(clone: string): Promise<void> {
        const gitDir = path.join(clone, ".git");
        const lockIn = async (dir: string, recursive: boolean): Promise<void> => {
            let entries;
            try {
                entries = await readdir(dir, { recursive, withFileTypes: true });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
                throw error;
            }
            for (const entry of entries) {
                if (entry.isFile() && entry.name.endsWith(".lock")) await rm(path.join(entry.parentPath, entry.name), { force: true });
            }
        };
        await lockIn(gitDir, false);
        await lockIn(path.join(gitDir, "refs"), true);
        let worktrees: string[] = [];
        try {
            worktrees = await readdir(path.join(gitDir, "worktrees"));
        } catch {
            // no worktree exists now
        }
        for (const name of worktrees) await lockIn(path.join(gitDir, "worktrees", name), false);
    }

    private cacheIsFresh(): boolean {
        return this.fetchIntervalMs > 0 && this.head !== undefined && Date.now() - this.fetchedAt < this.fetchIntervalMs;
    }

    /** Fetches, unless the last fetch is younger than `fetchIntervalMs`. Call it only from inside the queue. */
    private async fetch(): Promise<string> {
        const clone = await this.clone();
        if (this.cacheIsFresh()) return clone;
        this.fetchedAt = 0;
        await this.removeStaleLocks(clone);
        await this.networkGit(["fetch", "--quiet", "origin"], this.limits.fetchMs, clone);
        this.head = text(await git(["rev-parse", `origin/${this.mainBranch}`], { cwd: clone }));
        this.fetchedAt = Date.now();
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
        return this.publicUrl ?? this.remote;
    }

    headOfMain(): Promise<string> {
        // A fresh cache needs no network call and no wait in the queue.
        if (this.cacheIsFresh()) return Promise.resolve(this.head as string);
        return this.enqueue("headOfMain", async () => {
            await this.fetch();
            return this.head as string;
        });
    }

    async readFile(commit: string, filePath: string): Promise<Buffer | null> {
        assertCommit(commit);
        return this.enqueue("readFile", async () => {
            const clone = await this.clone();
            const entry = (await git(["ls-tree", "-z", "--end-of-options", commit, "--", filePath], { cwd: clone })).toString("utf8");
            const match = /^(\d+) (\w+) ([0-9a-f]+)\t([^\0]*)\0/.exec(entry);
            if (!match || match[2] !== "blob" || match[4] !== filePath) return null;
            return git(["cat-file", "blob", match[3]], { cwd: clone });
        });
    }

    /**
     * Applies one patch in `dir` with limits for the address space and the file size of the Git process. A patch of
     * a few bytes can ask Git for gigabytes (a `GIT binary patch` hunk declares its own result size), so the limit
     * is a limit of the process (`applyLimits`).
     */
    private async applyPatch(dir: string, tmp: string, name: string, patch: PatchInput, maxFileBytes: number): Promise<ApplyOutcome> {
        let file: string;
        if (Buffer.isBuffer(patch)) {
            if (patch.length === 0) return "ok"; // `git apply` exits with 128 for a file of zero bytes
            file = path.join(tmp, name);
            await writeFile(file, patch);
        } else {
            file = patch.path;
        }
        const patchBytes = (await stat(file)).size;
        if (patchBytes === 0) return "ok";
        const limits = applyLimits(patchBytes, maxFileBytes);
        const applied = await runGit(["apply", "--index", "--whitespace=nowarn", file], { cwd: dir, limits });
        if (applied.code === 0) return "ok";
        return classifyApplyFailure(applied);
    }

    async buildCommit(base: string, patches: PatchInput[], message: string, options: BuildOptions = {}): Promise<BuildResult> {
        assertCommit(base);
        const maxFileBytes = options.maxFileBytes ?? DEFAULT_APPLY_FILE_BYTES;
        return this.enqueue("buildCommit", () =>
            this.withWorktree(base, async (dir, tmp): Promise<BuildResult> => {
                for (const [index, patch] of patches.entries()) {
                    const outcome = await this.applyPatch(dir, tmp, `p${index}.patch`, patch, maxFileBytes);
                    if (outcome !== "ok") return { ok: false, failedIndex: index, ...failureFlags(outcome) };
                }
                await git(["commit", "--quiet", "--allow-empty", "-m", message], { cwd: dir });
                return { ok: true, commit: text(await git(["rev-parse", "HEAD"], { cwd: dir })) };
            }),
        );
    }

    /** One commit for each item, each on the one before. The first patch that does not apply gives its item and its index. */
    async buildChain(base: string, items: { patches: PatchInput[]; message: string }[], options: BuildOptions = {}): Promise<ChainResult> {
        assertCommit(base);
        const maxFileBytes = options.maxFileBytes ?? DEFAULT_APPLY_FILE_BYTES;
        return this.enqueue("buildChain", () =>
            this.withWorktree(base, async (dir, tmp): Promise<ChainResult> => {
                const commits: string[] = [];
                for (const [itemIndex, item] of items.entries()) {
                    for (const [patchIndex, patch] of item.patches.entries()) {
                        const outcome = await this.applyPatch(dir, tmp, `p${itemIndex}-${patchIndex}.patch`, patch, maxFileBytes);
                        if (outcome !== "ok") {
                            return { ok: false, failedItem: itemIndex, failedPatch: patchIndex, ...failureFlags(outcome) };
                        }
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
        return this.enqueue("makeRevertPatch", async () => {
            const clone = await this.clone();
            return git(["diff", ...PATCH_ARGS, "--end-of-options", commit, `${commit}^`], { cwd: clone });
        });
    }

    async makeAddPatch(base: string, files: { path: string; content: Buffer }[]): Promise<Buffer> {
        assertCommit(base);
        return this.enqueue("makeAddPatch", () =>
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
        return this.enqueue("diffPaths", async () => {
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
        return this.enqueue("materialize", async () => {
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
        return this.enqueue("pushStaging", async () => {
            const clone = await this.clone();
            await this.networkGit(
                ["push", "--quiet", "--force", "--end-of-options", this.remote, `${commit}:refs/heads/${this.stagingBranch}`],
                this.limits.stagingPushMs,
                clone,
            );
        });
    }

    /**
     * The call settles at `mainPushMs` at the latest, also when other tasks are in the queue: the caller can hold the
     * project lock. A timer rejects it with `GitTimeout`. A task that starts after that time spawns nothing.
     */
    async fastForwardMain(commit: string): Promise<{ ok: true } | { ok: false; reason: "not_fast_forward" }> {
        assertCommit(commit);
        const { mainPushMs } = this.limits;
        const deadline = Date.now() + mainPushMs;
        let abandoned = false;
        const timeout = () => new GitTimeout("push main", mainPushMs);
        const task = this.enqueue("fastForwardMain", async () => {
            const clone = await this.clone();
            // The check is the last statement before the spawn. A push with no time left must not start at all.
            if (abandoned || Date.now() >= deadline) {
                this.fetchedAt = 0;
                throw timeout();
            }
            let result: GitResult;
            try {
                result = await this.networkRun(
                    ["push", "--porcelain", "--end-of-options", this.remote, `${commit}:refs/heads/${this.mainBranch}`],
                    deadline - Date.now(),
                    clone,
                );
            } catch (error) {
                this.fetchedAt = 0;
                throw error instanceof GitTimeout ? timeout() : error;
            }
            if (result.code === 0) {
                // With an old cache, `isOnMain(known head)` would read the old `origin/<main>`, and the lander would stop
                // on its own push. So the remote-tracking reference follows the push.
                try {
                    const moved = await runGit(["update-ref", `refs/remotes/origin/${this.mainBranch}`, commit], { cwd: clone });
                    if (moved.code === 0) {
                        this.head = commit;
                        this.fetchedAt = Date.now();
                    } else {
                        this.fetchedAt = 0;
                    }
                } catch {
                    this.fetchedAt = 0;
                }
                return { ok: true } as const;
            }
            this.fetchedAt = 0;
            if (result.code === 1 && result.stdout.toString("utf8").includes("[rejected]")) {
                return { ok: false, reason: "not_fast_forward" } as const;
            }
            throw new Error(`git push failed (exit ${result.code}): ${text(result.stderr)} ${text(result.stdout)}`);
        });
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                abandoned = true;
                this.fetchedAt = 0;
                reject(timeout());
            }, mainPushMs);
            task.then(
                (result) => {
                    clearTimeout(timer);
                    resolve(result);
                },
                (error) => {
                    clearTimeout(timer);
                    reject(error);
                },
            );
        });
    }

    /** True when `commit` is the head of main or an ancestor of it. False for a commit that the clone does not have. */
    async isOnMain(commit: string): Promise<boolean> {
        assertCommit(commit);
        return this.enqueue("isOnMain", async () => {
            const clone = await this.fetch();
            const known = await runGit(["cat-file", "-e", `${commit}^{commit}`], { cwd: clone });
            if (known.code !== 0) return false;
            const result = await runGit(["merge-base", "--is-ancestor", "--end-of-options", commit, `origin/${this.mainBranch}`], { cwd: clone });
            if (result.code === 0) return true;
            if (result.code === 1) return false;
            throw new Error(`git merge-base failed (exit ${result.code}): ${text(result.stderr)}`);
        });
    }

    async trailersSince(commit: string): Promise<{ commit: string; trailers: Record<string, string> }[]> {
        assertCommit(commit);
        return this.enqueue("trailersSince", async () => {
            const clone = await this.fetch();
            const log = await git(
                ["log", "--reverse", "--format=%H%x00%(trailers:only,unfold)%x1e", "--end-of-options", `${commit}..origin/${this.mainBranch}`],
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
