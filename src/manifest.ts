import { parse } from "smol-toml";
import * as z from "zod/v4";
import { normalizePrefix } from "./scope";

/** The default of `[limits] max_file_bytes`: the largest text file of a patch (5 MB). */
export const DEFAULT_MAX_FILE_BYTES = 5242880;
/** The default of `[limits] max_patch_bytes`, and the default ceiling of the hub (`SWARM_MAX_PATCH_BYTES`): 200 MB. */
export const DEFAULT_MAX_PATCH_BYTES = 209715200;
/** The default of `max_file_bytes` of a contained entry: the largest binary file of a patch (50 MB). */
export const DEFAULT_BINARY_MAX_FILE_BYTES = 52428800;

/** The resources of a check container. A check that gives no value gets these. */
export interface CheckResources {
    /** The memory limit of the container, in MB. */
    memoryMb: number;
    /** The CPU limit of the container (`docker run --cpus`). */
    cpus: number;
    /** The most processes of the container. */
    pids: number;
    /** The most that `/work` can grow during the run, in MB. */
    diskMb: number;
}

export const DEFAULT_CHECK_RESOURCES: CheckResources = { memoryMb: 4096, cpus: 4, pids: 512, diskMb: 4096 };

/**
 * A named check. `image` is the container image that runs `command` in the `docker` sandbox mode. The resources
 * are the values of the manifest (`parseManifest` always fills them). A definition with no resource gets the defaults.
 */
export interface CheckDefinition extends Partial<CheckResources> { id: string; image: string; command: string[]; timeoutS: number }

/**
 * A path prefix whose files may have only the listed types (file name endings, for example ".json"). With `binary`
 * a patch can add, change, and delete binary files of these types here, each of `maxFileBytes` bytes at most.
 */
export interface ContainedPath { prefix: string; types: string[]; binary: boolean; maxFileBytes: number }

/** The size limits of a patch. `maxPatchBytes` is never above the ceiling of the hub. */
export interface ManifestLimits { maxFileBytes: number; maxPatchBytes: number }

export interface Manifest {
    projectId: string;
    mainBranch: string;
    public: boolean;
    judgeRoot: string;
    forbidden: string[];
    forbiddenNames: string[];
    judge: string[];
    protectedPaths: string[];
    contained: ContainedPath[];
    limits: ManifestLimits;
    checks: Record<string, CheckDefinition>;
    regressionCheck: string;
}

const prefixList = z.array(z.string().superRefine((p, ctx) => {
    try {
        normalizePrefix(p);
    } catch (e) {
        ctx.addIssue({ code: "custom", message: (e as Error).message });
    }
}));

/** A name has 1 to 100 characters, no "/", no NUL, and is not "." or "..". */
const forbiddenName = z.string().min(1).max(100).superRefine((n, ctx) => {
    if (n.includes("/") || n.includes("\0") || n === "." || n === "..") {
        ctx.addIssue({ code: "custom", message: `bad name ${JSON.stringify(n)}` });
    }
});

const positiveInt = z.number().int().positive();

const fileType = z.string().regex(/^\.[A-Za-z0-9][A-Za-z0-9._-]*$/, "a type looks like \".json\"");

const schema = z.strictObject({
    project: z.strictObject({
        id: z.string().min(1),
        main_branch: z.string().min(1),
        public: z.boolean(),
        judge_root: z.string().min(1),
    }),
    paths: z.strictObject({
        forbidden: prefixList,
        forbidden_names: z.array(forbiddenName),
        judge: prefixList,
        protected: prefixList,
        contained: z.array(z.strictObject({
            prefix: z.string().superRefine((p, ctx) => {
                try {
                    normalizePrefix(p);
                } catch (e) {
                    ctx.addIssue({ code: "custom", message: (e as Error).message });
                }
            }),
            types: z.array(fileType).min(1),
            binary: z.boolean().optional(),
            max_file_bytes: positiveInt.optional(),
        })),
    }),
    limits: z.strictObject({
        max_file_bytes: positiveInt.optional(),
        max_patch_bytes: positiveInt.optional(),
    }).optional(),
    checks: z.record(z.string().min(1), z.strictObject({
        image: z.string().min(1),
        command: z.array(z.string()).min(1),
        timeout_s: z.number().int().positive(),
        memory_mb: positiveInt.optional(),
        cpus: z.number().positive().optional(),
        pids: positiveInt.optional(),
        disk_mb: positiveInt.optional(),
    })),
    regression: z.strictObject({ check: z.string().min(1) }),
});

/**
 * Parse the text of `swarm/project.toml`. Throws an Error whose message names the bad field.
 * `opts.maxPatchBytes` is the ceiling of the hub (default: 200 MB). A `[limits] max_patch_bytes` above it is an
 * error. A manifest with no value gets the ceiling when the ceiling is below the default.
 */
export function parseManifest(tomlText: string, opts: { maxPatchBytes?: number } = {}): Manifest {
    let raw: unknown;
    try {
        raw = parse(tomlText);
    } catch (e) {
        throw new Error(`manifest: not valid TOML: ${(e as Error).message}`);
    }
    const result = schema.safeParse(raw);
    if (!result.success) {
        const issue = result.error.issues[0];
        throw new Error(`manifest: ${issue.path.join(".") || "(root)"}: ${issue.message}`);
    }
    const d = result.data;
    if (!Object.hasOwn(d.checks, d.regression.check)) {
        throw new Error(`manifest: regression.check: no check named ${JSON.stringify(d.regression.check)}`);
    }
    const ceiling = opts.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES;
    if (d.limits?.max_patch_bytes !== undefined && d.limits.max_patch_bytes > ceiling) {
        throw new Error(`manifest: limits.max_patch_bytes: ${d.limits.max_patch_bytes} is above the limit of the hub, ${ceiling}`);
    }
    const checks: Record<string, CheckDefinition> = {};
    for (const [id, c] of Object.entries(d.checks)) {
        checks[id] = {
            id,
            image: c.image,
            command: c.command,
            timeoutS: c.timeout_s,
            memoryMb: c.memory_mb ?? DEFAULT_CHECK_RESOURCES.memoryMb,
            cpus: c.cpus ?? DEFAULT_CHECK_RESOURCES.cpus,
            pids: c.pids ?? DEFAULT_CHECK_RESOURCES.pids,
            diskMb: c.disk_mb ?? DEFAULT_CHECK_RESOURCES.diskMb,
        };
    }
    return {
        projectId: d.project.id,
        mainBranch: d.project.main_branch,
        public: d.project.public,
        judgeRoot: d.project.judge_root,
        forbidden: d.paths.forbidden,
        forbiddenNames: d.paths.forbidden_names,
        judge: d.paths.judge,
        protectedPaths: d.paths.protected,
        contained: d.paths.contained.map((c) => ({
            prefix: c.prefix,
            types: c.types,
            binary: c.binary ?? false,
            maxFileBytes: c.max_file_bytes ?? DEFAULT_BINARY_MAX_FILE_BYTES,
        })),
        limits: {
            maxFileBytes: d.limits?.max_file_bytes ?? DEFAULT_MAX_FILE_BYTES,
            maxPatchBytes: d.limits?.max_patch_bytes ?? Math.min(DEFAULT_MAX_PATCH_BYTES, ceiling),
        },
        checks,
        regressionCheck: d.regression.check,
    };
}
