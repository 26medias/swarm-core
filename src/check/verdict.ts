import type { GuardCode } from "../guard";

export interface Failure {
    name: string;
    expected?: string;
    actual?: string;
}

export interface VerdictRecord {
    class: "ACCEPTED" | "REJECTED" | "FAULT";
    reason?: "test_failed" | "guard" | "empty" | "interaction" | "resource";
    guardCode?: GuardCode | "does_not_apply";
    failures: Failure[];
    tests: { id: string; outcome: "passed" | "failed" | "skipped" }[];
    logTail: string;
    runner: string;
    durationMs: number;
    pathClass?: "native";
}
