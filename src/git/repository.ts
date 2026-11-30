export interface ChangedPath {
    path: string;
    status: "A" | "M" | "D";
    mode: string;
    size: number;
    binary: boolean;
}

export type BuildResult = { ok: true; commit: string } | { ok: false; failedIndex: number };

export type ChainResult = { ok: true; commits: string[] } | { ok: false; failedItem: number; failedPatch: number };

export interface RepositoryBackend {
    cloneUrl(): string;
    headOfMain(): Promise<string>;
    readFile(commit: string, path: string): Promise<Buffer | null>;
    buildCommit(base: string, patches: Buffer[], message: string): Promise<BuildResult>;
    buildChain(base: string, items: { patches: Buffer[]; message: string }[]): Promise<ChainResult>;
    makeRevertPatch(commit: string): Promise<Buffer>;
    makeAddPatch(base: string, files: { path: string; content: Buffer }[]): Promise<Buffer>;
    diffPaths(base: string, commit: string): Promise<ChangedPath[]>;
    materialize(commit: string, dir: string): Promise<void>;
    pushStaging(commit: string): Promise<void>;
    fastForwardMain(commit: string): Promise<{ ok: true } | { ok: false; reason: "not_fast_forward" }>;
    trailersSince(commit: string): Promise<{ commit: string; trailers: Record<string, string> }[]>;
    /** True when `commit` is the head of main or an ancestor of it. False for a commit that the clone does not have. */
    isOnMain(commit: string): Promise<boolean>;
}
