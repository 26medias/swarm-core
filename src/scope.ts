import { DomainError } from "./errors";

/**
 * Check a scope prefix and return it. A prefix is a directory ending in "/", or one exact file.
 * No wildcard, no empty segment, no "." or ".." segment, no leading "/", no backslash.
 */
export function normalizePrefix(p: string): string {
    if (p === "") throw new DomainError("scope", "empty prefix");
    if (p.startsWith("/")) throw new DomainError("scope", `absolute prefix ${JSON.stringify(p)}`);
    if (/[*?[\\\0]/.test(p)) throw new DomainError("scope", `forbidden character in prefix ${JSON.stringify(p)}`);
    const segments = p.endsWith("/") ? p.slice(0, -1).split("/") : p.split("/");
    if (segments.some((s) => s === "" || s === "." || s === "..")) {
        throw new DomainError("scope", `bad segment in prefix ${JSON.stringify(p)}`);
    }
    return p;
}

/** True if the path is a clean repository-relative file path: no "." or ".." segment, no "//", no "\". */
export function isPlainPath(path: string): boolean {
    if (path === "" || path.startsWith("/") || path.endsWith("/") || /[\\\0]/.test(path)) return false;
    return path.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

/** A prefix that ends in "/" matches each path below it. Any other prefix matches that one file only. */
export function prefixMatches(prefix: string, path: string): boolean {
    return prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix;
}

/** Two scopes overlap when a prefix of one matches a prefix of the other, in either direction. */
export function scopesOverlap(a: string[], b: string[]): boolean {
    return a.some((x) => b.some((y) => prefixMatches(x, y) || prefixMatches(y, x)));
}
