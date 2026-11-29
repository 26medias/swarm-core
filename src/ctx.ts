import type pg from "pg";
import type { RepositoryBackend } from "./git/repository";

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
    hooks?: { beforeGrant?: () => Promise<void> };
}
// Task 5 adds store, Task 8 adds checker.
