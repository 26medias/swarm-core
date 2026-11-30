import { parse } from "smol-toml";
import * as z from "zod/v4";
import { normalizePrefix } from "./scope";

/** A named check. `image` is the container image that runs `command` in the `docker` sandbox mode. */
export interface CheckDefinition { id: string; image: string; command: string[]; timeoutS: number }

/** A path prefix whose files may have only the listed types (file name endings, for example ".json"). */
export interface ContainedPath { prefix: string; types: string[] }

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
        })),
    }),
    checks: z.record(z.string().min(1), z.strictObject({
        image: z.string().min(1),
        command: z.array(z.string()).min(1),
        timeout_s: z.number().int().positive(),
    })),
    regression: z.strictObject({ check: z.string().min(1) }),
});

/** Parse the text of `swarm/project.toml`. Throws an Error whose message names the bad field. */
export function parseManifest(tomlText: string): Manifest {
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
    const checks: Record<string, CheckDefinition> = {};
    for (const [id, c] of Object.entries(d.checks)) {
        checks[id] = { id, image: c.image, command: c.command, timeoutS: c.timeout_s };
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
        contained: d.paths.contained.map((c) => ({ prefix: c.prefix, types: c.types })),
        checks,
        regressionCheck: d.regression.check,
    };
}
