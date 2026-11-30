// Patches of the format `git diff --binary` that ask Git for far more memory and disk than their size.
import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";

/** The largest regular file under `dir`, a directory named `clone` excluded. 0 when `dir` is not there. */
export function largestFile(dir: string): number {
    let max = 0;
    let entries;
    try {
        entries = readdirSync(dir, { recursive: true, withFileTypes: true });
    } catch {
        return 0;
    }
    for (const e of entries) {
        if (!e.isFile()) continue;
        const full = path.join(e.parentPath, e.name);
        if (full.includes(`${path.sep}clone${path.sep}`)) continue;
        try {
            max = Math.max(max, statSync(full).size);
        } catch {
            // removed during the scan
        }
    }
    return max;
}

// ---- Git binary patch helpers (the format of `git diff --binary`) ----
const B85 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~";
function base85(chunk: Buffer): string {
    let out = "";
    for (let i = 0; i < chunk.length; i += 4) {
        const word = Buffer.alloc(4);
        chunk.copy(word, 0, i, Math.min(i + 4, chunk.length));
        let acc = word.readUInt32BE(0);
        const enc: string[] = [];
        for (let k = 0; k < 5; k++) {
            enc.push(B85[acc % 85]);
            acc = Math.floor(acc / 85);
        }
        out += enc.reverse().join("");
    }
    return out;
}
function hunkLines(data: Buffer): string {
    let out = "";
    for (let i = 0; i < data.length; i += 52) {
        const c = data.subarray(i, i + 52);
        const n = c.length;
        out += String.fromCharCode(n <= 26 ? 65 + n - 1 : 97 + n - 27) + base85(c) + "\n";
    }
    return out;
}
const varint = (n: number): Buffer => {
    const out: number[] = [];
    for (;;) {
        const b = n & 0x7f;
        n = Math.floor(n / 128);
        if (n) out.push(b | 0x80);
        else {
            out.push(b);
            return Buffer.from(out);
        }
    }
};
/** A patch of about 300 bytes: `file` (64 KiB at the base) becomes `src` repeated `copies` times. */
export function deltaBomb(file: string, src: Buffer, copies: number): Buffer {
    const dst = src.length * copies;
    const delta = Buffer.concat([varint(src.length), varint(dst), Buffer.alloc(copies, 0x80)]);
    const z = deflateSync(delta, { level: 9 });
    const pre = createHash("sha1").update(`blob ${src.length}\0`).update(src).digest("hex");
    const h = createHash("sha1").update(`blob ${dst}\0`);
    for (let i = 0; i < copies; i++) h.update(src);
    const post = h.digest("hex");
    const empty = deflateSync(Buffer.alloc(0), { level: 9 });
    return Buffer.from(
        `diff --git a/${file} b/${file}\nindex ${pre}..${post} 100644\nGIT binary patch\ndelta ${delta.length}\n${hunkLines(z)}\nliteral 0\n${hunkLines(empty)}\n`,
    );
}

/** A patch of a few MB that adds `file` with `bytes` bytes of zeros: Git inflates the whole literal hunk in memory. */
export function literalBomb(file: string, bytes: number): Buffer {
    const data = Buffer.alloc(bytes);
    const z = deflateSync(data, { level: 9 });
    const sha = createHash("sha1").update(`blob ${bytes}\0`).update(data).digest("hex");
    const empty = deflateSync(Buffer.alloc(0), { level: 9 });
    return Buffer.from(
        `diff --git a/${file} b/${file}\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..${sha}\nGIT binary patch\nliteral ${bytes}\n${hunkLines(z)}\nliteral 0\n${hunkLines(empty)}\n`,
    );
}
