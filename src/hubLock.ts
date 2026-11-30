import { readFileSync, unlinkSync } from "node:fs";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const LOCK_NAME = "hub.lock";

export interface HubLock {
    file: string;
    /** Removes the lock file when it still holds the process id of this process. */
    release(): Promise<void>;
    /** The same as `release`, for an `exit` handler, which cannot wait. */
    releaseSync(): void;
}

/** The process id in a lock file, or null when the file is not there or holds no process id. */
async function holderOf(file: string): Promise<number | null> {
    try {
        const pid = Number((await readFile(file, "utf8")).trim());
        return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
    } catch {
        return null;
    }
}

/** True when a process with this id is alive. The id of this process is an old lock of an earlier run. */
function isAlive(pid: number): boolean {
    if (pid === process.pid) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM"; // alive, and owned by another user
    }
}

const refused = (pid: number, file: string) =>
    new Error(`another hub (pid ${pid}) holds the lock ${file}. Stop that hub first, or use another SWARM_DATA_DIR.`);

/**
 * Takes the lock of the data directory: the file `hub.lock` with the process id of this process. The create is
 * exclusive: the hub writes the id to a temporary file, then makes a hard link with the name `hub.lock`, and
 * the link fails when the file exists. Thus a reader never sees a lock file with no id in it.
 * When the file exists and its process is alive, it throws, and it changes nothing. When its process is gone,
 * it takes the lock over.
 */
export async function takeHubLock(dataDir: string): Promise<HubLock> {
    await mkdir(dataDir, { recursive: true });
    const file = path.join(dataDir, LOCK_NAME);
    const mine = `${process.pid}`;
    const temporary = `${file}.${process.pid}.new`;
    await writeFile(temporary, `${mine}\n`);
    try {
        for (let attempt = 0; attempt < 5; attempt += 1) {
            try {
                await link(temporary, file);
                const owned = () => {
                    try {
                        return readFileSync(file, "utf8").trim() === mine;
                    } catch {
                        return false;
                    }
                };
                return {
                    file,
                    async release() {
                        if (owned()) await rm(file, { force: true });
                    },
                    releaseSync() {
                        if (owned()) unlinkSync(file);
                    },
                };
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            }
            const holder = await holderOf(file);
            if (holder !== null && isAlive(holder)) throw refused(holder, file);
            // The process of the lock is gone. Move the old file away: only one hub can move it.
            const old = `${file}.${process.pid}.old`;
            try {
                await rename(file, old);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // another hub moved it first
                throw error;
            }
            // Another hub can make a new lock between the read and the move. Then put its lock back and stop.
            const moved = await holderOf(old);
            if (moved !== null && moved !== holder && isAlive(moved)) {
                await rename(old, file);
                throw refused(moved, file);
            }
            await rm(old, { force: true });
        }
        throw new Error(`cannot take the lock ${file}`);
    } finally {
        await rm(temporary, { force: true });
    }
}
