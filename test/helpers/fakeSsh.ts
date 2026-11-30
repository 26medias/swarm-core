import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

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
