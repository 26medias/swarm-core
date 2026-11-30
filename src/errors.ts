export type DomainCode =
    | "handle"
    | "exists"
    | "session"
    | "lease"
    | "patch"
    | "base"
    | "clientName"
    | "modelName"
    | "path"
    | "too_large"
    | "upload_limit"
    | "store_full"
    | "id"
    | "title"
    | "statement"
    | "interface"
    | "scope"
    | "check"
    | "parallel"
    | "bundle"
    | "passes_on_base"
    | "fails_on_base"
    | "base_check"
    | "role"
    | "capabilities"
    | "stopped"
    | "state"
    | "conflict"
    | "superseded"
    | "does_not_apply"
    | "public"
    | "guard"
    | "reason"
    | "input"
    | "busy";

/** An error of the domain. The message starts with the code. Only this error reaches a client as a code. */
export class DomainError extends Error {
    constructor(
        readonly code: DomainCode,
        detail?: string,
    ) {
        super(detail ? `${code}: ${detail}` : code);
        this.name = "DomainError";
    }
}
