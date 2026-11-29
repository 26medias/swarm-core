import { afterEach, beforeEach, expect, it } from "vitest";
import type { Ctx } from "../src/ctx";
import { runWorker, workerTick } from "../src/worker";
import { testCtx, type TestCtx } from "./helpers/ctx";
import { writeMul } from "./helpers/edits";
import { leaseState, markChecking, submissionState, submitPatch, takeUnit } from "./helpers/scenario";

let t: TestCtx;
beforeEach(async () => { t = await testCtx(); await t.postFixtureUnits(); });
afterEach(async () => { await t.drop(); });

/** Waits until `done` gives true, or until `limitMs` passes. Returns the last value of `done`. */
async function waitFor(done: () => Promise<boolean>, limitMs: number): Promise<boolean> {
    const until = Date.now() + limitMs;
    while (Date.now() < until) {
        if (await done()) return true;
        await new Promise((r) => setTimeout(r, 100));
    }
    return done();
}

it("requeues a submission that is stuck in checking also when it was young at the start of the worker (I1)", async () => {
    const s = await submitPatch(t, t.ann, await t.f.makePatch(writeMul));
    await markChecking(t, s.submission);          // the old hub process claimed it, then it stopped
    t.advance(30);                                // the new hub starts 30 s later: the claim is young
    const abort = new AbortController();
    const loop = runWorker(t.ctx, { intervalMs: 50, signal: abort.signal });
    try {
        // Wait until the worker did at least one pass with the young claim. The claim must stay in checking then.
        expect(await submissionState(t, s.submission)).toBe("checking");
        await new Promise((r) => setTimeout(r, 300));
        expect(await submissionState(t, s.submission)).toBe("checking");
        t.advance(3600);                          // one hour later, the worker still runs
        const left = await waitFor(async () => (await submissionState(t, s.submission)) !== "checking", 20000);
        expect(left, "the submission left checking").toBe(true);
    } finally {
        abort.abort();
        await loop;
    }
}, 60000);

it("continues the loop after a pass that throws (W22)", async () => {
    let calls = 0;
    const repo = new Proxy(t.ctx.repo, {
        get(target, name, receiver) {
            if (name === "trailersSince") {
                return async (...args: unknown[]) => {
                    calls += 1;
                    if (calls === 1) throw new Error("test: the first pass fails");
                    return (target.trailersSince as (...a: unknown[]) => Promise<unknown>).apply(target, args);
                };
            }
            const value = Reflect.get(target, name, receiver);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
    const ctx: Ctx = { ...t.ctx, repo };
    const abort = new AbortController();
    const saved = console.error;
    console.error = () => {};                      // the failed pass writes to standard error
    let loopError: unknown = null;
    const loop = runWorker(ctx, { intervalMs: 20, signal: abort.signal }).catch((error) => { loopError = error; });
    try {
        expect(await waitFor(async () => calls >= 3 || loopError !== null, 20000)).toBe(true);
        expect(loopError).toBeNull();
        expect(calls).toBeGreaterThanOrEqual(3);
    } finally {
        abort.abort();
        await loop;
        console.error = saved;
    }
}, 60000);

it("expires a lease whose time passed in each pass (W24)", async () => {
    const n = await takeUnit(t, t.ann);
    t.advance(t.ctx.config.leaseTtlS + 1);
    expect(await workerTick(t.ctx)).toMatchObject({ expired: 1 });
    expect(await leaseState(t, n.lease.id)).toBe("expired");
});
