import { UNIT_ID } from "../units";

export interface WorkTreeStepsInput {
    /** The id of the unit. It names the work directory. It must match the unit id pattern. */
    unitId: string;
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
 * Step 1 clones into a directory with the name of the unit, so an agent that takes a second unit finds no
 * directory in use. The unit id goes into a shell line, so a value that does not match the pattern is an error.
 */
export function workTreeSteps(w: WorkTreeStepsInput): string[] {
    if (!UNIT_ID.test(w.unitId)) throw new Error(`workTreeSteps: unit id ${JSON.stringify(w.unitId)} does not match ${UNIT_ID}`);
    const bearer = `-H "Authorization: Bearer ${w.leaseToken}"`;
    return [
        `git clone ${w.repositoryUrl} ${w.unitId} && cd ${w.unitId} && git checkout --detach ${w.baseCommit}`,
        `mkdir -p .swarm && echo ".swarm/" >> .git/info/exclude`,
        "Save the lease id and token from this reply in the file .swarm/lease.json",
        w.bundleUrl === null
            ? "skip"
            : `curl -fsS ${bearer} ${w.bundleUrl} | git apply --index && git -c user.name=swarm-agent -c user.email=agent@localhost -c commit.gpgsign=false commit -q -m "judge bundle"`,
        "Do the work of the unit. Change only the paths in scopeWrite.",
        `SWARM_NONCE=local SWARM_VERDICT_FILE=.swarm/verdict.json ${w.checkCommand.join(" ")}`,
        `git add -A && git diff --cached --binary --src-prefix=a/ --dst-prefix=b/ HEAD | curl -fsS -X PUT --data-binary @- ${bearer} ${w.uploadUrl}`,
        `Call swarm_submit with the patch_sha256 from the upload reply and base_commit ${w.baseCommit}`,
    ];
}
