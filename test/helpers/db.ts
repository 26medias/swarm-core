import { randomBytes } from "node:crypto";
import type pg from "pg";
import { createPool, migrate } from "../../src/db";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://swarm:swarm@127.0.0.1:54329/swarm";

/** A new schema `t_<random>`, migrated. `drop()` removes the schema and closes the pool. */
export async function testDb(): Promise<{ pool: pg.Pool; drop(): Promise<void> }> {
    const schema = `t_${randomBytes(6).toString("hex")}`;
    const admin = createPool(DATABASE_URL);
    try {
        await admin.query(`CREATE SCHEMA ${schema}`);
        const pool = createPool(DATABASE_URL, schema);
        try {
            await migrate(pool);
        } catch (error) {
            await pool.end();
            throw error;
        }
        return {
            pool,
            async drop() {
                await pool.end();
                const cleaner = createPool(DATABASE_URL);
                try {
                    await cleaner.query(`DROP SCHEMA ${schema} CASCADE`);
                } finally {
                    await cleaner.end();
                }
            },
        };
    } finally {
        await admin.end();
    }
}
