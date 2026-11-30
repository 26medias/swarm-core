// A remote agent as a separate OS process. It talks to the hub only over HTTP and MCP, and clones the repository
// from its URL. Arguments: the hub URL, the account token, and the name of an edit in `EDITS`.
// It prints one JSON line: { session, unit, lease, submission }.
import { rm } from "node:fs/promises";
import { EDITS } from "./edits";
import { followSteps } from "./e2e";
import { joinInput } from "./scenario";
import { call, connect } from "./wire";

const [url, token, editName] = process.argv.slice(2);
if (!url || !token || !editName || !Object.hasOwn(EDITS, editName)) {
    throw new Error(`usage: agentProcess.ts <url> <token> <${Object.keys(EDITS).join("|")}>`);
}
const client = await connect(url, token);
const joined = await call(client, "swarm_join", {
    capabilities: joinInput.capabilities,
    client_name: joinInput.clientName,
    model_name: joinInput.modelName,
});
const n = await call(client, "swarm_next", { session: joined.session });
const work = await followSteps(n, EDITS[editName as keyof typeof EDITS]);
try {
    const passed = work.localVerdict.tests.every((x: { outcome: string }) => x.outcome === "passed");
    const submitted = await call(client, "swarm_submit", {
        lease: n.lease.token,
        patch_sha256: work.patchSha256,
        base_commit: n.workTree.baseCommit,
        local_check: passed ? "passed" : "failed",
    });
    process.stdout.write(
        `${JSON.stringify({ session: joined.session, unit: n.unit.id, lease: n.lease.id, submission: submitted.submission })}\n`,
    );
} finally {
    await rm(work.dir, { recursive: true, force: true });
}
await client.close();
process.exit(0);
