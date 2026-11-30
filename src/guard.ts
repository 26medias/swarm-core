import type { ChangedPath } from "./git/repository";
import type { Manifest } from "./manifest";
import { isPlainPath, prefixMatches } from "./scope";

export const MAX_FILE_BYTES = 524288;

export type GuardCode = "outside_scope" | "judge_path" | "forbidden_path" | "bad_mode" | "binary"
    | "too_large" | "empty_diff";

export type GuardResult =
    | { ok: true; pathClass: "native" }
    | { ok: false; reason: "guard" | "empty"; code: GuardCode; path?: string };

const refuse = (code: GuardCode, path: string): GuardResult => ({ ok: false, reason: "guard", code, path });

/**
 * Decide if the changed paths of a patch are permitted. It returns the first refusal.
 * Order: empty_diff; then for each path in path order: forbidden_path, judge_path, outside_scope,
 * bad_mode, binary, too_large. A path that is not a clean relative path is a forbidden_path.
 */
export function staticGuard(changes: ChangedPath[], unit: { scopeWrite: string[] }, m: Manifest): GuardResult {
    if (changes.length === 0) return { ok: false, reason: "empty", code: "empty_diff", path: undefined };
    const ordered = [...changes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    for (const c of ordered) {
        if (!isPlainPath(c.path) || m.forbidden.some((p) => prefixMatches(p, c.path))) {
            return refuse("forbidden_path", c.path);
        }
        if (m.judge.some((p) => prefixMatches(p, c.path))) return refuse("judge_path", c.path);
        if (!unit.scopeWrite.some((p) => prefixMatches(p, c.path))) return refuse("outside_scope", c.path);
        if (c.mode !== "100644" && !(c.status === "D" && c.mode === "000000")) return refuse("bad_mode", c.path);
        if (c.binary) return refuse("binary", c.path);
        if (c.size > MAX_FILE_BYTES) return refuse("too_large", c.path);
    }
    return { ok: true, pathClass: "native" };
}
