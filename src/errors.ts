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
    | "role"
    | "capabilities";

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
