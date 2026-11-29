import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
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

interface RunResult {
    started: boolean;
    startError?: string;
    timedOut: boolean;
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
 * Runs the check command in a new container: no network, no capability, a read-only root, a user with the
 * uid and gid of the hub, and write access only to the work directory, the verdict directory, and `/tmp`.
 * At the time limit the hub kills the container. After the run the hub removes it, also on an error path.
 */
async function runInDocker(check: CheckDefinition, work: string, out: string, nonce: string): Promise<RunResult> {
    const name = `swarm-check-${randomBytes(8).toString("hex")}`;
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const args = [
        "run", "--rm", "--pull", "never", "--name", name,
        "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--pids-limit", "256", "--memory", "1g", "--cpus", "2",
        "--read-only", "--tmpfs", "/tmp:rw,size=256m", "--user", `${uid}:${gid}`,
        "-v", `${work}:/work:rw`, "-v", `${out}:/verdict:rw`, "-w", "/work",
        "-e", `SWARM_NONCE=${nonce}`, "-e", "SWARM_VERDICT_FILE=/verdict/verdict.json", "-e", "HOME=/tmp",
        check.image, ...check.command,
    ];
    try {
        const run = await runCommand(["docker", ...args], work, dockerClientEnv(), check.timeoutS, () =>
            dockerQuiet(["kill", name]),
        );
        if (run.started && !run.timedOut && run.exitCode !== null && DOCKER_START_FAILED.has(run.exitCode)) {
            return { ...run, started: false, startError: `docker run exited with code ${run.exitCode}: ${run.output}` };
        }
        return run;
    } finally {
        await dockerQuiet(["rm", "-f", name]);
    }
}

/**
 * Runs the check command of a commit. In `docker` mode (the default) the command runs in a container (see
 * `runInDocker`). In `none` mode it runs as a child process of the hub, with no isolation: the code of the
 * project can read the files and the environment of the hub. `none` exists only for the fast tests of the hub.
 */
export class LocalProcessChecker implements CheckerBackend {
    private readonly sandbox: SandboxMode;

    constructor(
        private readonly repo: RepositoryBackend,
        options: { sandbox?: SandboxMode } = {},
    ) {
        this.sandbox = options.sandbox ?? "docker";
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
                    ? await runInDocker(req.check, work, out, nonce)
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
