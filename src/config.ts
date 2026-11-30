import { createHash } from "node:crypto";
import path from "node:path";
import { LocalProcessChecker, type SandboxMode } from "./check/localChecker";
import type { Config, Ctx } from "./ctx";
import { createPool } from "./db";
import { LocalGitRepository } from "./git/localRepo";
import { PatchStore } from "./patchStore";
import { loadManifestAt } from "./units";

const MIN_SECRET_CHARS = 32;
const DEFAULT_PORT = 8787;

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

/**
 * Reads the configuration from the environment. A missing or short value throws an error that names
 * the variable. `projectId` is empty here: `buildCtx` reads it from the manifest at the head of `main`.
 */
export function loadConfig(env: NodeJS.ProcessEnv): Config & { databaseUrl: string; repoBarePath: string; port: number; sandbox: SandboxMode } {
    const databaseUrl = required(env, "DATABASE_URL");
    const secret = required(env, "SWARM_SECRET");
    if (secret.length < MIN_SECRET_CHARS) throw new Error(`SWARM_SECRET must have at least ${MIN_SECRET_CHARS} characters`);
    const repoBarePath = required(env, "SWARM_REPO");
    const portText = env.PORT ?? String(DEFAULT_PORT);
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT must be a port number, got ${portText}`);
    const sandbox = sandboxMode(env);
    return {
        projectId: "",
        secret,
        leaseTtlS: 900,
        maxPatchBytes: 1048576,
        maxLeaseUploads: positive(env, "SWARM_LEASE_MAX_UPLOADS", 20),
        maxLeaseUploadBytes: positive(env, "SWARM_LEASE_MAX_UPLOAD_BYTES", 8 * 1024 * 1024),
        maxStoreBytes: positive(env, "SWARM_STORE_MAX_BYTES", 1024 * 1024 * 1024),
        hubUrl: env.SWARM_HUB_URL || `http://127.0.0.1:${port}`,
        dataDir: path.resolve(env.SWARM_DATA_DIR || "./data"),
        databaseUrl,
        repoBarePath,
        port,
        sandbox,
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
    const { databaseUrl, repoBarePath, port: _port, sandbox, ...config } = loadConfig(env);
    const db = createPool(databaseUrl);
    try {
        const repo = new LocalGitRepository(repoBarePath, path.join(config.dataDir, scratchName));
        const ctx: Ctx = {
            db,
            config,
            clock: () => new Date(),
            repo,
            store: new PatchStore(path.join(config.dataDir, "patches"), config.maxPatchBytes),
            checker: new LocalProcessChecker(repo, { sandbox, hubId: hubIdOf(config.dataDir, databaseUrl) }),
        };
        ctx.config.projectId = (await loadManifestAt(ctx, await repo.headOfMain())).projectId;
        return ctx;
    } catch (error) {
        await db.end();
        throw error;
    }
}
