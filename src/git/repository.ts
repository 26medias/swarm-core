export interface ChangedPath {
    path: string;
    status: "A" | "M" | "D";
    mode: string;
    size: number;
    binary: boolean;
}

export type BuildResult = { ok: true; commit: string } | { ok: false; failedIndex: number };

export interface RepositoryBackend {
    cloneUrl(): string;
    headOfMain(): Promise<string>;
    readFile(commit: string, path: string): Promise<Buffer | null>;
    buildCommit(base: string, patches: Buffer[], message: string): Promise<BuildResult>;
    makeAddPatch(base: string, files: { path: string; content: Buffer }[]): Promise<Buffer>;
    diffPaths(base: string, commit: string): Promise<ChangedPath[]>;
    materialize(commit: string, dir: string): Promise<void>;
    pushStaging(commit: string): Promise<void>;
    fastForwardMain(commit: string): Promise<{ ok: true } | { ok: false; reason: "not_fast_forward" }>;
    trailersSince(commit: string): Promise<{ commit: string; trailers: Record<string, string> }[]>;
}
