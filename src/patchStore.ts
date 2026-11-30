import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { DomainError } from "./errors";

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * A blob that is written to a temporary file in the store, and is not in the store yet. The caller checks the limits
 * with `sha256` and `bytes`. Then it calls `commit` (the blob goes into the store) or `discard` (the file is removed).
 */
export interface StagedBlob {
    sha256: string;
    bytes: number;
    /** True when the body went over `softMax`: the hub counted and hashed the rest, and wrote no file for it. */
    overflowed: boolean;
    /** Moves the file to its name in the store (the rename is atomic). A second call, or a call after `discard`, does nothing. */
    commit(): Promise<void>;
    /** Removes the temporary file. A call after `commit`, or a second call, does nothing. */
    discard(): Promise<void>;
}

/** A directory of blobs. The name of each file is the SHA-256 of its content. */
export class PatchStore {
    constructor(
        private readonly dir: string,
        private readonly maxBytes: number,
    ) {}

    /** Stores the bytes and returns their SHA-256 (hex). It writes a temporary file, then renames it. */
    async put(bytes: Buffer): Promise<string> {
        if (bytes.length > this.maxBytes) {
            throw new DomainError("too_large", `${bytes.length} bytes, the limit is ${this.maxBytes}`);
        }
        const sha = createHash("sha256").update(bytes).digest("hex");
        await mkdir(this.dir, { recursive: true });
        const temporary = path.join(this.dir, `.tmp-${randomUUID()}`);
        await writeFile(temporary, bytes);
        await rename(temporary, path.join(this.dir, sha));
        return sha;
    }

    /**
     * Writes a body to a temporary file as it arrives, and counts and hashes it on the way. The memory use does
     * not depend on the size of the body. When the body has more than `max` bytes (or more than the limit of the
     * store), it stops the read, removes the file, and returns null.
     * `softMax` (default `max`) limits the bytes that the hub writes to the temporary file. A body that goes over it is
     * still counted and hashed up to `max`, but the file is removed and nothing more is written. The blob is then
     * `overflowed`: `commit` works only when the store already has these bytes (a blob that the store has adds no
     * bytes), else it throws `store_full`.
     */
    async stage(body: ReadableStream<Uint8Array> | null, max: number, softMax: number = max): Promise<StagedBlob | null> {
        const limit = Math.min(max, this.maxBytes);
        await mkdir(this.dir, { recursive: true });
        const temporary = path.join(this.dir, `.tmp-${randomUUID()}`);
        const file = await open(temporary, "wx");
        const hash = createHash("sha256");
        let total = 0;
        let done = false;
        let overflowed = false;
        const discard = async (): Promise<void> => {
            if (done) return;
            done = true;
            await unlink(temporary).catch(() => {});
        };
        try {
            const reader = body?.getReader();
            for (;;) {
                const chunk = reader === undefined ? { done: true as const, value: undefined } : await reader.read();
                if (chunk.done) break;
                total += chunk.value.byteLength;
                if (total > limit) {
                    await reader?.cancel().catch(() => {});
                    await file.close().catch(() => {});
                    await discard();
                    return null;
                }
                hash.update(chunk.value);
                if (!overflowed && total > softMax) {
                    overflowed = true;
                    await file.close();
                    await unlink(temporary).catch(() => {});
                }
                if (overflowed) continue;
                let offset = 0;
                while (offset < chunk.value.byteLength) {
                    offset += (await file.write(chunk.value, offset, chunk.value.byteLength - offset)).bytesWritten;
                }
            }
            if (!overflowed) await file.close();
        } catch (error) {
            await file.close().catch(() => {});
            await discard();
            throw error;
        }
        const sha256 = hash.digest("hex");
        return {
            sha256,
            bytes: total,
            overflowed,
            commit: async () => {
                if (done) return;
                done = true;
                if (overflowed) {
                    if (!(await this.has(sha256))) throw new DomainError("store_full", "the open uploads fill the part of the store that is free");
                    return;
                }
                await rename(temporary, path.join(this.dir, sha256));
            },
            discard,
        };
    }

    /** True when the blob is in the store. A name that is not 64 hex characters is never there. */
    async has(sha256: string): Promise<boolean> {
        if (!SHA256_HEX.test(sha256)) return false;
        try {
            return (await stat(path.join(this.dir, sha256))).isFile();
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw error;
        }
    }

    /**
     * The path of the file of a blob, or null when the blob is not there or the name is not 64 hex characters. Git can
     * read the file, so the hub need not hold a large patch in memory.
     */
    async pathOf(sha256: string): Promise<string | null> {
        return (await this.sizeOf(sha256)) === null ? null : path.join(this.dir, sha256);
    }

    /** The size of a blob in bytes, or null when the blob is not there or the name is not 64 hex characters. */
    async sizeOf(sha256: string): Promise<number | null> {
        if (!SHA256_HEX.test(sha256)) return null;
        try {
            const info = await stat(path.join(this.dir, sha256));
            return info.isFile() ? info.size : null;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
        }
    }

    /**
     * Removes each temporary file (`.tmp-*`) of the store. A hub that stopped in the middle of an upload leaves such a
     * file. Call it only while no upload runs: when the hub starts, after it takes the lock of the data directory.
     * Returns the number of files that it removed.
     */
    async removeTemporaryFiles(): Promise<number> {
        let names: string[];
        try {
            names = await readdir(this.dir);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
            throw error;
        }
        let removed = 0;
        for (const name of names) {
            if (!name.startsWith(".tmp-")) continue;
            await rm(path.join(this.dir, name), { force: true });
            removed += 1;
        }
        return removed;
    }

    /** Removes a blob. Returns false when it is not there or the name is not 64 hex characters. */
    async remove(sha256: string): Promise<boolean> {
        if (!SHA256_HEX.test(sha256)) return false;
        try {
            await unlink(path.join(this.dir, sha256));
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw error;
        }
    }

    /** Returns the bytes, or null when the blob is not there or the name is not 64 hex characters. */
    async get(sha256: string): Promise<Buffer | null> {
        if (!SHA256_HEX.test(sha256)) return null;
        try {
            return await readFile(path.join(this.dir, sha256));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
        }
    }
}
