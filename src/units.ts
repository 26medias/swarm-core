import { parse } from "smol-toml";
import * as z from "zod/v4";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import { DomainError } from "./errors";
import { record } from "./ledger";
import { parseManifest, type Manifest } from "./manifest";
import { normalizePrefix, scopesOverlap } from "./scope";

const PG_UNIQUE_VIOLATION = "23505";
export const UNIT_ID = /^U-[a-z0-9]+-\d{4}$/;
const BUNDLE_FILE = /^[A-Za-z0-9._-]{1,100}$/;
const PRICE = { warmup: 10, solid: 30, hard: 100, open: 300 } as const;

export interface UnitSpec {
    id: string;
    kind: "build";
    title: string;
    statement: string;
    interface: string;
    area: string;
    scopeWrite: string[];
    check: string;
    expectOnBase: "fail" | "pass";
    level: "warmup" | "solid" | "hard" | "open";
    parallel: number;
    deps: string[];
    timeCapS: number;
}

const unitSchema = z.strictObject({
    id: z.string(),
    kind: z.literal("build"),
    title: z.string(),
    statement: z.string(),
    interface: z.string(),
    area: z.string(),
    scope_write: z.array(z.string()),
    check: z.string(),
    expect_on_base: z.enum(["fail", "pass"]),
    level: z.enum(["warmup", "solid", "hard", "open"]),
    parallel: z.number().int(),
    deps: z.array(z.string()),
    time_cap_s: z.number().int().positive(),
});

/** Parse the text of a `unit.toml`. Throws an Error whose message names the bad field. */
export function parseUnitToml(tomlText: string): UnitSpec {
    let raw: unknown;
    try {
        raw = parse(tomlText);
    } catch (e) {
        throw new Error(`unit: not valid TOML: ${(e as Error).message}`);
    }
    const result = unitSchema.safeParse(raw);
    if (!result.success) {
        const issue = result.error.issues[0];
        throw new Error(`unit: ${issue.path.join(".") || "(root)"}: ${issue.message}`);
    }
    const d = result.data;
    return {
        id: d.id,
        kind: d.kind,
        title: d.title,
        statement: d.statement,
        interface: d.interface,
        area: d.area,
        scopeWrite: d.scope_write,
        check: d.check,
        expectOnBase: d.expect_on_base,
        level: d.level,
        parallel: d.parallel,
        deps: d.deps,
        timeCapS: d.time_cap_s,
    };
}

/** Reads and parses `swarm/project.toml` at the commit. */
export async function loadManifestAt(ctx: Ctx, commit: string): Promise<Manifest> {
    const text = await ctx.repo.readFile(commit, "swarm/project.toml");
    if (text === null) throw new Error(`manifest: swarm/project.toml is not in commit ${commit}`);
    return parseManifest(text.toString("utf8"));
}

/** Checks the unit against the rules of spec 7.3 and 14.2. Returns the normalized scope. */
function validate(spec: UnitSpec, manifest: Manifest): string[] {
    if (!UNIT_ID.test(spec.id)) throw new DomainError("id", spec.id);
    if (spec.title.trim() === "") throw new DomainError("title");
    if (spec.statement.trim() === "") throw new DomainError("statement");
    if (spec.interface.trim() === "") throw new DomainError("interface");
    if (spec.scopeWrite.length === 0) throw new DomainError("scope", "the scope is empty");
    const scope = spec.scopeWrite.map(normalizePrefix);
    if (scopesOverlap(scope, [...manifest.judge, ...manifest.forbidden])) {
        throw new DomainError("scope", "the scope overlaps a judge path or a forbidden path");
    }
    if (!Object.hasOwn(manifest.checks, spec.check)) throw new DomainError("check", spec.check);
    if (spec.parallel !== 1) throw new DomainError("parallel", "this plan allows 1");
    return scope;
}

/**
 * Posts a unit. The bundle (the acceptance tests of the unit) becomes one patch in the patch store.
 * The bundle does not go to `main`: a later lease merges it with the patch of the agent.
 */
export async function postUnit(
    ctx: Ctx,
    actor: string,
    spec: UnitSpec,
    bundleFiles: { name: string; content: Buffer }[],
): Promise<{ unit: string; bundleSha256: string | null }> {
    const head = await ctx.repo.headOfMain();
    const manifest = await loadManifestAt(ctx, head);
    const scope = validate(spec, manifest);
    for (const file of bundleFiles) {
        if (!BUNDLE_FILE.test(file.name) || file.name === "." || file.name === "..") {
            throw new DomainError("bundle", `bad file name ${JSON.stringify(file.name)}`);
        }
    }
    const taken = await ctx.db.query("SELECT 1 FROM units WHERE id = $1", [spec.id]);
    if (taken.rowCount) throw new DomainError("exists", spec.id);

    let bundleSha256: string | null = null;
    if (bundleFiles.length > 0) {
        const dir = `${manifest.judgeRoot}/units/${spec.id}/`;
        const patch = await ctx.repo.makeAddPatch(
            head,
            bundleFiles.map((file) => ({ path: dir + file.name, content: file.content })),
        );
        const built = await ctx.repo.buildCommit(head, [patch], `bundle of ${spec.id}`);
        if (!built.ok) throw new DomainError("bundle", "the bundle patch does not apply");
        const changes = await ctx.repo.diffPaths(head, built.commit);
        const bad = changes.find((c) => c.status !== "A" || !c.path.startsWith(dir));
        if (bad || changes.length !== bundleFiles.length) {
            throw new DomainError("bundle", `the bundle changes ${bad ? bad.path : "an unexpected set of files"}`);
        }
        bundleSha256 = await ctx.store.put(patch);
    }

    try {
        await withTx(ctx.db, (tx) =>
            record(
                tx,
                ctx.config.projectId,
                actor,
                {
                    type: "unit.posted",
                    subject: spec.id,
                    data: {
                        kind: spec.kind,
                        title: spec.title,
                        statement: spec.statement,
                        interface: spec.interface,
                        area: spec.area,
                        scopeWrite: scope,
                        check: spec.check,
                        bundleSha256,
                        expectOnBase: spec.expectOnBase,
                        level: spec.level,
                        parallel: spec.parallel,
                        deps: spec.deps,
                        timeCapS: spec.timeCapS,
                        price: PRICE[spec.level],
                    },
                },
                ctx.clock(),
            ),
        );
    } catch (error) {
        if ((error as { code?: string }).code === PG_UNIQUE_VIOLATION) throw new DomainError("exists", spec.id);
        throw error;
    }
    return { unit: spec.id, bundleSha256 };
}
