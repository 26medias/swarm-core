import { parse } from "smol-toml";
import * as z from "zod/v4";
import { normalizePrefix } from "./scope";

/** A named check. `image` is the container image that runs `command` in the `docker` sandbox mode. */
export interface CheckDefinition { id: string; image: string; command: string[]; timeoutS: number }

export interface Manifest {
    projectId: string;
    mainBranch: string;
    public: boolean;
    judgeRoot: string;
    forbidden: string[];
    judge: string[];
    protectedPaths: string[];
    contained: string[];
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

const schema = z.strictObject({
    project: z.strictObject({
        id: z.string().min(1),
        main_branch: z.string().min(1),
        public: z.boolean(),
        judge_root: z.string().min(1),
    }),
    paths: z.strictObject({
        forbidden: prefixList,
        judge: prefixList,
        protected: prefixList,
        contained: prefixList,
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
        judge: d.paths.judge,
        protectedPaths: d.paths.protected,
        contained: d.paths.contained,
        checks,
        regressionCheck: d.regression.check,
    };
}
