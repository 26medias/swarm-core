import type { ChangedPath } from "./git/repository";
import type { ContainedPath, Manifest } from "./manifest";
import { isPlainPath, prefixMatches } from "./scope";

export type PathClass = "contained" | "native" | "protected" | "judge" | "forbidden";
/** The path classes, least strict first. */
export const PATH_CLASS_ORDER: readonly PathClass[] = ["contained", "native", "protected", "judge", "forbidden"];

export type GuardCode = "outside_scope" | "judge_path" | "forbidden_path" | "forbidden_name" | "file_type"
    | "bad_mode" | "binary" | "too_large" | "control_chars" | "empty_diff";

export type GuardResult =
    | { ok: true; pathClass: PathClass }
    | { ok: false; reason: "guard" | "empty"; code: GuardCode; path?: string };

const refuse = (code: GuardCode, path: string): GuardResult => ({ ok: false, reason: "guard", code, path });

/**
 * The characters that a reader cannot see or that change how text shows: the categories Cc and Cf, the line
 * and paragraph separators, the invisible letters (Hangul fillers, the Mongolian vowel separator), the variation
 * selectors (U+FE00 to U+FE0F and U+E0100 to U+E01EF, category Mn: a payload can hide in them), the combining
 * grapheme joiner U+034F, and the Khmer inherent vowels U+17B4 and U+17B5.
 * Each one is an escape: this file holds no literal invisible character.
 */
const HIDDEN_SET = "\\p{Cc}\\p{Cf}\\u{2028}\\u{2029}\\u{115F}\\u{1160}\\u{3164}\\u{FFA0}\\u{180E}"
    + "\\u{FE00}-\\u{FE0F}\\u{E0100}-\\u{E01EF}\\u{034F}\\u{17B4}\\u{17B5}";
const HIDDEN = new RegExp(`[${HIDDEN_SET}]`, "u");
const HIDDEN_IN_TEXT = new RegExp(`(?![\\t\\n\\r])[${HIDDEN_SET}]`, "u");

/** True when the bytes are not UTF-8, or the text has a hidden character other than tab, LF, and CR. */
export function hasControlChars(bytes: Buffer): boolean {
    let text: string;
    try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        return true;
    }
    return HIDDEN_IN_TEXT.test(text);
}

/**
 * The share of bytes that can be invalid UTF-8 in a file that still counts as text (1 %), and the lowest number of
 * invalid bytes that always counts as text. The floor is for a small file: one stray byte is more than 1 % of 70 bytes.
 */
const MAX_INVALID_SHARE = 0.01;
const MIN_INVALID_ALLOWED = 4;

/**
 * True when the content of a file of a binary entry is text that hides a character: the rule of a text file applies to
 * it. A file is text when it starts with a UTF-16 byte order mark (FF FE, FE FF), or when at most 1 % of its bytes (and
 * at least 4 bytes) are not UTF-8 (the decoder is not fatal, and each invalid byte becomes U+FFFD). The U+FFFD characters are removed before
 * the test. A text file with one stray byte, or with a NUL, is binary for Git, and it must not escape the rule. A
 * PNG, GLB, OGG, or WAV file has many invalid bytes, so it is not text, and it passes.
 */
export function binaryEntryHidesText(bytes: Buffer): boolean {
    let text: string;
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        text = new TextDecoder("utf-16le").decode(bytes);
    } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        text = new TextDecoder("utf-16be").decode(bytes);
    } else {
        text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
        let invalid = 0;
        for (const ch of text) if (ch === "\uFFFD") invalid += 1;
        if (invalid > Math.max(MIN_INVALID_ALLOWED, bytes.length * MAX_INVALID_SHARE)) return false;
    }
    return HIDDEN_IN_TEXT.test(text.replaceAll("\uFFFD", ""));
}

/** True when the path has any hidden character. Tab, LF, and CR count here. */
export function hasHiddenNameChars(path: string): boolean {
    return HIDDEN.test(path);
}

/** A name in its folded form: NFKC, then lower case. The Kelvin sign and the long s fold to k and s. */
const fold = (s: string): string => s.normalize("NFKC").toLowerCase();

/** True when any segment of the path (a directory or the file) is a forbidden name, after folding. */
function hasForbiddenName(path: string, m: Manifest): boolean {
    const names = new Set(m.forbiddenNames.map(fold));
    return path.split("/").some((segment) => names.has(fold(segment)));
}

function isForbiddenPathRule(path: string, m: Manifest): boolean {
    return !isPlainPath(path) || hasHiddenNameChars(path) || m.forbidden.some((p) => prefixMatches(p, path));
}

/** The contained prefix with the longest match, or undefined. */
function containedFor(path: string, m: Manifest): ContainedPath | undefined {
    let best: ContainedPath | undefined;
    for (const c of m.contained) {
        if (prefixMatches(c.prefix, path) && (best === undefined || c.prefix.length > best.prefix.length)) best = c;
    }
    return best;
}

/** The entry of `contained` that lets a binary file of this path pass, or undefined. */
function binaryEntryFor(path: string, m: Manifest): ContainedPath | undefined {
    if (classifyPath(path, m) !== "contained") return undefined;
    const entry = containedFor(path, m);
    return entry?.binary === true ? entry : undefined;
}

/**
 * True when the guard reads the content of the file (for the hidden characters): an added or modified regular file
 * that is not larger than its limit (`[limits] max_file_bytes` for a text file, `max_file_bytes` of the entry for a
 * binary file that the entry allows). The caller reads these files from Git objects only. A binary file is read
 * too: a text file with a NUL byte is binary for Git, and it must not escape the hidden-character rule.
 */
export function guardReadsContent(c: ChangedPath, m: Manifest): boolean {
    if ((c.status !== "A" && c.status !== "M") || c.mode !== "100644") return false;
    if (!c.binary) return c.size <= m.limits.maxFileBytes;
    const entry = binaryEntryFor(c.path, m);
    return entry !== undefined && c.size <= entry.maxFileBytes;
}

/** The strictest rule first: forbidden, judge, protected, contained, native. */
export function classifyPath(path: string, m: Manifest): PathClass {
    if (isForbiddenPathRule(path, m) || hasForbiddenName(path, m)) return "forbidden";
    if (m.judge.some((p) => prefixMatches(p, path))) return "judge";
    if (m.protectedPaths.some((p) => prefixMatches(p, path))) return "protected";
    if (containedFor(path, m) !== undefined) return "contained";
    return "native";
}

/**
 * Decide if the changed paths of a patch are permitted. It returns the first refusal.
 * Order: empty_diff; then for each path in path order: forbidden_path, forbidden_name, judge_path,
 * outside_scope, file_type, bad_mode, binary, too_large, control_chars. A path that is not a clean
 * relative path, or that has a hidden character, is a forbidden_path.
 * A binary file (Git says so) passes only in a path of class `contained` whose entry has `binary = true`, with a
 * type of the entry and at most `max_file_bytes` of the entry. Each other binary file is a `binary` refusal. The
 * guard checks the name, the type, and the size of a binary file. It does not decode the file, except to find text
 * that Git calls binary (a NUL byte, a stray byte, UTF-16): `binaryEntryHidesText`.
 * A text file can have at most `[limits] max_file_bytes` bytes.
 * `opts.contents` holds the content of each text file (the caller reads it). `opts.owner` skips
 * forbidden_name, judge_path, outside_scope, file_type, and the forbidden prefixes (spec 12.3).
 * An accepted patch has the strictest path class of all its paths, deletes included.
 */
export function staticGuard(changes: ChangedPath[], unit: { scopeWrite: string[] }, m: Manifest,
    opts: { contents?: ReadonlyMap<string, Buffer>; owner?: boolean } = {}): GuardResult {
    if (changes.length === 0) return { ok: false, reason: "empty", code: "empty_diff", path: undefined };
    const owner = opts.owner === true;
    const ordered = [...changes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    let strictest = 0;
    for (const c of ordered) {
        if (!isPlainPath(c.path) || hasHiddenNameChars(c.path)) return refuse("forbidden_path", c.path);
        if (!owner) {
            if (m.forbidden.some((p) => prefixMatches(p, c.path))) return refuse("forbidden_path", c.path);
            if (hasForbiddenName(c.path, m)) return refuse("forbidden_name", c.path);
            if (m.judge.some((p) => prefixMatches(p, c.path))) return refuse("judge_path", c.path);
            if (!unit.scopeWrite.some((p) => prefixMatches(p, c.path))) return refuse("outside_scope", c.path);
        }
        const pathClass = classifyPath(c.path, m);
        const entry = pathClass === "contained" ? containedFor(c.path, m) : undefined;
        const binaryAllowed = c.binary && entry?.binary === true;
        if (!owner && entry !== undefined && (c.status !== "D" || binaryAllowed)) {
            if (!entry.types.some((t) => c.path.endsWith(t))) return refuse("file_type", c.path);
        }
        if (c.mode !== "100644" && !(c.status === "D" && c.mode === "000000")) return refuse("bad_mode", c.path);
        if (c.binary && !binaryAllowed) return refuse("binary", c.path);
        if (c.size > (binaryAllowed ? entry.maxFileBytes : m.limits.maxFileBytes)) return refuse("too_large", c.path);
        // A text file has no hidden character. A binary file of a binary entry is not text, unless it looks like text
        // (see `binaryEntryHidesText`): then it gets the hidden-character rule of a text file.
        const content = opts.contents?.get(c.path);
        if (content !== undefined && (binaryAllowed ? binaryEntryHidesText(content) : hasControlChars(content))) {
            return refuse("control_chars", c.path);
        }
        strictest = Math.max(strictest, PATH_CLASS_ORDER.indexOf(pathClass));
    }
    return { ok: true, pathClass: PATH_CLASS_ORDER[strictest] };
}
