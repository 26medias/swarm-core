import type pg from "pg";
import type { CheckerBackend } from "./check/checker";
import type { RepositoryBackend } from "./git/repository";
import type { PatchStore } from "./patchStore";

export interface Config {
    projectId: string;
    secret: string;
    leaseTtlS: number; // default 900
    maxPatchBytes: number; // default 1048576
    maxLeaseUploads: number; // default 20: the most blobs that one lease can upload
    maxLeaseUploadBytes: number; // default 8388608 (8 MB): the most bytes that one lease can upload
    maxStoreBytes: number; // default 1073741824 (1 GB): the most bytes of all uploaded blobs in the store
    hubUrl: string;
    dataDir: string;
}

export interface Ctx {
    db: pg.Pool;
    config: Config;
    clock: () => Date;
    repo: RepositoryBackend;
    store: PatchStore;
    checker: CheckerBackend;
    hooks?: { beforeGrant?: () => Promise<void> };
}
