import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { DomainError } from "./errors";

const SHA256_HEX = /^[0-9a-f]{64}$/;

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
