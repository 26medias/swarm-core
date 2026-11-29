#!/usr/bin/env node
// Usage: calc <op> <a> <b>
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const [op, a, b] = process.argv.slice(2);
const file = fileURLToPath(new URL(`../src/ops/${op}.mjs`, import.meta.url));
if (!/^[a-z][a-z0-9_-]*$/.test(op ?? "") || !existsSync(file)) {
    console.error(`unknown op: ${op}`);
    process.exit(2);
}
const { default: run } = await import(pathToFileURL(file).href);
console.log(String(run(Number(a), Number(b))));
