export interface WorkTreeStepsInput {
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
 */
export function workTreeSteps(w: WorkTreeStepsInput): string[] {
    const bearer = `-H "Authorization: Bearer ${w.leaseToken}"`;
    return [
        `git clone ${w.repositoryUrl} work && cd work && git checkout --detach ${w.baseCommit}`,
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
