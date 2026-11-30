import { parse } from "smol-toml";
import * as z from "zod/v4";
import { CheckerStopped } from "./check/localChecker";
import type { VerdictRecord } from "./check/verdict";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import { DomainError } from "./errors";
import type { RepositoryBackend } from "./git/repository";
import { record } from "./ledger";
import { maxApplyFileBytes, parseManifest, type CheckDefinition, type Manifest, type ManifestCeilings } from "./manifest";
import { normalizePrefix, scopesOverlap } from "./scope";
import { lockProject } from "./stops";

/** The actor of the hub CLI. The CLI runs on the hub machine with the database URL, so it acts as the owner. */
export const OWNER_CLI_ACTOR = "owner-cli";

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

/** The most manifests that the cache keeps for one repository instance. */
const MANIFEST_CACHE_MAX = 64;

/**
 * The parsed manifests by repository instance and then by commit. The content of a commit never changes, so an entry
 * never goes stale. A caller gets a copy (`structuredClone`) and cannot change the cache. The cache saves a read in the
 * Git queue, which a remote repository can make slow (the desk reads the manifest of a lease base under the project lock).
 */
const manifestCache = new WeakMap<RepositoryBackend, Map<string, Manifest>>();

/** The ceilings of the hub for the values of a manifest. */
export function manifestCeilings(ctx: Ctx): ManifestCeilings {
    return { maxPatchBytes: ctx.config.maxPatchBytes, maxFileBytes: ctx.config.maxFileBytes };
}

/** Reads and parses `swarm/project.toml` at the commit. */
export async function loadManifestAt(ctx: Ctx, commit: string): Promise<Manifest> {
    let cache = manifestCache.get(ctx.repo);
    if (cache === undefined) {
        cache = new Map();
        manifestCache.set(ctx.repo, cache);
    }
    const cached = cache.get(commit);
    if (cached !== undefined) return structuredClone(cached);
    const text = await ctx.repo.readFile(commit, "swarm/project.toml");
    if (text === null) throw new Error(`manifest: swarm/project.toml is not in commit ${commit}`);
    const manifest = parseManifest(text.toString("utf8"), manifestCeilings(ctx));
    // A value above a ceiling of the hub is cut, and the log says so (one line for each commit: the cache holds it).
    if (manifest.cuts.length > 0) {
        process.stderr.write(`manifest at ${commit}: ${manifest.cuts.join(", ")} cut to the ceilings of the hub\n`);
    }
    for (const warning of manifest.warnings) process.stderr.write(`manifest at ${commit}: warning: ${warning}\n`);
    cache.set(commit, structuredClone(manifest));
    // A Map keeps the order of insertion, so the first key is the oldest entry.
    if (cache.size > MANIFEST_CACHE_MAX) cache.delete(cache.keys().next().value as string);
    return manifest;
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
    if (run.class === "FAULT" || run.class === "INCONCLUSIVE") return { ok: false, code: "base_check" };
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
        manifest: Manifest;
    },
): Promise<{ expectedTests: string[]; baseCheck: BaseCheck | null }> {
    let run: VerdictRecord | null = null;
    if (input.bundle !== null) {
        try {
            const built = await ctx.repo.buildCommit(input.base, [input.bundle], `bundle of ${input.unitId}`, {
                maxFileBytes: maxApplyFileBytes(input.manifest),
            });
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

function checkBundleNames(bundleFiles: { name: string; content: Buffer }[]): void {
    for (const file of bundleFiles) {
        if (!BUNDLE_FILE.test(file.name) || file.name === "." || file.name === "..") {
            throw new DomainError("bundle", `bad file name ${JSON.stringify(file.name)}`);
        }
    }
}

/**
 * Makes the bundle patch of a unit: the files go under `<judge root>/units/<unit id>/`. Returns null when
 * there are no files. Throws `DomainError("bundle")` when the patch does not apply on `head` or changes
 * anything but the new files.
 */
async function makeBundlePatch(
    ctx: Ctx,
    head: string,
    manifest: Manifest,
    unitId: string,
    bundleFiles: { name: string; content: Buffer }[],
): Promise<Buffer | null> {
    if (bundleFiles.length === 0) return null;
    const dir = `${manifest.judgeRoot}/units/${unitId}/`;
    let patch: Buffer;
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
    const built = await ctx.repo.buildCommit(head, [patch], `bundle of ${unitId}`, { maxFileBytes: maxApplyFileBytes(manifest) });
    if (!built.ok) throw new DomainError("bundle", "the bundle patch does not apply");
    const changes = await ctx.repo.diffPaths(head, built.commit);
    const bad = changes.find((c) => c.status !== "A" || !c.path.startsWith(dir));
    if (bad || changes.length !== bundleFiles.length) {
        throw new DomainError("bundle", `the bundle changes ${bad ? bad.path : "an unexpected set of files"}`);
    }
    return patch;
}

/**
 * Throws DomainError("role") unless the actor is the hub CLI, or an account with the role `planner` or `owner`.
 * The tool list guards the MCP tools too, but the domain function does not trust its caller.
 */
async function requirePlanner(ctx: Ctx, actor: string): Promise<void> {
    if (actor === OWNER_CLI_ACTOR) return;
    const found = await ctx.db.query("SELECT role FROM accounts WHERE id = $1", [actor]);
    if (!found.rowCount || !["planner", "owner"].includes(found.rows[0].role)) {
        throw new DomainError("role", "the role of the account cannot post or update units");
    }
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
    await requirePlanner(ctx, actor);
    const head = await ctx.repo.headOfMain();
    const manifest = await loadManifestAt(ctx, head);
    const scope = validate(spec, manifest);
    checkBundleNames(bundleFiles);
    const taken = await ctx.db.query("SELECT 1 FROM units WHERE id = $1", [spec.id]);
    if (taken.rowCount) throw new DomainError("exists", spec.id);

    const patch = await makeBundlePatch(ctx, head, manifest, spec.id, bundleFiles);

    const check = manifest.checks[spec.check];
    const base = await checkOnBase(ctx, {
        unitId: spec.id,
        expectOnBase: spec.expectOnBase,
        check,
        base: head,
        bundle: patch,
        judgeRoot: manifest.judgeRoot,
        manifest,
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

const CHANGEABLE = [
    "title",
    "statement",
    "interface",
    "area",
    "scopeWrite",
    "check",
    "expectOnBase",
    "level",
    "parallel",
    "deps",
    "timeCapS",
] as const;

const UPDATABLE_STOPS: readonly string[] = ["paused", "blocked"];

/**
 * Changes a unit that has the stop `paused` or `blocked` (else DomainError("state")): then no lease and no
 * submission is live, so no agent works under the old terms. It merges the changes, runs the checks of
 * `postUnit`, makes a new bundle patch when `bundleFiles` is given (else it keeps the old one), runs the check
 * of the unit on the head of `main`, and records `unit.updated` and `bundle.base_checked`. No check runs inside
 * a transaction. The transaction reads the stop again under the project lock. It also reads the version of the
 * unit again (the newest `unit.posted` or `unit.updated` event): when another update committed since the first
 * read, it gives DomainError("conflict") and records nothing, so a second update never erases the first.
 */
export async function updateUnit(
    ctx: Ctx,
    actor: string,
    unitId: string,
    changes: Partial<Omit<UnitSpec, "id" | "kind">>,
    bundleFiles?: { name: string; content: Buffer }[],
): Promise<{ bundleSha256: string | null; expectedTests: string[] }> {
    await requirePlanner(ctx, actor);
    if (Object.hasOwn(changes, "id") || Object.hasOwn(changes, "kind")) {
        throw new DomainError("id", "the id and the kind of a unit do not change");
    }
    const readRow = async (db: { query: Ctx["db"]["query"] }): Promise<Record<string, any>> => {
        const found = await db.query("SELECT * FROM units WHERE id = $1 AND project = $2", [unitId, ctx.config.projectId]);
        if (!found.rowCount) throw new DomainError("id", "unknown unit");
        if (!UPDATABLE_STOPS.includes(found.rows[0].stop)) {
            throw new DomainError("state", `the unit has the stop ${found.rows[0].stop}`);
        }
        return found.rows[0];
    };
    // The version is read BEFORE the row: an update that commits between the two reads is then a conflict, never lost.
    const versionOf = async (db: { query: Ctx["db"]["query"] }): Promise<string> => {
        const found = await db.query(
            "SELECT COALESCE(MAX(seq), 0) AS v FROM ledger WHERE project = $1 AND subject = $2 AND type IN ('unit.posted', 'unit.updated')",
            [ctx.config.projectId, unitId],
        );
        return String(found.rows[0].v);
    };
    const version = await versionOf(ctx.db);
    const row = await readRow(ctx.db);
    const spec: UnitSpec = {
        id: row.id,
        kind: "build",
        title: row.title,
        statement: row.statement,
        interface: row.interface,
        area: row.area,
        scopeWrite: row.scope_write,
        check: row.check_id,
        expectOnBase: row.expect_on_base,
        level: row.level,
        parallel: row.parallel,
        deps: row.deps,
        timeCapS: row.time_cap_s,
    };
    const merged: Record<string, unknown> = { ...spec };
    for (const key of CHANGEABLE) {
        if (Object.hasOwn(changes, key) && changes[key] !== undefined) merged[key] = changes[key];
    }
    const next = merged as unknown as UnitSpec;

    const head = await ctx.repo.headOfMain();
    const manifest = await loadManifestAt(ctx, head);
    const scope = validate(next, manifest);
    if (bundleFiles) checkBundleNames(bundleFiles);
    const patch = bundleFiles
        ? await makeBundlePatch(ctx, head, manifest, unitId, bundleFiles)
        : row.bundle_sha256
            ? await ctx.store.get(row.bundle_sha256)
            : null;
    if (row.bundle_sha256 && !bundleFiles && patch === null) throw new DomainError("bundle", "the old bundle is not in the store");

    const base = await checkOnBase(ctx, {
        unitId,
        expectOnBase: next.expectOnBase,
        check: manifest.checks[next.check],
        base: head,
        bundle: patch,
        judgeRoot: manifest.judgeRoot,
        manifest,
    });
    const bundleSha256 = patch === null ? null : await ctx.store.put(patch);

    await withTx(ctx.db, async (tx) => {
        await lockProject(tx, ctx.config.projectId);
        await readRow(tx);
        if ((await versionOf(tx)) !== version) throw new DomainError("conflict", "another update of the unit committed first");
        await record(
            tx,
            ctx.config.projectId,
            actor,
            {
                type: "unit.updated",
                subject: unitId,
                data: {
                    title: next.title,
                    statement: next.statement,
                    interface: next.interface,
                    area: next.area,
                    scopeWrite: scope,
                    check: next.check,
                    bundleSha256,
                    expectedTests: base.expectedTests,
                    expectOnBase: next.expectOnBase,
                    level: next.level,
                    parallel: next.parallel,
                    deps: next.deps,
                    timeCapS: next.timeCapS,
                    price: PRICE[next.level],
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
                    subject: unitId,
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
    return { bundleSha256, expectedTests: base.expectedTests };
}
