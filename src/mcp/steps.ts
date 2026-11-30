import { UNIT_ID } from "../units";

/**
 * Quotes one argument for a POSIX shell: single quotes around it, and each single quote in it becomes
 * `'\''` (end the quote, an escaped quote, start a new quote). The shell then gives the exact text.
 */
export function shellQuote(arg: string): string {
    return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface WorkTreeStepsInput {
    /** The id of the unit. It names the work directory. It must match the unit id pattern. */
    unitId: string;
    /** The `seq` of the lease (1 for the first lease of the unit). It names the work directory too. */
    leaseSeq: number;
    repositoryUrl: string;
    baseCommit: string;
    bundleUrl: string | null;
    uploadUrl: string;
    leaseToken: string;
    checkCommand: string[];
}

/**
 * The 8 steps that an agent follows. Steps 1, 2, 4, 6, and 7 are shell commands that the agent runs as
 * they are. Steps 3, 5, and 8 are text for the agent. Step 4 is the word `skip` for a unit with no bundle.
 * Step 1 clones into the directory `<unit id>-<lease seq>`. Each lease of a unit has a new seq, so an agent
 * that takes a second unit, or the same unit again after a rejection, a release, or an expiry, finds no
 * directory in use. The unit id and the seq go into a shell line, so a value that does not match its rule is
 * an error.
 * Step 7 writes the patch to a file with `--binary` (a binary file of the work tree is in the patch) and then
 * uploads the file with `curl -T`. The patch can have 200 MB: `curl` reads the file as it sends it, and the shell
 * holds nothing in memory (`--data-binary @-` reads all of standard input into memory first).
 */
export function workTreeSteps(w: WorkTreeStepsInput): string[] {
    if (!UNIT_ID.test(w.unitId)) throw new Error(`workTreeSteps: unit id ${JSON.stringify(w.unitId)} does not match ${UNIT_ID}`);
    if (typeof w.leaseSeq !== "number" || !Number.isSafeInteger(w.leaseSeq) || w.leaseSeq < 1) {
        throw new Error(`workTreeSteps: lease seq ${JSON.stringify(w.leaseSeq)} is not a positive whole number`);
    }
    const workDir = `${w.unitId}-${w.leaseSeq}`;
    const bearer = `-H "Authorization: Bearer ${w.leaseToken}"`;
    return [
        `git clone ${w.repositoryUrl} ${workDir} && cd ${workDir} && git checkout --detach ${w.baseCommit}`,
        `mkdir -p .swarm && echo ".swarm/" >> .git/info/exclude`,
        "Save the lease id and token from this reply in the file .swarm/lease.json",
        w.bundleUrl === null
            ? "skip"
            : `curl -fsS ${bearer} ${w.bundleUrl} | git apply --index && git -c user.name=swarm-agent -c user.email=agent@localhost -c commit.gpgsign=false commit -q -m "judge bundle"`,
        "Do the work of the unit. Change only the paths in scopeWrite.",
        `SWARM_NONCE=local SWARM_VERDICT_FILE=.swarm/verdict.json ${w.checkCommand.map(shellQuote).join(" ")}`,
        `git add -A && git diff --cached --binary --src-prefix=a/ --dst-prefix=b/ HEAD > .swarm/patch.diff && curl -fsS -T .swarm/patch.diff ${bearer} ${w.uploadUrl}`,
        `Call swarm_submit with the patch_sha256 from the upload reply and base_commit ${w.baseCommit}`,
    ];
}
