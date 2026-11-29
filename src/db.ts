import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const SCHEMA_NAME = /^[a-z_][a-z0-9_]*$/;

export function createPool(databaseUrl: string, schema?: string): pg.Pool {
    // A BIGINT and a count(*) come back as numbers. The default is a string.
    pg.types.setTypeParser(20, Number);
    if (schema === undefined) {
        return new pg.Pool({ connectionString: databaseUrl });
    }
    if (!SCHEMA_NAME.test(schema)) {
        throw new Error(`invalid schema name: ${schema}`);
    }
    return new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
}

export async function withTx<T>(pool: pg.Pool, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
    const tx = await pool.connect();
    try {
        await tx.query("BEGIN");
        const result = await fn(tx);
        await tx.query("COMMIT");
        tx.release();
        return result;
    } catch (error) {
        try {
            await tx.query("ROLLBACK");
            tx.release();
        } catch {
            tx.release(true); // the connection is broken: destroy it
        }
        throw error;
    }
}

/** Runs each migrations/*.sql file in name order, one time each. */
export async function migrate(pool: pg.Pool): Promise<void> {
    const files = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
    for (const file of files) {
        const sql = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
        await withTx(pool, async (tx) => {
            // One migration at a time, also when two processes start together.
            await tx.query("SELECT pg_advisory_xact_lock(hashtext('swarm.migrate'))");
            const exists = await tx.query("SELECT to_regclass('schema_migrations') IS NOT NULL AS found");
            if (exists.rows[0].found) {
                const done = await tx.query("SELECT 1 FROM schema_migrations WHERE name = $1", [file]);
                if (done.rowCount) return;
            }
            await tx.query(sql);
            await tx.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        });
    }
}
