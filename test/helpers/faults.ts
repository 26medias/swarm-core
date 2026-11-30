import type { CheckerBackend, CommitCheckRequest, SubmissionCheckRequest } from "../../src/check/checker";
import type { VerdictRecord } from "../../src/check/verdict";
import type { RepositoryBackend } from "../../src/git/repository";

/** A wrapper of a repository. Each method calls the wrapped repository, unless the caller replaces it. */
function wrapRepo(repo: RepositoryBackend, over: Partial<RepositoryBackend> = {}): RepositoryBackend {
    return {
        cloneUrl: () => repo.cloneUrl(),
        headOfMain: () => repo.headOfMain(),
        readFile: (commit, path) => repo.readFile(commit, path),
        buildCommit: (base, patches, message, options) => repo.buildCommit(base, patches, message, options),
        buildChain: (base, items, options) => repo.buildChain(base, items, options),
        makeRevertPatch: (commit) => repo.makeRevertPatch(commit),
        makeAddPatch: (base, files) => repo.makeAddPatch(base, files),
        diffPaths: (base, commit) => repo.diffPaths(base, commit),
        materialize: (commit, dir) => repo.materialize(commit, dir),
        pushStaging: (commit) => repo.pushStaging(commit),
        fastForwardMain: (commit) => repo.fastForwardMain(commit),
        trailersSince: (commit) => repo.trailersSince(commit),
        isOnMain: (commit) => repo.isOnMain(commit),
        ...over,
    };
}

/** Each `buildChain` adds its items to `seen`, and then delegates. */
export function spyChains(repo: RepositoryBackend, seen: { patches: unknown[]; message: string }[]): RepositoryBackend {
    return wrapRepo(repo, {
        buildChain(base, items, options) {
            seen.push(...items);
            return repo.buildChain(base, items, options);
        },
    });
}

/** The first `fastForwardMain` pushes and then throws, as when the reply of the push is lost. */
export function lossyOnce(repo: RepositoryBackend): RepositoryBackend {
    let done = false;
    return wrapRepo(repo, {
        async fastForwardMain(commit) {
            const result = await repo.fastForwardMain(commit);
            if (!done) {
                done = true;
                throw new Error("fault: the reply of the push was lost");
            }
            return result;
        },
    });
}

/** The first `pushStaging` throws. */
export function failBeforePush(repo: RepositoryBackend): RepositoryBackend {
    let done = false;
    return wrapRepo(repo, {
        async pushStaging(commit) {
            if (!done) {
                done = true;
                throw new Error("fault: the hub stopped before the push");
            }
            return repo.pushStaging(commit);
        },
    });
}

/**
 * The first `buildChain` awaits `before` (if given) and says that patch `failedPatch` of item `failedItem` does not
 * apply. Each later call delegates.
 */
export function chainFailsOnce(
    repo: RepositoryBackend,
    failedItem: number,
    failedPatch: number,
    before?: () => Promise<unknown>,
): RepositoryBackend {
    let done = false;
    return wrapRepo(repo, {
        async buildChain(base, items, options) {
            if (!done) {
                done = true;
                if (before) await before();
                return { ok: false, failedItem, failedPatch };
            }
            return repo.buildChain(base, items, options);
        },
    });
}

/** The first `buildChain` and the first `buildCommit` say that the hub could not apply (a full disk): `fault`, not a conflict. */
export function applyFaultsOnce(repo: RepositoryBackend): RepositoryBackend {
    let chain = false;
    let commit = false;
    return wrapRepo(repo, {
        async buildChain(base, items, options) {
            if (!chain) {
                chain = true;
                return { ok: false, failedItem: 0, failedPatch: 0, fault: true };
            }
            return repo.buildChain(base, items, options);
        },
        async buildCommit(base, patches, message, options) {
            if (!commit) {
                commit = true;
                return { ok: false, failedIndex: 0, fault: true };
            }
            return repo.buildCommit(base, patches, message, options);
        },
    });
}

/** The first `buildChain` says that the patch of the first item does not apply. */
export const failsToApplyOnce = (repo: RepositoryBackend): RepositoryBackend => chainFailsOnce(repo, 0, 0);

/** The first `buildChain` says that the bundle (the second patch) of the first item does not apply. */
export const bundleFailsOnce = (repo: RepositoryBackend): RepositoryBackend => chainFailsOnce(repo, 0, 1);

/** The first `fastForwardMain` says `not_fast_forward` and pushes nothing. */
export function notFastForwardOnce(repo: RepositoryBackend): RepositoryBackend {
    let done = false;
    return wrapRepo(repo, {
        async fastForwardMain(commit) {
            if (!done) {
                done = true;
                return { ok: false, reason: "not_fast_forward" };
            }
            return repo.fastForwardMain(commit);
        },
    });
}

/** `checkCommit` always returns `REJECTED`. `checkSubmission` is not changed. */
export function alwaysRejects(checker: CheckerBackend): CheckerBackend {
    return {
        checkSubmission: (req) => checker.checkSubmission(req),
        async checkCommit() {
            const verdict: VerdictRecord = {
                class: "REJECTED",
                reason: "test_failed",
                failures: [{ name: "fault: always rejects" }],
                tests: [],
                logTail: "",
                runner: "test",
                durationMs: 0,
            };
            return verdict;
        },
    };
}

/** Records each request of `checkSubmission` and `checkCommit`, then delegates. It sees only the calls through it. */
export function spyChecker(inner: CheckerBackend): { checker: CheckerBackend; submissionRuns: SubmissionCheckRequest[]; commitRuns: CommitCheckRequest[] } {
    const submissionRuns: SubmissionCheckRequest[] = [];
    const commitRuns: CommitCheckRequest[] = [];
    const checker: CheckerBackend = {
        checkSubmission(req) {
            submissionRuns.push(req);
            return inner.checkSubmission(req);
        },
        checkCommit(req) {
            commitRuns.push(req);
            return inner.checkCommit(req);
        },
    };
    if (inner.stop) checker.stop = () => inner.stop!();
    return { checker, submissionRuns, commitRuns };
}

/** Before the first call of that kind, awaits `fn` one time. Then it delegates, now and for each later call. */
export function beforeRun(inner: CheckerBackend, which: "submission" | "commit", fn: () => Promise<unknown>): CheckerBackend {
    let done = false;
    const once = async () => {
        if (done) return;
        done = true;
        await fn();
    };
    const checker: CheckerBackend = {
        async checkSubmission(req) {
            if (which === "submission") await once();
            return inner.checkSubmission(req);
        },
        async checkCommit(req) {
            if (which === "commit") await once();
            return inner.checkCommit(req);
        },
    };
    if (inner.stop) checker.stop = () => inner.stop!();
    return checker;
}

/** Before the `n`-th `checkCommit` call (counted from 1), awaits `fn` one time. Then it delegates, now and for each later call. */
export function beforeCommitRun(inner: CheckerBackend, n: number, fn: () => Promise<unknown>): CheckerBackend {
    let calls = 0;
    const checker: CheckerBackend = {
        checkSubmission: (req) => inner.checkSubmission(req),
        async checkCommit(req) {
            calls += 1;
            if (calls === n) await fn();
            return inner.checkCommit(req);
        },
    };
    if (inner.stop) checker.stop = () => inner.stop!();
    return checker;
}

/** After the `n`-th `checkCommit` call (counted from 1) returns, awaits `fn` one time. Then it returns the result of that call. */
export function afterCommitRun(inner: CheckerBackend, n: number, fn: () => Promise<unknown>): CheckerBackend {
    let calls = 0;
    const checker: CheckerBackend = {
        checkSubmission: (req) => inner.checkSubmission(req),
        async checkCommit(req) {
            calls += 1;
            const mine = calls;
            const verdict = await inner.checkCommit(req);
            if (mine === n) await fn();
            return verdict;
        },
    };
    if (inner.stop) checker.stop = () => inner.stop!();
    return checker;
}

/**
 * The first `n` `checkCommit` calls wait until `n` calls arrived. Then all of them delegate, and so does each later call.
 * It proves that `n` runs are in flight at the same time. A run that waits for a lock that another run holds never ends.
 */
export function commitBarrier(inner: CheckerBackend, n: number): CheckerBackend {
    let arrived = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const checker: CheckerBackend = {
        checkSubmission: (req) => inner.checkSubmission(req),
        async checkCommit(req) {
            arrived += 1;
            if (arrived === n) open();
            if (arrived <= n) await gate;
            return inner.checkCommit(req);
        },
    };
    if (inner.stop) checker.stop = () => inner.stop!();
    return checker;
}

/** `checkSubmission` and `checkCommit` always return a FAULT with the failure `disk_low`, as when the disk is nearly full. */
export function diskLow(): CheckerBackend {
    const verdict: VerdictRecord = {
        class: "FAULT",
        failures: [{ name: "disk_low" }],
        tests: [],
        logTail: "",
        runner: "test",
        durationMs: 0,
    };
    return { checkSubmission: async () => verdict, checkCommit: async () => verdict };
}

/** `checkSubmission` and `checkCommit` always return a `FAULT`. */
export function alwaysFaults(): CheckerBackend {
    const verdict: VerdictRecord = { class: "FAULT", failures: [], tests: [], logTail: "", runner: "test", durationMs: 0 };
    return { checkSubmission: async () => verdict, checkCommit: async () => verdict };
}

/**
 * Counts the `checkCommit` calls from 1. A call whose number is in `script` returns `REJECTED` (reason `test_failed`,
 * one failure and one failed test with the id `failingTest`) or `FAULT`. Each other call delegates.
 * `checkSubmission` always delegates.
 */
export function scriptCommitRuns(inner: CheckerBackend, script: Record<number, "fail" | "fault">, failingTest: string): CheckerBackend {
    let calls = 0;
    const checker: CheckerBackend = {
        checkSubmission: (req) => inner.checkSubmission(req),
        async checkCommit(req) {
            calls += 1;
            const step = Object.hasOwn(script, calls) ? script[calls] : undefined;
            if (step === undefined) return inner.checkCommit(req);
            const verdict: VerdictRecord = step === "fault"
                ? { class: "FAULT", failures: [], tests: [], logTail: "", runner: "test", durationMs: 0 }
                : {
                    class: "REJECTED",
                    reason: "test_failed",
                    failures: [{ name: failingTest }],
                    tests: [{ id: failingTest, outcome: "failed" }],
                    logTail: "",
                    runner: "test",
                    durationMs: 0,
                };
            return verdict;
        },
    };
    if (inner.stop) checker.stop = () => inner.stop!();
    return checker;
}
