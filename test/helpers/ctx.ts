import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Ctx } from "../../src/ctx";
import { testDb } from "./db";

const START = new Date("2026-01-01T00:00:00.000Z");

export interface TestCtx {
    ctx: Ctx;
    /** Moves the clock of the test forward. The clock moves only when a test calls this. */
    advance(seconds: number): void;
    /** The time `secondsFromStart` seconds after the start of the clock, as an ISO string. */
    iso(secondsFromStart: number): string;
    drop(): Promise<void>;
}

export async function testCtx(): Promise<TestCtx> {
    const db = await testDb();
    let dataDir: string;
    try {
        dataDir = await mkdtemp(path.join(tmpdir(), "swarm-test-"));
    } catch (error) {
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
            hubUrl: "http://hub.test",
            dataDir,
        },
        clock: () => new Date(now),
    };
    return {
        ctx,
        advance(seconds) {
            now += seconds * 1000;
        },
        iso(secondsFromStart) {
            return new Date(START.getTime() + secondsFromStart * 1000).toISOString();
        },
        async drop() {
            try {
                await db.drop();
            } finally {
                await rm(dataDir, { recursive: true, force: true });
            }
        },
    };
}
