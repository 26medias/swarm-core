import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Runs `fn` while `TMPDIR` names a new private directory, so that `os.tmpdir()` of the checker returns it.
 * Returns the result of `fn` and the names of the `swarm-check-*` entries that stay in the directory after it.
 * Other test runs on the machine do not change the count. At the end it repairs the modes and removes the directory.
 */
export async function withPrivateTmp<T>(fn: () => Promise<T>): Promise<{ result: T; left: string[] }> {
    const dir = mkdtempSync(path.join(tmpdir(), "swarm-private-tmp-"));
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    try {
        const result = await fn();
        return { result, left: readdirSync(dir).filter((name) => name.startsWith("swarm-check-")) };
    } finally {
        if (saved === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = saved;
        execFileSync("chmod", ["-R", "u+rwx", dir]);
        rmSync(dir, { recursive: true, force: true });
    }
}
