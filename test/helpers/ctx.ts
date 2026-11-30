import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalProcessChecker } from "../../src/check/localChecker";
import { createAccount } from "../../src/accounts";
import type { Config, Ctx } from "../../src/ctx";
import type { Manifest } from "../../src/manifest";
import { PatchStore } from "../../src/patchStore";
import { loadManifestAt, parseUnitToml, postUnit, type UnitSpec } from "../../src/units";
import { testDb } from "./db";
import { makeFixtureRepo, type FixtureRepo } from "./repo";

const UNITS = fileURLToPath(new URL("../../fixtures/units", import.meta.url));
const START = new Date("2026-01-01T00:00:00.000Z");

export interface TestAccount {
    id: string;
    handle: string;
    token: string;
}

export interface TestCtx {
    ctx: Ctx;
    /** `owner` has the role owner. The other three are contributors. */
    owner: TestAccount;
    /**
     * An account with the role planner. `testCtx({ planner: true })` makes it. Without that option the getter throws:
     * plan 1 tests count the accounts of the fixture, so a planner is not in the default fixture.
     */
    planner: TestAccount;
    ann: TestAccount;
    bob: TestAccount;
    cat: TestAccount;
    /** The units of `fixtures/units`: unit 1 adds mul, unit 2 adds sub, unit 3 tidies `src/ops/`. */
    unit1: UnitSpec;
    unit2: UnitSpec;
    unit3: UnitSpec;
    /** The bundle files of unit 1 and unit 2. */
    mulTest: Buffer;
    subTest: Buffer;
    /** The manifest at `f.head`. */
    manifest: Manifest;
    /** Posts units 1, 2, and 3 with their bundles, as `owner`. */
    postFixtureUnits(): Promise<void>;
    /** The stored bundle patch of a posted unit, or null when it has no bundle. */
    bundle(unitId: string): Promise<Buffer | null>;
    /** The fixture repository. */
    f: FixtureRepo;
    /** Moves the clock of the test forward. The clock moves only when a test calls this. */
    advance(seconds: number): void;
    /** The time `secondsFromStart` seconds after the start of the clock, as an ISO string. */
    iso(secondsFromStart: number): string;
    drop(): Promise<void>;
}

/**
 * `config` replaces fields of the configuration before the fixture is seeded. The defaults of the helper are small
 * (1 MB patches, 8 MB for a lease), so that the tests of the limits stay fast. The hub has larger defaults (see `loadConfig`).
 */
export async function testCtx(options: { planner?: boolean; config?: Partial<Config> } = {}): Promise<TestCtx> {
    const db = await testDb();
    let dataDir: string;
    try {
        dataDir = await mkdtemp(path.join(tmpdir(), "swarm-test-"));
    } catch (error) {
        await db.drop();
        throw error;
    }
    let f: FixtureRepo;
    try {
        f = await makeFixtureRepo();
    } catch (error) {
        await rm(dataDir, { recursive: true, force: true });
        await db.drop();
        throw error;
    }
    let now = START.getTime();
    const ctx: Ctx = {
        db: db.pool,
        config: {
            projectId: "calc",
            secret: "test-secret-0123456789abcdef0123456789abcdef",
            leaseTtlS: 900,
            maxPatchBytes: 1048576,
            maxFileBytes: 209715200,
            maxBatchBytes: 419430400,
            maxLeaseUploads: 20,
            maxLeaseUploadBytes: 8 * 1024 * 1024,
            maxStoreBytes: 1024 * 1024 * 1024,
            hubUrl: "http://hub.test",
            dataDir,
            ...options.config,
        },
        clock: () => new Date(now),
        repo: f.repo,
        store: new PatchStore(path.join(dataDir, "patches"), options.config?.maxPatchBytes ?? 1048576),
        checker: new LocalProcessChecker(f.repo, { sandbox: "none" }),
    };
    const drop = async () => {
        try {
            await db.drop();
        } finally {
            try {
                await rm(dataDir, { recursive: true, force: true });
            } finally {
                await f.cleanup();
            }
        }
    };
    let extras;
    try {
        extras = await seed(ctx, options.planner === true);
    } catch (error) {
        await drop();
        throw error;
    }
    const { planner, ...fixture } = extras;
    return {
        ctx,
        ...fixture,
        get planner(): TestAccount {
            if (planner === null) throw new Error("no planner: call testCtx({ planner: true })");
            return planner;
        },
        f,
        advance(seconds) {
            now += seconds * 1000;
        },
        iso(secondsFromStart) {
            return new Date(START.getTime() + secondsFromStart * 1000).toISOString();
        },
        drop,
    };
}

/** Makes the accounts, the unit specs, and the bundle files of the fixture. */
async function seed(ctx: Ctx, withPlanner: boolean) {
    const owner = { handle: "owner", ...(await createAccount(ctx, { handle: "owner", role: "owner" })) };
    const ann = { handle: "ann", ...(await createAccount(ctx, { handle: "ann", role: "contributor" })) };
    const bob = { handle: "bob", ...(await createAccount(ctx, { handle: "bob", role: "contributor" })) };
    const cat = { handle: "cat", ...(await createAccount(ctx, { handle: "cat", role: "contributor" })) };
    const planner = withPlanner ? { handle: "planner", ...(await createAccount(ctx, { handle: "planner", role: "planner" })) } : null;
    const unit = async (n: number) =>
        parseUnitToml(await readFile(path.join(UNITS, `U-calc-000${n}`, "unit.toml"), "utf8"));
    const [unit1, unit2, unit3] = [await unit(1), await unit(2), await unit(3)];
    const mulTest = await readFile(path.join(UNITS, "U-calc-0001", "bundle", "mul.test.mjs"));
    const subTest = await readFile(path.join(UNITS, "U-calc-0002", "bundle", "sub.test.mjs"));
    const manifest = await loadManifestAt(ctx, await ctx.repo.headOfMain());
    return {
        owner,
        planner,
        ann,
        bob,
        cat,
        unit1,
        unit2,
        unit3,
        mulTest,
        subTest,
        manifest,
        async postFixtureUnits() {
            await postUnit(ctx, owner.id, unit1, [{ name: "mul.test.mjs", content: mulTest }]);
            await postUnit(ctx, owner.id, unit2, [{ name: "sub.test.mjs", content: subTest }]);
            await postUnit(ctx, owner.id, unit3, []);
        },
        async bundle(unitId: string) {
            const row = (await ctx.db.query("SELECT bundle_sha256 FROM units WHERE id = $1", [unitId])).rows[0];
            return row?.bundle_sha256 ? ctx.store.get(row.bundle_sha256) : null;
        },
    };
}
