import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import { DEFAULT_CHECK_CEILINGS, LocalProcessChecker, type CheckCeilings, type SandboxMode } from "./check/localChecker";
import type { Config, Ctx } from "./ctx";
import { createPool } from "./db";
import { LocalGitRepository, PUBLIC_URL, SSH_PATH } from "./git/localRepo";
import { REMOTE_FETCH_INTERVAL_MS } from "./limits";
import { DEFAULT_MAX_FILE_BYTES_CEILING, DEFAULT_MAX_PATCH_BYTES } from "./manifest";
import { PatchStore } from "./patchStore";
import { loadManifestAt } from "./units";

const MIN_SECRET_CHARS = 32;
/** The default of `SWARM_BATCH_MAX_BYTES`: two patches of the default ceiling, 400 MB. */
const DEFAULT_BATCH_MAX_BYTES = 2 * DEFAULT_MAX_PATCH_BYTES;
const DEFAULT_PORT = 8787;
const REMOTE_URL = /^(git@[A-Za-z0-9.-]+:[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.git|ssh:\/\/[A-Za-z0-9.@-]+\/[A-Za-z0-9._/-]+)$/;
const GITHUB_SSH_URL = /^git@github\.com:([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+\.git)$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

/** The repository of the project: a local bare repository, or a remote that the hub reaches over SSH. */
export type RepoConfig =
    | { kind: "local"; path: string }
    | { kind: "remote"; url: string; publicUrl: string; ssh: { keyPath: string; knownHostsPath: string } };

function required(env: NodeJS.ProcessEnv, name: string): string {
    const value = env[name];
    if (value === undefined || value === "") throw new Error(`${name} is required`);
    return value;
}

/** `SWARM_CHECK_SANDBOX`: `docker` (the default) or `none`. Any other value is an error. */
function sandboxMode(env: NodeJS.ProcessEnv): SandboxMode {
    const value = env.SWARM_CHECK_SANDBOX;
    if (value === undefined || value === "") return "docker";
    if (value !== "docker" && value !== "none") throw new Error(`SWARM_CHECK_SANDBOX must be docker or none, got ${value}`);
    return value;
}

/** A positive whole number from the environment, or the default when the variable is not set. */
function positive(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
    const text = env[name];
    if (text === undefined || text === "") return fallback;
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive whole number, got ${text}`);
    return value;
}

/** A positive number (a fraction is allowed) from the environment, or the default when the variable is not set. */
function positiveNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
    const text = env[name];
    if (text === undefined || text === "") return fallback;
    const value = Number(text);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number, got ${text}`);
    return value;
}

/** A file of the configuration: a safe absolute path to a regular file. The message names the variable only. */
function filePath(env: NodeJS.ProcessEnv, name: string): string {
    const value = required(env, name);
    if (!SSH_PATH.test(value)) throw new Error(`${name} must be an absolute path of the characters A-Z a-z 0-9 / . _ -`);
    let stat;
    try {
        stat = statSync(value);
    } catch {
        throw new Error(`${name} must be a regular file that exists`);
    }
    if (!stat.isFile()) throw new Error(`${name} must be a regular file that exists`);
    if (name === "SWARM_GIT_SSH_KEY" && (stat.mode & 0o077) !== 0) {
        throw new Error("SWARM_GIT_SSH_KEY must be readable only by its owner (chmod 600)");
    }
    return value;
}

/** `SWARM_REPO` is a local path, or a remote URL (`git@host:owner/name.git` or `ssh://host/path`). */
function repoConfig(env: NodeJS.ProcessEnv): RepoConfig {
    const value = required(env, "SWARM_REPO");
    if (!value.startsWith("git@") && !value.startsWith("ssh://")) return { kind: "local", path: value };
    if (!REMOTE_URL.test(value)) throw new Error("SWARM_REPO is not a valid remote URL (git@host:owner/name.git or ssh://host/path)");
    const keyPath = filePath(env, "SWARM_GIT_SSH_KEY");
    const knownHostsPath = filePath(env, "SWARM_GIT_KNOWN_HOSTS");
    let publicUrl = env.SWARM_REPO_PUBLIC_URL;
    if (publicUrl === undefined || publicUrl === "") {
        const github = GITHUB_SSH_URL.exec(value);
        if (github === null) throw new Error("SWARM_REPO_PUBLIC_URL is required for this remote");
        publicUrl = `https://github.com/${github[1]}/${github[2]}`;
    }
    if (!PUBLIC_URL.test(publicUrl)) throw new Error("SWARM_REPO_PUBLIC_URL must be an https URL of the characters A-Z a-z 0-9 . - / _");
    return { kind: "remote", url: value, publicUrl, ssh: { keyPath, knownHostsPath } };
}

/** The sandbox mode `none` runs contributor code as the hub user, so it is only for a hub on a loopback address. */
function checkSandboxHost(sandbox: SandboxMode, hubUrl: string): void {
    if (sandbox !== "none") return;
    let host: string;
    try {
        host = new URL(hubUrl).hostname;
    } catch {
        throw new Error("SWARM_HUB_URL must be a URL");
    }
    if (!LOOPBACK_HOSTS.has(host)) throw new Error("SWARM_CHECK_SANDBOX=none is only for a hub on 127.0.0.1");
}

/**
 * Reads the configuration from the environment. A missing or short value throws an error that names
 * the variable. `projectId` is empty here: `buildCtx` reads it from the manifest at the head of `main`.
 */
export function loadConfig(
    env: NodeJS.ProcessEnv,
): Config & { databaseUrl: string; repo: RepoConfig; port: number; sandbox: SandboxMode; checkCeilings: CheckCeilings } {
    const databaseUrl = required(env, "DATABASE_URL");
    const secret = required(env, "SWARM_SECRET");
    if (secret.length < MIN_SECRET_CHARS) throw new Error(`SWARM_SECRET must have at least ${MIN_SECRET_CHARS} characters`);
    const repo = repoConfig(env);
    const portText = env.PORT ?? String(DEFAULT_PORT);
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT must be a port number, got ${portText}`);
    const sandbox = sandboxMode(env);
    const hubUrl = env.SWARM_HUB_URL || `http://127.0.0.1:${port}`;
    checkSandboxHost(sandbox, hubUrl);
    return {
        projectId: "",
        secret,
        leaseTtlS: 900,
        maxPatchBytes: positive(env, "SWARM_MAX_PATCH_BYTES", DEFAULT_MAX_PATCH_BYTES),
        maxFileBytes: positive(env, "SWARM_MAX_FILE_BYTES", DEFAULT_MAX_FILE_BYTES_CEILING),
        maxBatchBytes: positive(env, "SWARM_BATCH_MAX_BYTES", DEFAULT_BATCH_MAX_BYTES),
        maxLeaseUploads: positive(env, "SWARM_LEASE_MAX_UPLOADS", 20),
        maxLeaseUploadBytes: positive(env, "SWARM_LEASE_MAX_UPLOAD_BYTES", 512 * 1024 * 1024),
        maxStoreBytes: positive(env, "SWARM_STORE_MAX_BYTES", 20 * 1024 * 1024 * 1024),
        hubUrl,
        dataDir: path.resolve(env.SWARM_DATA_DIR || "./data"),
        databaseUrl,
        repo,
        port,
        sandbox,
        checkCeilings: {
            memoryMb: positive(env, "SWARM_CHECK_MAX_MEMORY_MB", DEFAULT_CHECK_CEILINGS.memoryMb),
            cpus: positiveNumber(env, "SWARM_CHECK_MAX_CPUS", DEFAULT_CHECK_CEILINGS.cpus),
            pids: positive(env, "SWARM_CHECK_MAX_PIDS", DEFAULT_CHECK_CEILINGS.pids),
            diskMb: positive(env, "SWARM_CHECK_MAX_DISK_MB", DEFAULT_CHECK_CEILINGS.diskMb),
        },
    };
}

/**
 * The id of a hub: a hash of the absolute data directory and the database URL. It is stable for one hub, and it
 * goes into the label `swarm-core.hub` of each check container. The hash keeps a password of the URL out of
 * the label.
 */
export function hubIdOf(dataDir: string, databaseUrl: string): string {
    return createHash("sha256").update(`${path.resolve(dataDir)}\n${databaseUrl}`).digest("hex").slice(0, 16);
}

/**
 * Makes the context of a process. The scratch clone of the repository is `<dataDir>/<scratchName>`:
 * two processes must never use one scratch directory at the same time.
 */
export async function buildCtx(env: NodeJS.ProcessEnv, scratchName: string): Promise<Ctx> {
    const { databaseUrl, repo: repoConfigValue, port: _port, sandbox, checkCeilings, ...config } = loadConfig(env);
    const db = createPool(databaseUrl);
    try {
        const scratch = path.join(config.dataDir, scratchName);
        const repo =
            repoConfigValue.kind === "remote"
                ? new LocalGitRepository(repoConfigValue.url, scratch, {
                      publicUrl: repoConfigValue.publicUrl,
                      ssh: repoConfigValue.ssh,
                      fetchIntervalMs: REMOTE_FETCH_INTERVAL_MS,
                  })
                : new LocalGitRepository(repoConfigValue.path, scratch);
        const ctx: Ctx = {
            db,
            config,
            clock: () => new Date(),
            repo,
            store: new PatchStore(path.join(config.dataDir, "patches"), config.maxPatchBytes),
            checker: new LocalProcessChecker(repo, { sandbox, hubId: hubIdOf(config.dataDir, databaseUrl), ceilings: checkCeilings }),
        };
        ctx.config.projectId = (await loadManifestAt(ctx, await repo.headOfMain())).projectId;
        return ctx;
    } catch (error) {
        await db.end();
        throw error;
    }
}
