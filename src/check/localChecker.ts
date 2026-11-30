import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { RepositoryBackend } from "../git/repository";
import { staticGuard } from "../guard";
import type { CheckDefinition } from "../manifest";
import type { CheckerBackend, SubmissionCheckRequest } from "./checker";
import { cleanLog, parseVerdictFile, type VerdictRecord } from "./verdict";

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
 * while the container runs. The limit is soft: between two measures a check can write more. The floor is a
 * second guard: `du` cannot see a file that the check deleted and keeps open, or the contents of a directory
 * that the check made unreadable, but the free space of the disk shows them.
 */
export interface DiskLimits {
    /** The most that `/work` can grow above its size before the run, in bytes. */
    workGrowthBytes: number;
    /** The most that `/verdict` can hold, in bytes. */
    verdictBytes: number;
    /** The time from the end of one measure to the start of the next, in milliseconds. */
    intervalMs: number;
    /** The time limit of one `du` process, in milliseconds. A `du` that passes it gives an unknown measure. */
    measureTimeoutMs: number;
    /** The least free space of the file system of the check directories, in bytes. Below it: FAULT `disk_low`. */
    floorBytes: number;
    /** Reads the free space of the file system that holds a directory, in bytes. A test can replace it. */
    freeBytes: (dir: string) => Promise<number>;
}

export const DEFAULT_DISK_LIMITS: DiskLimits = {
    workGrowthBytes: 512 * 1024 * 1024,
    verdictBytes: 4 * 1024 * 1024,
    intervalMs: 250,
    measureTimeoutMs: 60000,
    floorBytes: 1024 * 1024 * 1024,
    freeBytes: statfsFreeBytes,
};

/** The most standard output that the hub reads from one `du` process. More stops it, and the measure is unknown. */
const DU_MAX_OUTPUT = 4 * 1024 * 1024;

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
}

interface RunResult {
    started: boolean;
    startError?: string;
    timedOut: boolean;
    /** The disk watchdog killed the container. */
    diskLimit?: boolean;
    /** The disk watchdog killed the container because the free space of the disk was below the floor. */
    diskLow?: boolean;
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

/** The free space of the file system that holds `dir`, in bytes: the blocks that a user who is not root can use. */
async function statfsFreeBytes(dir: string): Promise<number> {
    const info = await statfs(dir);
    return info.bavail * info.bsize;
}

/** The disk watchdog needs GNU `du`. In `docker` mode the checker calls `du --version` one time when it starts. */
function requireDu(): void {
    try {
        execFileSync("du", ["--version"], { stdio: "ignore", timeout: DOCKER_CALL_MS });
    } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        throw new Error(`the disk watchdog of the checker needs GNU du, and "du --version" failed: ${why}`);
    }
}

/** How a `du` process ended: exit 0, a non-zero exit, or a stop (time limit, abort, or no start). */
export type DuEnd = "ok" | "failed" | "killed";

/**
 * The bytes in the output of `du -s`: the first field of the first line. Undefined ("unknown") when there is no
 * number or when `du` was stopped. After a non-zero exit (for example a directory that `du` cannot read, or a
 * file that the check removed) the number is a lower bound, and the hub uses it.
 */
export function parseDu(stdout: string, end: DuEnd): number | undefined {
    if (end === "killed") return undefined;
    const match = /^(\d+)\t/.exec(stdout);
    if (!match) return undefined;
    const bytes = Number(match[1]);
    return Number.isSafeInteger(bytes) ? bytes : undefined;
}

/**
 * The disk use of `dir` and all that is in it, in bytes of allocated blocks, or undefined ("unknown"). One `du`
 * process walks the tree. GNU `du -P` does not follow a symbolic link and opens each directory with a handle, so
 * a check that swaps an entry for a link cannot send the hub to a host directory. `-x` stays on one file system.
 * The hub never changes a mode for the measure: a directory that `du` cannot read counts as its own blocks.
 */
async function measureDir(dir: string, timeoutMs: number, signal?: AbortSignal): Promise<number | undefined> {
    // The error output of `du` is ignored. A tree with many unreadable directories gives megabytes of error text,
    // and with `execFile` that text counts against the limit of the output and stops `du`.
    return new Promise((resolve) => {
        let stdout = "";
        let settled = false;
        let timedOut = false;
        let tooLong = false;
        const child = spawn("du", ["-sxP", "--block-size=1", "--", dir], {
            env: { PATH: process.env.PATH ?? "", LC_ALL: "C" },
            stdio: ["ignore", "pipe", "ignore"],
            signal,
        });
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
        }, timeoutMs);
        const finish = (end: DuEnd): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(parseDu(stdout, end));
        };
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
            stdout += chunk;
            if (stdout.length > DU_MAX_OUTPUT) {
                tooLong = true;
                child.kill("SIGKILL");
            }
        });
        // No start (for example ENOENT) or an abort: the measure is unknown.
        child.on("error", () => finish("killed"));
        child.on("close", (code) => {
            // A number in `code` is the exit code. No number means that a signal ended `du`.
            finish(typeof code === "number" && !timedOut && !tooLong ? (code === 0 ? "ok" : "failed") : "killed");
        });
    });
}

type DiskHit = "disk_limit" | "disk_low" | null;

/**
 * One measure of the watchdog. It reads the free space first and then runs `du`: thus when the free space is low
 * because the check wrote more than its limit, `du` sees that data too, and `disk_limit` wins (it names the cause).
 * An unknown measure never gives a hit.
 */
async function measureOnce(
    work: string,
    out: string,
    workBefore: number | undefined,
    limits: DiskLimits,
    signal: AbortSignal,
): Promise<DiskHit> {
    let free: number | undefined;
    try {
        free = await limits.freeBytes(path.dirname(work));
    } catch {
        free = undefined;
    }
    const [workNow, outNow] = await Promise.all([
        measureDir(work, limits.measureTimeoutMs, signal),
        measureDir(out, limits.measureTimeoutMs, signal),
    ]);
    if (workBefore !== undefined && workNow !== undefined && workNow - workBefore > limits.workGrowthBytes) return "disk_limit";
    if (outNow !== undefined && outNow > limits.verdictBytes) return "disk_limit";
    if (free !== undefined && free < limits.floorBytes) return "disk_low";
    return null;
}

/**
 * While the container runs, measures the two host directories of the bind mounts and the free space of their
 * file system. The first measure starts at once, and one measure runs at a time. `disk_limit`: `/work` grew more
 * than its limit above the size before the run, or `/verdict` holds more than its limit. `disk_low`: the free
 * space is below the floor. After a hit it calls `kill` at each interval until `stop`: the first kill can come
 * before Docker made the container. `stop` ends the watch, stops a `du` that runs, and gives the hit.
 */
function watchDisk(
    work: string,
    out: string,
    workBefore: number | undefined,
    limits: DiskLimits,
    kill: () => Promise<void>,
): { stop(): Promise<DiskHit> } {
    const abort = new AbortController();
    let hit: DiskHit = null;
    let wake: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    const loop = (async () => {
        while (!abort.signal.aborted) {
            if (hit === null) hit = await measureOnce(work, out, workBefore, limits, abort.signal);
            if (hit !== null && !abort.signal.aborted) await kill();
            if (abort.signal.aborted) return;
            await new Promise<void>((resolve) => {
                wake = resolve;
                timer = setTimeout(resolve, limits.intervalMs);
            });
        }
    })();
    return {
        async stop() {
            abort.abort();
            clearTimeout(timer);
            wake?.();
            await loop;
            return hit;
        },
    };
}

/**
 * Runs the check command in a new container: no network, no capability, a read-only root, a user with the
 * uid and gid of the hub, and write access only to the work directory, the verdict directory, and `/tmp`.
 * At the time limit the hub kills the container. The disk watchdog kills it at a disk limit or below the disk
 * floor. After the run the hub removes it, also on an error path.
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
    runner.running.add(name);
    try {
        const workBefore = await measureDir(work, limits.measureTimeoutMs);
        const watch = watchDisk(work, out, workBefore, limits, () => dockerQuiet(["kill", name]));
        let diskHit: DiskHit = null;
        let run: RunResult;
        try {
            run = await runCommand(["docker", ...args], work, dockerClientEnv(), check.timeoutS, () =>
                dockerQuiet(["kill", name]),
            );
        } finally {
            diskHit = await watch.stop();
        }
        // The hub stopped the container: the result says nothing about the patch.
        if (runner.stopping()) throw new CheckerStopped();
        if (diskHit === "disk_limit") return { ...run, diskLimit: true };
        if (diskHit === "disk_low") return { ...run, diskLow: true };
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
        options: { sandbox?: SandboxMode; hubId?: string; disk?: Partial<DiskLimits> } = {},
    ) {
        this.sandbox = options.sandbox ?? "docker";
        if (this.sandbox === "docker") requireDu();
        this.docker = {
            hubId: options.hubId ?? `checker-${randomBytes(8).toString("hex")}`,
            disk: { ...DEFAULT_DISK_LIMITS, ...options.disk },
            running: new Set(),
            stopping: () => this.stopped,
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
        const guard = staticGuard(changes, req.unit, req.manifest);
        if (!guard.ok) return refused({ reason: guard.reason, guardCode: guard.code });
        let commit = built.commit;
        if (req.bundle !== null) {
            const withBundle = await this.repo.buildCommit(commit, [req.bundle], "bundle");
            if (!withBundle.ok) return fault("the bundle of the unit does not apply to the patched commit");
            commit = withBundle.commit;
        }
        const verdict = await this.checkCommit({ commit, check: req.check });
        return { ...verdict, pathClass: guard.pathClass };
    }

    async checkCommit(req: { commit: string; check: CheckDefinition }): Promise<VerdictRecord> {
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
            const run =
                this.sandbox === "docker"
                    ? await runInDocker(req.check, work, out, nonce, this.docker)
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
            // The disk of the hub is almost full: the hub could not complete the check. The fault rule decides.
            if (run.diskLow) return done({ class: "FAULT", failures: [{ name: "disk_low" }], logTail });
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
            return done({ class: "ACCEPTED", tests: parsed.tests, logTail });
        } catch (error) {
            if (error instanceof CheckerStopped) throw error;
            return done({ class: "FAULT", logTail: cleanLog(error instanceof Error ? error.message : String(error)) });
        } finally {
            await removeTree(root);
        }
    }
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
