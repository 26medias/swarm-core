import type pg from "pg";
import type { RepositoryBackend } from "./git/repository";
import type { PatchStore } from "./patchStore";

export interface Config {
    projectId: string;
    secret: string;
    leaseTtlS: number; // default 900
    maxPatchBytes: number; // default 1048576
    hubUrl: string;
    dataDir: string;
}

export interface Ctx {
    db: pg.Pool;
    config: Config;
    clock: () => Date;
    repo: RepositoryBackend;
    store: PatchStore;
    hooks?: { beforeGrant?: () => Promise<void> };
}
// Task 8 adds checker.
