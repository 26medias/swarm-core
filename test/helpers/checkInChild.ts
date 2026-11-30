// Runs one `checkCommit` in this process and prints the verdict as JSON on standard output.
// A test starts this file as a separate hub process, with a secret in its start environment.
// Arguments: the sandbox mode ("docker" or "none") and the check definition as JSON.
import { cp, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { LocalProcessChecker } from "../../src/check/localChecker";
import type { RepositoryBackend } from "../../src/git/repository";

const [mode, checkJson] = process.argv.slice(2);
// `checkCommit` calls only `materialize`. A work directory with the manifest of the fixture is enough for a
// probe: the checker reads `swarm/project.toml` of the tree before each run.
const MANIFEST = fileURLToPath(new URL("../../fixtures/calc/swarm/project.toml", import.meta.url));
const repo = {
    materialize: async (_commit: string, dir: string) => {
        await mkdir(`${dir}/swarm`, { recursive: true });
        await cp(MANIFEST, `${dir}/swarm/project.toml`);
    },
} as unknown as RepositoryBackend;
const checker = new LocalProcessChecker(repo, { sandbox: mode as "docker" | "none" });
const verdict = await checker.checkCommit({ commit: "none", check: JSON.parse(checkJson) });
process.stdout.write(JSON.stringify(verdict));
