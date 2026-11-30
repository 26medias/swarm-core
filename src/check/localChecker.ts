import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { RepositoryBackend } from "../git/repository";
import { classifyPath, MAX_FILE_BYTES, staticGuard } from "../guard";
import { parseManifest, type CheckDefinition, type Manifest } from "../manifest";
import type { CheckerBackend, CommitCheckRequest, SubmissionCheckRequest } from "./checker";
import { cleanLog, parseVerdictFile, type Failure, type VerdictRecord } from "./verdict";

const RUNNER = "local-process";
/** The check keeps this many characters of output in memory. `cleanLog` then keeps the last 4000. */
const MAX_OUTPUT_CHARS = 100000;
/** A verdict file larger than this is not valid. 5000 tests with the longest fields are about 2 MB. */
const MAX_VERDICT_BYTES = 4 * 1024 * 1024;
/** Time to wait for the output pipes to close after the process ends. */
const PIPE_GRACE_MS = 1000;
/** `docker run` exits with one of these codes when the container or the command cannot start. */
const DOCKER_START_FAILED = new Set([125, 126, 127]);
/** The time limit of one `docker kill` or `docker rm` call. */
const DOCKER_CALL_MS = 30000;

const execFileP = promisify(execFile);

export type SandboxMode = "docker" | "none";

/**
 * The disk limits of a check in `docker` mode. The hub measures the two host directories of the bind mounts
 * while the container runs. The limit is soft: between two measures a check can write more.
 */
export interface DiskLimits {
    /** The most that `/work` can grow above its size before the run, in bytes. */
    workGrowthBytes: number;
    /** The most that `/verdict` can hold, in bytes. */
    verdictBytes: number;
    /** The time from the end of one measure to the start of the next, in milliseconds. */
    intervalMs: number;
}

export const DEFAULT_DISK_LIMITS: DiskLimits = {
    workGrowthBytes: 512 * 1024 * 1024,
    verdictBytes: 4 * 1024 * 1024,
    intervalMs: 250,
};

/**
 * The error of a check that the hub stopped (see `LocalProcessChecker.stop`). It is not a verdict: the intake
 * puts the submission back in `queued`, and the lander leaves its submission for the next hub.
 */
export class CheckerStopped extends Error {
    constructor() {
        super("the hub stops: the check did not finish");
        this.name = "CheckerStopped";
    }
}

/** The labels of each check container. `removeHubChecks` finds the containers of one hub with them. */
const CHECK_LABEL = "swarm-core.check=1";
const hubLabel = (hubId: string) => `swarm-core.hub=${hubId}`;

/**
 * Removes each container (running or not) with the label `swarm-core.check=1` and the label of the hub id.
 * A container of another hub stays. Returns how many it removed. An error of Docker gives 0.
 */
export async function removeHubChecks(hubId: string): Promise<number> {
    let ids: string[];
    try {
        const { stdout } = await execFileP("docker", ["ps", "-aq", "--filter", `label=${CHECK_LABEL}`, "--filter", `label=${hubLabel(hubId)}`], {
            timeout: DOCKER_CALL_MS,
        });
        ids = stdout.split("\n").filter((id) => id !== "");
    } catch {
        return 0; // no Docker on this machine, or Docker does not answer
    }
    if (ids.length > 0) await dockerQuiet(["rm", "-f", ...ids]);
    return ids.length;
}

/** What `runInDocker` needs from its checker. */
interface DockerRunner {
    hubId: string;
    disk: DiskLimits;
    /** The names of the containers that run now. */
    running: Set<string>;
    stopping(): boolean;
    /** A test hook: gets the full argument list of `docker run` just before the spawn. */
    onDockerRun?: (args: string[]) => void;
}

interface RunResult {
    started: boolean;
    startError?: string;
    timedOut: boolean;
    /** The disk watchdog killed the container. */
    diskLimit?: boolean;
    exitCode: number | null;
    output: string;
}

/**
 * Run `command` with no shell, in its own process group. The environment has only the variables of `env`.
 * The process group is killed at the time limit, and also when the process ends, so no child stays alive.
 */
function runCommand(
    command: string[],
    cwd: string,
    env: Record<string, string>,
    timeoutS: number,
    onTimeout?: () => Promise<void>,
): Promise<RunResult> {
    return new Promise((resolve) => {
        let output = "";
        let timedOut = false;
        let exitCode: number | null = null;
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        let grace: NodeJS.Timeout | undefined;
        const [program, ...args] = command;
        const child = spawn(program, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
        const killGroup = () => {
            if (child.pid === undefined) return;
            try {
                process.kill(-child.pid, "SIGKILL");
            } catch {
                // The group has no process left.
            }
        };
        const finish = (result: RunResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearTimeout(grace);
            resolve(result);
        };
        const collect = (chunk: Buffer) => {
            output += chunk.toString("utf8");
            if (output.length > MAX_OUTPUT_CHARS) output = output.slice(output.length - MAX_OUTPUT_CHARS);
        };
        child.stdout.on("data", collect);
        child.stderr.on("data", collect);
        child.once("error", (error) => {
            killGroup();
            finish({ started: false, startError: error.message, timedOut: false, exitCode: null, output });
        });
        timer = setTimeout(() => {
            timedOut = true;
            if (onTimeout) void onTimeout().finally(killGroup);
            else killGroup();
        }, timeoutS * 1000);
        child.once("exit", (code) => {
            exitCode = code;
            killGroup();
            grace = setTimeout(() => finish({ started: true, timedOut, exitCode, output }), PIPE_GRACE_MS);
        });
        child.once("close", () => finish({ started: true, timedOut, exitCode, output }));
    });
}

/** Runs `docker` with an argument list. It ignores each error (for example "no such container"). */
async function dockerQuiet(args: string[]): Promise<void> {
    try {
        await execFileP("docker", args, { timeout: DOCKER_CALL_MS });
    } catch {
        // The container has already gone, or Docker does not answer. `docker run --rm` removes it.
    }
}

/** The environment of the `docker` client program. The container does not get it: only the `-e` values go in. */
function dockerClientEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const name of ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "XDG_RUNTIME_DIR"]) {
        const value = process.env[name];
        if (value !== undefined) env[name] = value;
    }
    return env;
}

/**
 * The disk use of the entries under `dir` (not `dir` itself), in bytes: the allocated blocks of each entry.
 * It does not follow a symbolic link, and it counts a file with more than one hard link one time. The project
 * code can remove the rights on a directory, so the hub gives the owner all rights again before it reads the
 * directory. A directory that the hub still cannot read gives Infinity: it is not possible to measure it.
 */
export async function diskUse(dir: string): Promise<number> {
    const seen = new Set<string>();
    let total = 0;
    const walk = async (at: string): Promise<void> => {
        let names: string[];
        try {
            names = await readdir(at);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ENOENT") return;
            if (code !== "EACCES" && code !== "EPERM") throw error;
            await chmod(at, 0o700);
            names = await readdir(at);
        }
        for (const name of names) {
            const entry = path.join(at, name);
            let info;
            try {
                info = await lstat(entry);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // the check removed it
                throw error;
            }
            const key = `${info.dev}:${info.ino}`;
            if (seen.has(key)) continue;
            seen.add(key);
            total += info.blocks * 512;
            if (info.isDirectory()) {
                if ((info.mode & 0o700) !== 0o700) await chmod(entry, 0o700).catch(() => {});
                await walk(entry);
            }
        }
    };
    try {
        await walk(dir);
    } catch {
        return Number.POSITIVE_INFINITY;
    }
    return total;
}

/**
 * While the container runs, measures the disk use of the two host directories of the bind mounts. When `/work`
 * grows more than its limit above the size before the run, or `/verdict` holds more than its limit, it calls
 * `kill` one time and its result becomes true. `stop` ends the watch and gives the result.
 */
function watchDisk(
    work: string,
    out: string,
    workBefore: number,
    limits: DiskLimits,
    kill: () => Promise<void>,
): { stop(): Promise<boolean> } {
    let watching = true;
    let hit = false;
    let wake: (() => void) | undefined;
    const loop = (async () => {
        while (watching) {
            await new Promise<void>((resolve) => {
                wake = resolve;
                setTimeout(resolve, limits.intervalMs);
            });
            if (!watching) return;
            const [workNow, outNow] = await Promise.all([diskUse(work), diskUse(out)]);
            if (workNow - workBefore > limits.workGrowthBytes || outNow > limits.verdictBytes) {
                hit = true;
                await kill();
                return;
            }
        }
    })();
    return {
        async stop() {
            watching = false;
            wake?.();
            await loop;
            return hit;
        },
    };
}

/**
 * Runs the check command in a new container: no network, no capability, a read-only root, a user with the
 * uid and gid of the hub, and write access only to the work directory, the verdict directory, and `/tmp`.
 * At the time limit the hub kills the container. The disk watchdog kills it at a disk limit. After the run the
 * hub removes it, also on an error path.
 */
async function runInDocker(
    check: CheckDefinition,
    work: string,
    out: string,
    nonce: string,
    runner: DockerRunner,
): Promise<RunResult> {
    if (runner.stopping()) throw new CheckerStopped();
    const name = `swarm-check-${randomBytes(8).toString("hex")}`;
    const limits = runner.disk;
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const args = [
        "run", "--rm", "--pull", "never", "--name", name,
        "--label", CHECK_LABEL, "--label", hubLabel(runner.hubId),
        "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--pids-limit", "256", "--memory", "1g", "--cpus", "2",
        "--read-only", "--tmpfs", "/tmp:rw,size=256m", "--user", `${uid}:${gid}`,
        "-v", `${work}:/work:rw`, "-v", `${out}:/verdict:rw`, "-w", "/work",
        "-e", `SWARM_NONCE=${nonce}`, "-e", "SWARM_VERDICT_FILE=/verdict/verdict.json", "-e", "HOME=/tmp",
        check.image, ...check.command,
    ];
    runner.onDockerRun?.(args);
    runner.running.add(name);
    try {
        const workBefore = await diskUse(work);
        const watch = watchDisk(work, out, workBefore, limits, () => dockerQuiet(["kill", name]));
        let diskLimit = false;
        let run: RunResult;
        try {
            run = await runCommand(["docker", ...args], work, dockerClientEnv(), check.timeoutS, () =>
                dockerQuiet(["kill", name]),
            );
        } finally {
            diskLimit = await watch.stop();
        }
        // The hub stopped the container: the result says nothing about the patch.
        if (runner.stopping()) throw new CheckerStopped();
        if (diskLimit) return { ...run, diskLimit: true };
        if (run.started && !run.timedOut && run.exitCode !== null && DOCKER_START_FAILED.has(run.exitCode)) {
            return { ...run, started: false, startError: `docker run exited with code ${run.exitCode}: ${run.output}` };
        }
        return run;
    } finally {
        await dockerQuiet(["rm", "-f", name]);
        runner.running.delete(name);
    }
}

/**
 * Runs the check command of a commit. In `docker` mode (the default) the command runs in a container (see
 * `runInDocker`). In `none` mode it runs as a child process of the hub, with no isolation: the code of the
 * project can read the files and the environment of the hub. `none` exists only for the fast tests of the hub.
 */
export class LocalProcessChecker implements CheckerBackend {
    /** Where the checks run. A test reads it to prove the wiring of the configuration. */
    readonly sandbox: SandboxMode;
    private readonly docker: DockerRunner;
    private stopped = false;

    /**
     * `hubId` goes into the label `swarm-core.hub` of each container. The hub gives a stable id (see `hubIdOf`).
     * With no `hubId`, the checker makes a random one, so it never matches the id of a real hub.
     */
    constructor(
        private readonly repo: RepositoryBackend,
        options: { sandbox?: SandboxMode; hubId?: string; disk?: Partial<DiskLimits>; onDockerRun?: (args: string[]) => void } = {},
    ) {
        this.sandbox = options.sandbox ?? "docker";
        this.docker = {
            hubId: options.hubId ?? `checker-${randomBytes(8).toString("hex")}`,
            disk: { ...DEFAULT_DISK_LIMITS, ...options.disk },
            running: new Set(),
            stopping: () => this.stopped,
            onDockerRun: options.onDockerRun,
        };
    }

    /**
     * For a stop of the hub: kills each container that runs now. Each check that runs now, and each later
     * check, gives `CheckerStopped`. A second call kills the containers again.
     */
    async stop(): Promise<void> {
        this.stopped = true;
        const names = [...this.docker.running];
        if (names.length > 0) await dockerQuiet(["rm", "-f", ...names]);
    }

    async checkSubmission(req: SubmissionCheckRequest): Promise<VerdictRecord> {
        const started = Date.now();
        const refused = (fields: Partial<VerdictRecord>): VerdictRecord => ({
            class: "REJECTED",
            failures: [],
            tests: [],
            logTail: "",
            runner: RUNNER,
            durationMs: Date.now() - started,
            ...fields,
        });
        const fault = (message: string): VerdictRecord => ({
            class: "FAULT",
            failures: [],
            tests: [],
            logTail: cleanLog(message),
            runner: RUNNER,
            durationMs: Date.now() - started,
        });
        // The guard runs on the changed paths. No code of the project runs before the guard accepts them.
        const built = await this.repo.buildCommit(req.baseCommit, [req.patch], "check");
        if (!built.ok) return refused({ reason: "guard", guardCode: "does_not_apply" });
        const changes = await this.repo.diffPaths(req.baseCommit, built.commit);
        // The guard reads the content of each added or modified text file. This is a read of Git objects only.
        const contents = new Map<string, Buffer>();
        for (const c of changes) {
            if ((c.status !== "A" && c.status !== "M") || c.mode !== "100644" || c.binary || c.size > MAX_FILE_BYTES) continue;
            const content = await this.repo.readFile(built.commit, c.path);
            if (content !== null) contents.set(c.path, content);
        }
        const guard = staticGuard(changes, req.unit, req.manifest, { contents });
        if (!guard.ok) return refused({ reason: guard.reason, guardCode: guard.code });
        let commit = built.commit;
        if (req.bundle !== null) {
            const withBundle = await this.repo.buildCommit(commit, [req.bundle], "bundle");
            if (!withBundle.ok) return fault("the bundle of the unit does not apply to the patched commit");
            commit = withBundle.commit;
        }
        const verdict = await this.checkCommit({ commit, check: req.check, expectedTests: req.expectedTests });
        return { ...verdict, pathClass: guard.pathClass };
    }

    async checkCommit(req: CommitCheckRequest): Promise<VerdictRecord> {
        const started = Date.now();
        const done = (fields: Partial<VerdictRecord> & Pick<VerdictRecord, "class">): VerdictRecord => ({
            failures: [],
            tests: [],
            logTail: "",
            runner: RUNNER,
            durationMs: Date.now() - started,
            ...fields,
        });
        const root = await mkdtemp(path.join(tmpdir(), "swarm-check-"));
        try {
            const work = path.join(root, "work");
            const home = path.join(root, "home");
            const out = path.join(root, "out");
            const verdictFile = path.join(out, "verdict.json");
            const nonce = randomBytes(16).toString("hex");
            await Promise.all([mkdir(home), mkdir(out)]);
            await this.repo.materialize(req.commit, work);
            // The evidence before the run: the judge files, and the tool chain.
            const manifest = await readTreeManifest(work);
            const watched = await watchedFiles(work, manifest);
            const imageId = this.sandbox === "docker" ? await resolveImage(req.check.image) : undefined;
            const program = this.sandbox === "docker" ? undefined : await fingerprintProgram(req.check.command[0], work);
            const run =
                imageId !== undefined
                    ? await runInDocker({ ...req.check, image: imageId }, work, out, nonce, this.docker)
                    : await runCommand(
                        req.check.command,
                        work,
                        {
                            PATH: process.env.PATH ?? "",
                            HOME: home,
                            SWARM_NONCE: nonce,
                            SWARM_VERDICT_FILE: verdictFile,
                        },
                        req.check.timeoutS,
                    );
            const logTail = cleanLog(run.output);
            if (!run.started) return done({ class: "FAULT", logTail: cleanLog(run.startError ?? "the command did not start") });
            if (run.timedOut) return done({ class: "REJECTED", reason: "resource", logTail });
            // The same class and reason as the time limit, with a failure code that names the disk.
            if (run.diskLimit) return done({ class: "REJECTED", reason: "resource", failures: [{ name: "disk_limit" }], logTail });
            const text = await readVerdict(verdictFile);
            if (text === null) {
                return done({ class: "REJECTED", reason: "test_failed", failures: [{ name: "verdict_missing" }], logTail });
            }
            const parsed = text === undefined ? ({ ok: false, why: "invalid" } as const) : parseVerdictFile(text, nonce);
            if (!parsed.ok) {
                return done({
                    class: "REJECTED",
                    reason: "test_failed",
                    failures: [{ name: `verdict_${parsed.why}` }],
                    logTail,
                });
            }
            if (parsed.failures.length > 0) {
                return done({ class: "REJECTED", reason: "test_failed", failures: parsed.failures, tests: parsed.tests, logTail });
            }
            // Positive evidence: at least one test passed. Only skipped tests is not a pass.
            if (!parsed.tests.some((x) => x.outcome === "passed")) {
                return done({
                    class: "REJECTED",
                    reason: "test_failed",
                    failures: [{ name: "verdict_no_passed" }],
                    tests: parsed.tests,
                    logTail,
                });
            }
            if (run.exitCode !== 0) {
                return done({
                    class: "REJECTED",
                    reason: "test_failed",
                    failures: [{ name: "exit_code" }],
                    tests: parsed.tests,
                    logTail,
                });
            }
            // Positive evidence, in this order: the judge files, the tool chain, the expected tests.
            const evidence = async (failures: Failure[]) => done({ class: "REJECTED", reason: "test_failed", failures, tests: parsed.tests, logTail });
            const changed = await firstJudgeChange(work, manifest, watched);
            if (changed !== undefined) return evidence([{ name: "judge_changed", actual: changed }]);
            const moved = await toolChainChange(req.check.image, imageId, program);
            if (moved) return evidence([{ name: "toolchain_changed", actual: moved }]);
            const unmet = unmetExpectedTests(req.expectedTests ?? [], parsed.tests);
            if (unmet.length > 0) return evidence(unmet);
            return done({ class: "ACCEPTED", tests: parsed.tests, logTail });
        } catch (error) {
            if (error instanceof CheckerStopped) throw error;
            return done({ class: "FAULT", logTail: cleanLog(error instanceof Error ? error.message : String(error)) });
        } finally {
            await removeTree(root);
        }
    }
}

/** Reads `swarm/project.toml` of a materialized tree. It throws when the file is missing or not valid. */
async function readTreeManifest(work: string): Promise<Manifest> {
    let text: string;
    try {
        text = await readFile(path.join(work, "swarm/project.toml"), "utf8");
    } catch (error) {
        throw new Error(`the commit has no readable swarm/project.toml: ${error instanceof Error ? error.message : String(error)}`);
    }
    return parseManifest(text);
}

/** A file that the project code must not change during a run: the path is a judge path or a forbidden path. */
const isWatched = (relative: string, manifest: Manifest): boolean => {
    const pathClass = classifyPath(relative, manifest);
    return pathClass === "judge" || pathClass === "forbidden";
};

/** The SHA-256 of a regular file, or null when the path is not a regular file or the hub cannot read it. */
async function hashFile(file: string): Promise<string | null> {
    let handle;
    try {
        // The open does not follow a link and does not block on a FIFO.
        handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
        return null;
    }
    try {
        if (!(await handle.stat()).isFile()) return null;
        const hash = createHash("sha256");
        const buffer = Buffer.alloc(65536);
        for (;;) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
            if (bytesRead === 0) break;
            hash.update(buffer.subarray(0, bytesRead));
        }
        return hash.digest("hex");
    } catch {
        return null;
    } finally {
        await handle.close();
    }
}

/**
 * The hash of each watched regular file of the tree, by path. The tree comes from `git archive`, so the hub can
 * read each directory. A watched file that the hub cannot read before the run is an error (a fault).
 */
async function watchedFiles(work: string, manifest: Manifest): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    const walk = async (dir: string): Promise<void> => {
        for (const entry of await readdir(path.join(work, dir), { withFileTypes: true })) {
            const relative = dir === "" ? entry.name : `${dir}/${entry.name}`;
            if (entry.isDirectory()) {
                await walk(relative);
            } else if (entry.isFile() && isWatched(relative, manifest)) {
                const hash = await hashFile(path.join(work, relative));
                if (hash === null) throw new Error(`the hub cannot read the judge file ${relative}`);
                found.set(relative, hash);
            }
        }
    };
    await walk("");
    return found;
}

/**
 * After the run: the first path, in path order, that differs from the list before the run. A file of the list
 * that has another hash, is not a regular file, is gone, or cannot be read counts as changed. The walk of the
 * judge and forbidden prefixes finds each new entry. A directory of those prefixes that the hub cannot read
 * counts as changed. The walk does not enter a directory outside those prefixes.
 */
async function firstJudgeChange(work: string, manifest: Manifest, before: Map<string, string>): Promise<string | undefined> {
    const changed = new Set<string>();
    for (const [relative, hash] of before) {
        if ((await hashFile(path.join(work, relative))) !== hash) changed.add(relative);
    }
    const scan = async (relative: string): Promise<void> => {
        const full = path.join(work, relative);
        let info;
        try {
            info = await lstat(full);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") changed.add(relative);
            return;
        }
        if (!info.isDirectory()) {
            if (!before.has(relative)) changed.add(relative);
            return;
        }
        let names: string[];
        try {
            names = await readdir(full);
        } catch {
            changed.add(relative);
            return;
        }
        for (const name of names) await scan(`${relative}/${name}`);
    };
    for (const prefix of [...manifest.judge, ...manifest.forbidden]) await scan(prefix.endsWith("/") ? prefix.slice(0, -1) : prefix);
    return [...changed].sort()[0];
}

/** The id of a local image (`sha256:...`). It throws when the image is not on this machine. It never pulls. */
async function resolveImage(image: string): Promise<string> {
    let stdout: string;
    try {
        ({ stdout } = await execFileP("docker", ["image", "inspect", "--format", "{{.Id}}", "--", image], {
            env: dockerClientEnv(),
            timeout: DOCKER_CALL_MS,
        }));
    } catch (error) {
        const stderr = (error as { stderr?: unknown }).stderr;
        throw new Error(typeof stderr === "string" && stderr.trim() !== "" ? stderr.trim() : `docker image inspect failed: ${String(error)}`);
    }
    const id = stdout.trim();
    if (!/^sha256:[0-9a-f]{64}$/.test(id)) throw new Error(`docker gave an image id that is not valid: ${JSON.stringify(id)}`);
    return id;
}

/** What `lstat` says about a file of the tool chain. The times are in nanoseconds, so a small change shows. */
interface FileStamp { ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }

async function statProgram(real: string): Promise<FileStamp | null> {
    try {
        const info = await lstat(real, { bigint: true });
        return { ino: info.ino, size: info.size, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs };
    } catch {
        return null;
    }
}

/** A rewrite that restores the old mtime still changes `ctimeNs`: the project code cannot set the change time. */
const sameFile = (a: FileStamp, b: FileStamp | null): boolean =>
    b !== null && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

/**
 * The program of the check command in `none` mode: a name with a "/" is resolved against the run directory; any
 * other name is the first executable file of that name in the PATH of the run. It returns the real path and
 * its stamp. It throws when no program is found.
 */
async function fingerprintProgram(program: string, work: string): Promise<{ real: string; before: FileStamp }> {
    const candidates = program.includes("/")
        ? [path.resolve(work, program)]
        : (process.env.PATH ?? "").split(path.delimiter).map((dir) => path.resolve(work, dir === "" ? "." : dir, program));
    for (const candidate of candidates) {
        try {
            const real = await realpath(candidate);
            const before = await statProgram(real);
            if (before === null || !(await lstat(real)).isFile()) continue;
            await access(real, constants.X_OK);
            return { real, before };
        } catch {
            // Not here: try the next directory of the PATH.
        }
    }
    throw new Error(`the command did not start: the program ${JSON.stringify(program)} is not found`);
}

/**
 * After the run: the name of the tool chain if it changed, else undefined. In `docker` mode this is the image
 * tag, when it now resolves to another id. In `none` mode this is the real path of the program, when the stamp
 * of its file changed or the file is gone.
 */
async function toolChainChange(
    image: string,
    imageId: string | undefined,
    program: { real: string; before: FileStamp } | undefined,
): Promise<string | undefined> {
    if (imageId !== undefined) return (await resolveImage(image)) === imageId ? undefined : image;
    if (program === undefined) return undefined;
    return sameFile(program.before, await statProgram(program.real)) ? undefined : program.real;
}

/** One failure for each expected id that the run does not report as `passed` (each report of the id must be `passed`). */
function unmetExpectedTests(expected: string[], tests: VerdictRecord["tests"]): Failure[] {
    const failures: Failure[] = [];
    for (const id of expected) {
        const reports = tests.filter((x) => x.id === id);
        if (reports.length === 0) failures.push({ name: id, expected: "passed", actual: "missing" });
        else if (reports.some((x) => x.outcome !== "passed")) failures.push({ name: id, expected: "passed", actual: "skipped" });
    }
    return failures;
}

/**
 * Removes the temporary directory of a check. The project code can remove the rights on a directory, so the
 * hub first gives the owner all rights again. An error of the removal goes to standard error, and the verdict
 * is not lost.
 */
async function removeTree(root: string): Promise<void> {
    try {
        await execFileP("chmod", ["-R", "u+rwx", root]);
    } catch {
        // The removal below reports what stays.
    }
    try {
        await rm(root, { recursive: true, force: true });
    } catch (error) {
        process.stderr.write(`checker: cannot remove ${root}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
}

/**
 * The text of the verdict file. Null when there is no regular file: no file, a symbolic link (the open does not
 * follow it), a FIFO, a directory, or a device. Undefined when the regular file is larger than the limit or the
 * read fails. The open does not block on a FIFO, and the read takes at most the limit plus one byte.
 */
async function readVerdict(file: string): Promise<string | null | undefined> {
    let handle;
    try {
        handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
        return null; // ENOENT, ELOOP (a symbolic link), or another error of the open: no verdict file
    }
    try {
        if (!(await handle.stat()).isFile()) return null;
        const buffer = Buffer.alloc(MAX_VERDICT_BYTES + 1);
        let size = 0;
        while (size < buffer.length) {
            const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
            if (bytesRead === 0) break;
            size += bytesRead;
        }
        if (size > MAX_VERDICT_BYTES) return undefined;
        return buffer.subarray(0, size).toString("utf8");
    } catch {
        return undefined;
    } finally {
        await handle.close();
    }
}
