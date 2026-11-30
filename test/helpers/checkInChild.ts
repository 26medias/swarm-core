// Runs one `checkCommit` in this process and prints the verdict as JSON on standard output.
// A test starts this file as a separate hub process, with a secret in its start environment.
// Arguments: the sandbox mode ("docker" or "none") and the check definition as JSON.
import { mkdir } from "node:fs/promises";
import { LocalProcessChecker } from "../../src/check/localChecker";
import type { RepositoryBackend } from "../../src/git/repository";

const [mode, checkJson] = process.argv.slice(2);
// `checkCommit` calls only `materialize`. An empty work directory is enough for a probe.
const repo = {
    materialize: async (_commit: string, dir: string) => {
        await mkdir(dir, { recursive: true });
    },
} as unknown as RepositoryBackend;
const checker = new LocalProcessChecker(repo, { sandbox: mode as "docker" | "none" });
const verdict = await checker.checkCommit({ commit: "none", check: JSON.parse(checkJson) });
process.stdout.write(JSON.stringify(verdict));
