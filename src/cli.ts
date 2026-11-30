import { serve } from "@hono/node-server";
import { readdir, readFile, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createAccount } from "./accounts";
import { removeHubChecks } from "./check/localChecker";
import { buildCtx, hubIdOf, loadConfig } from "./config";
import type { Ctx } from "./ctx";
import { migrate } from "./db";
import { createApp } from "./http/app";
import { takeHubLock } from "./hubLock";
import { rebuildProjections } from "./ledger";
import { OWNER_CLI_ACTOR, parseUnitToml, postUnit } from "./units";
import { runWorker } from "./worker";

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const WORKER_INTERVAL_MS = 1000;
const USAGE = `usage: npm run hub -- <command>
  migrate
  account:create --handle <handle> [--owner | --planner]
  unit:post <unit.toml> [--bundle-dir <dir>]
  rebuild
  serve`;

/** Throws a clear error unless each migration file is applied. `serve` never migrates by itself. */
async function requireMigrated(ctx: Ctx): Promise<void> {
    const files = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
    const found = (await ctx.db.query("SELECT to_regclass('schema_migrations') IS NOT NULL AS found")).rows[0].found;
    const applied: string[] = found ? (await ctx.db.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name) : [];
    const missing = files.filter((name) => !applied.includes(name));
    if (missing.length > 0) {
        throw new Error(`the database schema is not up to date (missing: ${missing.join(", ")}). Run: npm run hub -- migrate`);
    }
}

/** Each file of the directory is one bundle file. A sub-directory is an error. */
async function readBundleDir(dir: string): Promise<{ name: string; content: Buffer }[]> {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    const files: { name: string; content: Buffer }[] = [];
    for (const entry of entries) {
        if (!entry.isFile()) throw new Error(`the bundle directory has an entry that is not a file: ${entry.name}`);
        files.push({ name: entry.name, content: await readFile(path.join(dir, entry.name)) });
    }
    return files;
}

/** Serves the hub and runs the worker until SIGINT or SIGTERM. Returns after a clean stop. */
async function runServe(ctx: Ctx): Promise<string> {
    await requireMigrated(ctx);
    const { port, sandbox } = loadConfig(process.env);
    if (sandbox === "none") {
        process.stderr.write(
            "WARNING: checks run with no sandbox (SWARM_CHECK_SANDBOX=none). Use this only for tests on your own machine.\n",
        );
    }
    const server = serve({ fetch: createApp(ctx).fetch, port, hostname: "127.0.0.1" }) as Server;
    await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
    });
    const abort = new AbortController();
    let signals = 0;
    // The first signal stops the worker after its pass. The hub kills the check containers that run now, so the
    // pass does not wait for the time limit of a check. A second signal kills them again, and the hub exits.
    const stop = () => {
        signals += 1;
        abort.abort();
        const killed = ctx.checker.stop?.() ?? Promise.resolve();
        if (signals > 1) void killed.finally(() => process.exit(1));
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    try {
        console.log(`swarm core hub listening on http://127.0.0.1:${(server.address() as AddressInfo).port}`);
        await runWorker(ctx, { intervalMs: WORKER_INTERVAL_MS, signal: abort.signal });
    } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
        });
    }
    return "";
}

/** Runs one command of the hub and returns its output. `serve` returns after a clean stop. */
export async function runCli(argv: string[], ctx: Ctx): Promise<string> {
    const [command, ...rest] = argv;
    switch (command) {
        case "migrate": {
            await migrate(ctx.db);
            return "migrated";
        }
        case "account:create": {
            const { values } = parseArgs({
                args: rest,
                options: { handle: { type: "string" }, owner: { type: "boolean" }, planner: { type: "boolean" } },
            });
            if (!values.handle) throw new Error("account:create needs --handle <handle>");
            if (values.owner && values.planner) throw new Error("account:create takes --owner or --planner, not both");
            const role = values.owner ? "owner" : values.planner ? "planner" : "contributor";
            const { id, token } = await createAccount(ctx, { handle: values.handle, role });
            // The token is the last line, alone on it. A script reads it with `tail -1`.
            return `account ${values.handle} (${id}, ${role}) created. The hub shows the token one time. Save it now.\n${token}`;
        }
        case "unit:post": {
            const { values, positionals } = parseArgs({
                args: rest,
                options: { "bundle-dir": { type: "string" } },
                allowPositionals: true,
            });
            if (positionals.length !== 1) throw new Error("unit:post needs one argument: <unit.toml>");
            const spec = parseUnitToml(await readFile(positionals[0], "utf8"));
            const bundle = values["bundle-dir"] === undefined ? [] : await readBundleDir(values["bundle-dir"]);
            const posted = await postUnit(ctx, OWNER_CLI_ACTOR, spec, bundle);
            return `posted ${posted.unit} (${bundle.length} bundle files)`;
        }
        case "rebuild": {
            await rebuildProjections(ctx.db);
            return "rebuilt";
        }
        case "serve": {
            return runServe(ctx);
        }
        default:
            throw new Error(command === undefined ? USAGE : `unknown command ${command}\n${USAGE}`);
    }
}

async function main(argv: string[]): Promise<void> {
    const serving = argv[0] === "serve";
    const scratchName = serving ? "scratch-hub" : `scratch-cli-${process.pid}`;
    const { dataDir, databaseUrl } = loadConfig(process.env);
    const scratch = path.join(dataDir, scratchName);
    // One hub serves a data directory. `serve` takes the lock before it removes anything in the directory.
    const lock = serving ? await takeHubLock(dataDir) : null;
    // A forced exit (a second signal) does not run the `finally` below.
    if (lock) process.once("exit", () => lock.releaseSync());
    try {
        // The check containers of an earlier run of this hub that stopped with no clean-up.
        if (serving) await removeHubChecks(hubIdOf(dataDir, databaseUrl));
        // A stop with no clean-up leaves a clone here, and a new clone cannot use that directory.
        await rm(scratch, { recursive: true, force: true });
        const ctx = await buildCtx(process.env, scratchName);
        try {
            // A stop in the middle of an upload leaves `.tmp-*` files. The lock is ours, so no upload runs now.
            if (serving) {
                const removed = await ctx.store.removeTemporaryFiles();
                if (removed > 0) console.log(`removed ${removed} temporary upload files of an earlier run`);
            }
            const output = await runCli(argv, ctx);
            if (output !== "") console.log(output);
        } finally {
            await ctx.db.end();
        }
    } finally {
        await rm(scratch, { recursive: true, force: true });
        await lock?.release();
    }
}

// Run only as the entry point, not when a test imports `runCli`.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main(process.argv.slice(2)).then(
        () => process.exit(0),
        (error) => {
            console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
            process.exit(1);
        },
    );
}
