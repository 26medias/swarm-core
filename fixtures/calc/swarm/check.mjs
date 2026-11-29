// The check command. Runs each case of each tests/**/*.test.mjs and writes a verdict file.
import { spawnSync } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const limit = (text) => String(text).slice(0, 200);

function findTests(dir) {
    const found = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) found.push(...findTests(full));
        else if (entry.name.endsWith(".test.mjs")) found.push(relative(root, full).split(sep).join("/"));
    }
    return found;
}

const files = findTests(join(root, "tests")).sort();
const results = [];
for (const file of files) {
    const { tests } = await import(pathToFileURL(join(root, file)).href);
    for (const [name, { args, expected }] of Object.entries(tests)) {
        const run = spawnSync("node", ["bin/calc.mjs", ...args], { cwd: root, encoding: "utf8" });
        const actual = (run.stdout ?? "").trim();
        const id = `${file}::${name}`;
        if (run.status === 0 && actual === expected) results.push({ id, outcome: "passed" });
        else results.push({ id, outcome: "failed", expected: limit(expected), actual: limit(actual || (run.stderr ?? "").trim()) });
    }
}
writeFileSync(
    process.env.SWARM_VERDICT_FILE,
    JSON.stringify({ schema: "swarm-verdict/1", nonce: process.env.SWARM_NONCE, tests: results }),
);
process.exit(results.every((r) => r.outcome === "passed") ? 0 : 1);
