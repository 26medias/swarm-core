import { parse } from "smol-toml";
import * as z from "zod/v4";
import { CheckerStopped } from "./check/localChecker";
import type { VerdictRecord } from "./check/verdict";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import { DomainError } from "./errors";
import { record } from "./ledger";
import { parseManifest, type CheckDefinition, type Manifest } from "./manifest";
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

export interface BaseCheck {
    class: "ACCEPTED" | "REJECTED";
    failedTests: string[];
}

export type BaseOutcome =
    | { ok: true; expectedTests: string[]; baseCheck: BaseCheck | null }
    | { ok: false; code: "bundle" | "passes_on_base" | "fails_on_base" | "base_check" };

/**
 * Judges the run of the check of a unit on the base commit (spec 11.3, 11.4 rule 1). `run` is null when
 * the unit has no bundle, and so no run happened. "Under dir" means that a test id starts with the
 * directory of the bundle of the unit. The post of a unit and the check of a submission use this one table.
 */
export function judgeBaseRun(input: {
    unitId: string;
    expectOnBase: "fail" | "pass";
    judgeRoot: string;
    run: VerdictRecord | null;
}): BaseOutcome {
    const { expectOnBase, run } = input;
    if (run === null) {
        return expectOnBase === "fail"
            ? { ok: false, code: "bundle" }
            : { ok: true, expectedTests: [], baseCheck: null };
    }
    const dir = `${input.judgeRoot}/units/${input.unitId}/`;
    const expectedTests = run.tests.filter((x) => x.id.startsWith(dir)).map((x) => x.id);
    const failedTests = run.tests.filter((x) => x.outcome === "failed" && x.id.startsWith(dir)).map((x) => x.id);
    if (run.class === "FAULT") return { ok: false, code: "base_check" };
    const testFailed = run.class === "REJECTED" && run.reason === "test_failed";
    if (expectOnBase === "fail") {
        if (run.class === "ACCEPTED") return { ok: false, code: "passes_on_base" };
        if (!testFailed || failedTests.length === 0) return { ok: false, code: "base_check" };
    } else if (run.class === "REJECTED") {
        return { ok: false, code: testFailed ? "fails_on_base" : "base_check" };
    }
    if (expectedTests.length === 0) return { ok: false, code: "bundle" };
    return { ok: true, expectedTests, baseCheck: { class: run.class, failedTests } };
}

/**
 * Runs the check of the unit on the base commit with the bundle, and judges the run with `judgeBaseRun`.
 * Throws `DomainError` with the code of a refusal. An exception of the checker counts as a `FAULT`, except
 * `CheckerStopped`: the hub stops, and the error goes to the caller.
 */
export async function checkOnBase(
    ctx: Ctx,
    input: {
        unitId: string;
        expectOnBase: "fail" | "pass";
        check: CheckDefinition;
        base: string;
        bundle: Buffer | null;
        judgeRoot: string;
    },
): Promise<{ expectedTests: string[]; baseCheck: BaseCheck | null }> {
    let run: VerdictRecord | null = null;
    if (input.bundle !== null) {
        try {
            const built = await ctx.repo.buildCommit(input.base, [input.bundle], `bundle of ${input.unitId}`);
            run = built.ok
                ? await ctx.checker.checkCommit({ commit: built.commit, check: input.check })
                : { class: "FAULT", failures: [], tests: [], logTail: "", runner: "units", durationMs: 0 };
        } catch (error) {
            if (error instanceof CheckerStopped) throw error;
            run = { class: "FAULT", failures: [], tests: [], logTail: "", runner: "units", durationMs: 0 };
        }
    }
    const outcome = judgeBaseRun({
        unitId: input.unitId,
        expectOnBase: input.expectOnBase,
        judgeRoot: input.judgeRoot,
        run,
    });
    if (!outcome.ok) throw new DomainError(outcome.code);
    return { expectedTests: outcome.expectedTests, baseCheck: outcome.baseCheck };
}

/**
 * Posts a unit. The bundle (the acceptance tests of the unit) becomes one patch in the patch store.
 * The bundle does not go to `main`: a later lease merges it with the patch of the agent.
 * Before it records the unit, the hub runs the check of the unit on the head of main with the bundle
 * (no transaction is open during the run), and refuses a unit whose check does not behave as `expectOnBase`.
 */
export async function postUnit(
    ctx: Ctx,
    actor: string,
    spec: UnitSpec,
    bundleFiles: { name: string; content: Buffer }[],
): Promise<{ unit: string; bundleSha256: string | null; expectedTests: string[] }> {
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

    let patch: Buffer | null = null;
    if (bundleFiles.length > 0) {
        const dir = `${manifest.judgeRoot}/units/${spec.id}/`;
        try {
            patch = await ctx.repo.makeAddPatch(
                head,
                bundleFiles.map((file) => ({ path: dir + file.name, content: file.content })),
            );
        } catch (error) {
            if (error instanceof DomainError && error.code === "exists") {
                throw new DomainError("bundle", "the bundle changes an existing file");
            }
            throw error;
        }
        const built = await ctx.repo.buildCommit(head, [patch], `bundle of ${spec.id}`);
        if (!built.ok) throw new DomainError("bundle", "the bundle patch does not apply");
        const changes = await ctx.repo.diffPaths(head, built.commit);
        const bad = changes.find((c) => c.status !== "A" || !c.path.startsWith(dir));
        if (bad || changes.length !== bundleFiles.length) {
            throw new DomainError("bundle", `the bundle changes ${bad ? bad.path : "an unexpected set of files"}`);
        }
    }

    const check = manifest.checks[spec.check];
    const base = await checkOnBase(ctx, {
        unitId: spec.id,
        expectOnBase: spec.expectOnBase,
        check,
        base: head,
        bundle: patch,
        judgeRoot: manifest.judgeRoot,
    });
    const bundleSha256 = patch === null ? null : await ctx.store.put(patch);

    try {
        await withTx(ctx.db, async (tx) => {
            await record(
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
                        expectedTests: base.expectedTests,
                        expectOnBase: spec.expectOnBase,
                        level: spec.level,
                        parallel: spec.parallel,
                        deps: spec.deps,
                        timeCapS: spec.timeCapS,
                        price: PRICE[spec.level],
                    },
                },
                ctx.clock(),
            );
            if (base.baseCheck !== null && bundleSha256 !== null) {
                await record(
                    tx,
                    ctx.config.projectId,
                    actor,
                    {
                        type: "bundle.base_checked",
                        subject: spec.id,
                        data: {
                            baseCommit: head,
                            bundleSha256,
                            class: base.baseCheck.class,
                            failedTests: base.baseCheck.failedTests,
                        },
                    },
                    ctx.clock(),
                );
            }
        });
    } catch (error) {
        if ((error as { code?: string }).code === PG_UNIQUE_VIOLATION) throw new DomainError("exists", spec.id);
        throw error;
    }
    return { unit: spec.id, bundleSha256, expectedTests: base.expectedTests };
}
