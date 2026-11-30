import { setTimeout as sleep } from "node:timers/promises";
import type { Ctx } from "./ctx";
import { expireLeases } from "./desk";
import { sweepHolds } from "./holds";
import { processNextSubmission, requeueStuck, type IntakeResult } from "./intake";
import { landNext, type LandResult } from "./lander";
import { removeEndedUploads } from "./submit";

/** A submission in `checking` for longer than this many seconds is a leftover of a stop of the hub. */
const STUCK_AFTER_S = 600;

/**
 * One pass of the worker, in this order: expire leases, end the holds whose time passed, check one submission, land one submission, remove the
 * blobs of the leases that ended. `runWorker` first requeues the stuck submissions in each pass.
 */
export async function workerTick(
    ctx: Ctx,
): Promise<{ expired: number; intake: IntakeResult["kind"]; lander: LandResult["kind"] }> {
    const expired = await expireLeases(ctx);
    await sweepHolds(ctx);
    const intake = (await processNextSubmission(ctx)).kind;
    const lander = (await landNext(ctx)).kind;
    await removeEndedUploads(ctx);
    return { expired, intake, lander };
}

/**
 * Runs passes until the signal aborts. Each pass requeues the stuck submissions, then runs `workerTick`.
 * Thus a claim that was young at the start of the hub is requeued when it becomes old.
 * An error in one pass goes to standard error, and the loop continues.
 */
export async function runWorker(ctx: Ctx, opts: { intervalMs: number; signal: AbortSignal }): Promise<void> {
    const { intervalMs, signal } = opts;
    while (!signal.aborted) {
        try {
            await requeueStuck(ctx, STUCK_AFTER_S);
        } catch (error) {
            console.error("worker: requeueStuck failed", error);
        }
        try {
            await workerTick(ctx);
        } catch (error) {
            console.error("worker: pass failed", error);
        }
        try {
            await sleep(intervalMs, undefined, { signal });
        } catch {
            return; // the signal aborted during the wait
        }
    }
}
