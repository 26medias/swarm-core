import * as z from "zod/v4";
import type { GuardCode, PathClass } from "../guard";

export interface Failure {
    name: string;
    expected?: string;
    actual?: string;
}

export interface VerdictRecord {
    class: "ACCEPTED" | "REJECTED" | "FAULT" | "INCONCLUSIVE";
    reason?: "test_failed" | "guard" | "empty" | "interaction" | "resource";
    guardCode?: GuardCode | "does_not_apply";
    failures: Failure[];
    tests: { id: string; outcome: "passed" | "failed" | "skipped" }[];
    logTail: string;
    runner: string;
    durationMs: number;
    pathClass?: PathClass;
}

const verdictSchema = z.strictObject({
    schema: z.literal("swarm-verdict/1"),
    nonce: z.string(),
    tests: z
        .array(
            z.strictObject({
                id: z.string().max(300),
                outcome: z.enum(["passed", "failed", "skipped"]),
                expected: z.string().max(200).optional(),
                actual: z.string().max(200).optional(),
            }),
        )
        .max(5000),
});

/**
 * Read the text of a verdict file (format `swarm-verdict/1`).
 * `invalid`: not JSON, or it does not match the closed schema. `nonce`: the nonce is wrong. `empty`: zero tests.
 */
export function parseVerdictFile(
    text: string,
    nonce: string,
):
    | { ok: true; tests: VerdictRecord["tests"]; failures: Failure[] }
    | { ok: false; why: "invalid" | "nonce" | "empty" } {
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch {
        return { ok: false, why: "invalid" };
    }
    const result = verdictSchema.safeParse(raw);
    if (!result.success) return { ok: false, why: "invalid" };
    if (result.data.nonce !== nonce) return { ok: false, why: "nonce" };
    if (result.data.tests.length === 0) return { ok: false, why: "empty" };
    const tests = result.data.tests.map((x) => ({ id: x.id, outcome: x.outcome }));
    const failures: Failure[] = [];
    for (const x of result.data.tests) {
        if (x.outcome !== "failed") continue;
        const failure: Failure = { name: x.id };
        if (x.expected !== undefined) failure.expected = x.expected;
        if (x.actual !== undefined) failure.actual = x.actual;
        failures.push(failure);
    }
    return { ok: true, tests, failures };
}

/** Remove the control characters except "\n", then keep the last `maxChars` characters. */
export function cleanLog(text: string, maxChars = 4000): string {
    const clean = text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
    return clean.length > maxChars ? clean.slice(clean.length - maxChars) : clean;
}
