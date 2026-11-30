import type pg from "pg";
import type { CheckerBackend } from "./check/checker";
import type { RepositoryBackend } from "./git/repository";
import type { PatchStore } from "./patchStore";

export interface Config {
    projectId: string;
    secret: string;
    leaseTtlS: number; // default 900
    maxPatchBytes: number; // default 209715200 (200 MB): the ceiling of the hub for `[limits] max_patch_bytes` of a manifest
    maxFileBytes: number; // default 209715200 (200 MB): the ceiling of the hub for `max_file_bytes` of a manifest (text and binary)
    maxBatchBytes: number; // default 419430400 (400 MB): the most patch bytes of one batch of the lander (one member at least)
    maxLeaseUploads: number; // default 20: the most blobs that one lease can upload
    maxLeaseUploadBytes: number; // default 536870912 (512 MB): the most bytes that one lease can upload
    maxStoreBytes: number; // default 21474836480 (20 GB): the most bytes of all uploaded blobs in the store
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
