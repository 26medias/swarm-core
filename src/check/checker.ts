import type { CheckDefinition, Manifest } from "../manifest";
import type { VerdictRecord } from "./verdict";

export interface CommitCheckRequest {
    commit: string;
    check: CheckDefinition;
    /** The ids of the tests that the run must report as `passed`. Default: none. */
    expectedTests?: string[];
}

export interface SubmissionCheckRequest {
    baseCommit: string;
    patch: Buffer;
    bundle: Buffer | null;
    unit: { id: string; scopeWrite: string[] };
    manifest: Manifest;
    check: CheckDefinition;
    /** The ids of the tests that the run must report as `passed`. Default: none. */
    expectedTests?: string[];
}

export interface CheckerBackend {
    checkSubmission(req: SubmissionCheckRequest): Promise<VerdictRecord>;
    checkCommit(req: CommitCheckRequest): Promise<VerdictRecord>;
    /** For a stop of the hub: ends the checks that run now. A checker with nothing to kill has no `stop`. */
    stop?(): Promise<void>;
}
