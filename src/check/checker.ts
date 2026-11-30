import type { CheckDefinition, Manifest } from "../manifest";
import type { VerdictRecord } from "./verdict";

export interface SubmissionCheckRequest {
    baseCommit: string;
    patch: Buffer;
    bundle: Buffer | null;
    unit: { id: string; scopeWrite: string[] };
    manifest: Manifest;
    check: CheckDefinition;
}

export interface CheckerBackend {
    checkSubmission(req: SubmissionCheckRequest): Promise<VerdictRecord>;
    checkCommit(req: { commit: string; check: CheckDefinition }): Promise<VerdictRecord>;
    /** For a stop of the hub: ends the checks that run now. A checker with nothing to kill has no `stop`. */
    stop?(): Promise<void>;
}
