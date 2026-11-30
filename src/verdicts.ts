import type pg from "pg";
import type { VerdictRecord } from "./check/verdict";
import type { Ctx } from "./ctx";
import { openRepair } from "./holds";
import { record } from "./ledger";

const SYSTEM_ACTOR = "system";

/**
 * Records a verdict on a submission and tells the author. Call it inside a transaction. The ledger event has
 * no log tail: the log tail is output of the project code, so it goes to the operational table `check_logs`.
 * The inbox is not a projection either: a rebuild touches neither table. A `REJECTED` verdict opens the repair
 * window of the author (`openRepair`); an `INCONCLUSIVE` verdict opens none. The caller holds the project lock (`lockProject` is the first statement of
 * its transaction). `countsAgainstAccount` is true by default; the lander passes false for a fault of the hub.
 * Returns the seq of the event.
 */
export async function recordVerdict(
    ctx: Ctx,
    tx: pg.PoolClient,
    sub: { id: string; unit: string; account: string },
    verdict: VerdictRecord & { class: "ACCEPTED" | "REJECTED" | "INCONCLUSIVE" },
    opts: { countsAgainstAccount?: boolean } = {},
): Promise<number> {
    const { logTail, ...data } = verdict;
    const now = ctx.clock();
    const seq = await record(tx, ctx.config.projectId, SYSTEM_ACTOR, {
        type: "verdict.recorded",
        subject: sub.id,
        data: { ...data, countsAgainstAccount: opts.countsAgainstAccount ?? true },
    }, now);
    await tx.query("INSERT INTO check_logs (verdict_seq, submission, log_tail) VALUES ($1, $2, $3)", [seq, sub.id, logTail]);
    await tx.query("INSERT INTO inbox (account, kind, data) VALUES ($1, 'verdict', $2)", [
        sub.account,
        JSON.stringify({
            unit: sub.unit,
            submission: sub.id,
            class: verdict.class,
            reason: verdict.reason ?? null,
            guardCode: verdict.guardCode ?? null,
            failures: verdict.failures,
        }),
    ]);
    if (verdict.class === "REJECTED") await openRepair(ctx, tx, sub, now);
    return seq;
}
