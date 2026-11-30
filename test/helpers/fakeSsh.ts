import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalProcessChecker } from "../../src/check/localChecker";
import { LocalGitRepository, type RemoteOptions } from "../../src/git/localRepo";
import type { TestCtx } from "./ctx";

export type FakeSshMode = "normal" | "hang-before" | "hang-after" | "fetch-slow" | "fetch-fail";

export interface FakeSsh {
    /** A new temporary directory. */
    dir: string;
    /** `${dir}/ssh`, an executable POSIX shell script. */
    program: string;
    /** `${dir}/key`, mode 600: a BEGIN line, a constant line, `marker` two times, an END line. */
    keyPath: string;
    /** `${dir}/known_hosts`. */
    knownHostsPath: string;
    /** `FAKE-KEY-<16 hex characters>`. */
    marker: string;
    /**
     * The mode of the next calls. "hang-before" and "hang-after": a `git-receive-pack` call sleeps 60 s before or
     * after the command. "fetch-slow": a `git-upload-pack` call sleeps 60 s before the command. "fetch-fail": a
     * `git-upload-pack` call prints nothing and exits 255, as a network drop.
     */
    setMode(mode: FakeSshMode): Promise<void>;
    /** Each call, one line: all arguments joined with a space. */
    log(): Promise<string[]>;
    cleanup(): Promise<void>;
}

/** The script. Git calls it as `ssh <options> <host> git-upload-pack '<path>'`, and the script runs that command here. */
function script(dir: string): string {
    return `#!/bin/sh
dir='${dir}'
for a; do last=$a; done
printf '%s\\n' "$*" >> "$dir/log"
mode=$(cat "$dir/mode" 2>/dev/null || echo normal)
case "$last" in git-receive-pack*) [ "$mode" = hang-before ] && sleep 60;; esac
case "$last" in git-upload-pack*) [ "$mode" = fetch-slow ] && sleep 60;; esac
case "$last" in git-upload-pack*) [ "$mode" = fetch-fail ] && exit 255;; esac
sh -c "$last"
code=$?
case "$last" in git-receive-pack*) [ "$mode" = hang-after ] && sleep 60;; esac
exit $code
`;
}

/** A fake `ssh` program for tests. It needs no network and no SSH server. */
export async function fakeSsh(): Promise<FakeSsh> {
    const dir = await mkdtemp(path.join(tmpdir(), "swarm-fakessh-"));
    const program = path.join(dir, "ssh");
    const keyPath = path.join(dir, "key");
    const knownHostsPath = path.join(dir, "known_hosts");
    const marker = `FAKE-KEY-${randomBytes(8).toString("hex")}`;
    try {
        await writeFile(program, script(dir));
        await chmod(program, 0o755);
        await writeFile(keyPath, `-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\n${marker}\n${marker}\n-----END OPENSSH PRIVATE KEY-----\n`);
        await chmod(keyPath, 0o600);
        await writeFile(knownHostsPath, "fake ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE\n");
    } catch (error) {
        await rm(dir, { recursive: true, force: true });
        throw error;
    }
    return {
        dir,
        program,
        keyPath,
        knownHostsPath,
        marker,
        setMode: (mode) => writeFile(path.join(dir, "mode"), mode),
        async log() {
            try {
                return (await readFile(path.join(dir, "log"), "utf8")).split("\n").filter((line) => line !== "");
            } catch {
                return [];
            }
        },
        cleanup: () => rm(dir, { recursive: true, force: true }),
    };
}

const scratchDirs = new WeakMap<LocalGitRepository, string>();
let remoteCount = 0;

/** The scratch directory that `remoteOver` gave to a backend. The clone of the backend is `<scratch>/clone`. */
export function scratchOf(repo: LocalGitRepository): string {
    const scratch = scratchDirs.get(repo);
    if (scratch === undefined) throw new Error("this backend does not come from remoteOver");
    return scratch;
}

/**
 * A remote-mode backend for `ssh://fake<bare path of the fixture>`. The public URL is `https://example.invalid/calc.git`,
 * and `fetchIntervalMs` is 0; `options` override these. The scratch directory is in the directory of the fixture, so
 * `t.drop()` removes it. The backend becomes `t.ctx.repo`, and `t.ctx.checker` is a new checker over it.
 */
export function remoteOver(t: TestCtx, fake: FakeSsh, options: Partial<RemoteOptions> = {}): LocalGitRepository {
    const scratch = path.join(path.dirname(t.f.barePath), `scratch-remote-${remoteCount++}`);
    const repo = new LocalGitRepository(`ssh://fake${t.f.barePath}`, scratch, {
        publicUrl: "https://example.invalid/calc.git",
        ssh: { keyPath: fake.keyPath, knownHostsPath: fake.knownHostsPath, program: fake.program },
        fetchIntervalMs: 0,
        ...options,
    });
    scratchDirs.set(repo, scratch);
    t.ctx.repo = repo;
    t.ctx.checker = new LocalProcessChecker(repo, { sandbox: "none" });
    return repo;
}

/**
 * The secret lines of an OpenSSH private key file: lines 3 to n-1, each with 20 characters or more. Line 1 is the BEGIN
 * line, line 2 is a constant header that is the same for each ed25519 key without a passphrase, and line n is the END
 * line. A test gives these lines to a search. It never puts one of them in an assertion message.
 */
export async function keySecretLines(keyFile: string): Promise<string[]> {
    const lines = (await readFile(keyFile, "utf8")).split("\n").filter((line) => line !== "");
    return lines.slice(2, -1).filter((line) => line.length >= 20);
}
