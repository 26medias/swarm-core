export interface ChangedPath {
    path: string;
    status: "A" | "M" | "D";
    mode: string;
    size: number;
    binary: boolean;
}

/**
 * A patch is the bytes, or the path of a file that holds them (for example a file of the patch store). A path keeps a
 * large patch out of the memory of the hub: Git reads the file.
 */
export type PatchInput = Buffer | { path: string };

export interface BuildOptions {
    /**
     * The largest file that the manifest allows (see `maxApplyFileBytes`). Each `git apply` of a patch runs with limits
     * for the address space and the file size that follow from it. Default: the ceiling of the hub (200 MB).
     */
    maxFileBytes?: number;
}

/**
 * `tooLarge` is true when the apply stopped at a limit of the process (memory or file size), not at a conflict.
 * `fault` is true when the hub could not do the work (a full disk, no memory): it is not the fault of the patch.
 */
export type BuildResult = { ok: true; commit: string } | { ok: false; failedIndex: number; tooLarge?: boolean; fault?: boolean };

export type ChainResult =
    | { ok: true; commits: string[] }
    | { ok: false; failedItem: number; failedPatch: number; tooLarge?: boolean; fault?: boolean };

export interface RepositoryBackend {
    cloneUrl(): string;
    headOfMain(): Promise<string>;
    readFile(commit: string, path: string): Promise<Buffer | null>;
    buildCommit(base: string, patches: PatchInput[], message: string, options?: BuildOptions): Promise<BuildResult>;
    buildChain(base: string, items: { patches: PatchInput[]; message: string }[], options?: BuildOptions): Promise<ChainResult>;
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
