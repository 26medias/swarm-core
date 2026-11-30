# Swarm Core, Stage 1, Plan 2: The Rules — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The hub of plan 1 applies the rules of the design: the complete static guard and the path classes,
check the check, positive evidence, the fault rule and `INCONCLUSIVE`, the repair window, late
submission, stops, owner changes, reverts, the lander with batches and search, and the owner tools. At the
end, the 12 exit tests of stage 1 pass on the local backends, each with its negative twin.

**Architecture:** The same as plan 1. One Node process (the hub) with PostgreSQL. Each state change is one
ledger event plus an update of projection tables in the same transaction. This plan adds rules to the
desk, the intake, and the lander, and adds owner tools to the MCP endpoint. It adds no new process and no
new backend. Plan 3 adds the GitHub backends behind the same interfaces.

**Tech Stack:** The same as plan 1 (Node 24, TypeScript 7.0, vitest 5.1, PostgreSQL 17, `pg` 8.23, Hono
4.13, `@modelcontextprotocol/server` 2.4, zod 4.6, smol-toml 1.9, tsx 4.23, Git 2.43, Docker with the image
`node:24-slim` for the `docker` sandbox mode). No new dependency.

**Spec:** `docs/specs/2026-11-29-swarm-core-design.md`. This plan implements sections 7.2, 7.4, 8.1 to
8.3, 10 (rules 6 and 7), 11.2 (steps 3 and 6), 11.3, 11.4, 12.1 to 12.4, 12.6 (private project), 14.2,
and the stage 1 exit tests of section 17. Executors read the spec sections that a task names.

**Base:** the head of `plan1-walking-skeleton` after the repair pass of the final review. The author read
the code at `d48ba36` and the commits of the repair pass up to `df6bfce` (`294d0af`, `dd2855f`, `55cb4eb`,
`3d3595e`, `df6bfce`). Names, signatures, tables, and events in this plan are those of that code. The items
of the repair pass that were still in progress are in "What plan 2 starts from", each marked "(decided;
verify at the start of the task)".

**Gate 2:** a reviewer ran the claims of this plan against `d48ba36`
(`.superpowers/sdd/2026-11-29-stage1-plan1-walking-skeleton/gate2-plan2.md`). This revision repairs its 2
blockers, 8 major findings, and the minor findings, and applies its 4 splits.

**Runs for this plan:** the author ran the claims marked "(run)" in a scratch clone at `d48ba36` on
2026-11-29: the TOML form of the manifest; the hidden-character rule and the name rule of Task 1 against
each character and name of the gate report; the Git commands of a chain and of a revert patch; the forged
patch and the judge-file writer against the fixture check; the ctime rule of the tool chain with a
same-size rewrite; the image id of a Docker image; the SQL of the base-check cache and of the stop; the
ordered search; a `tsx` child process; the lock order of Task 5 (old order: `deadlock detected`; new order:
pass); and the plan 1 tests that Tasks 3, 7, 8, and 10 break (the experiments are in the table "Edits to
plan 1 tests"). Claims that the gate reviewer ran say so. Claims marked **NOT TRACED** depend on a run that
nobody made.

## The three plans of stage 1

| Plan | Result |
|---|---|
| 1. Walking skeleton (built, reviewed, repaired) | The full loop on one machine, with a local repository and a local checker that runs each check in a Docker container |
| **2. The rules (this plan)** | Full static guard and path classes, rule 11.4, `expected_tests`, positive evidence, `INCONCLUSIVE` and the fault rule, repair window, late submission, stops, owner changes, reverts, batches with search, the owner tools, the 12 exit tests on the local backends |
| 3. GitHub and deployment | GitHub App repository backend, GitHub Actions checker, hub on the operator's server, JSON API for the launcher, `swarm_context` for the bible and decisions, the exit tests again on the GitHub backends, swarm core as its own first project |

**Not in this plan (deliberately):**

- The daily allowance (12.7 rule 6) and race units (`parallel` more than 1). No exit test of stage 1 needs
  them. Section 17 puts the daily allowance in stage 2. `postUnit` keeps the plan 1 rule `parallel = 1`.
- The pause by suspicion reports (8.1 cause 2, 9.4). It is stage 2. The pause by releases (8.1 cause 1)
  counts only accounts of trust level 1 or higher, and stage 1 has no trust levels (all accounts are level
  0). Thus stage 1 has no automatic cause of `paused`. The owner starts it (Task 5).
- Review, the envelope, the escape check of contained paths, trust levels, points, bans, the passkey page,
  the launcher. The revert of Task 13 does not remove points, because points do not exist yet.

## What plan 2 starts from

Plan 1 ends with a list of simplifications. The reviews of plan 1 already removed some of them.

| Plan 1 simplification | Status now | Task |
|---|---|---|
| A rejection frees the unit at once (no repair window) | Still true (`verdict.recorded` sets the unit `ready`) | 7 |
| An expired lease cannot submit | Still true | 7 |
| A fault is retried 2 times with no run on the base | Still true. An exception of the checker already counts as a fault (`exceptionFault` in `src/intake.ts`) | 8 |
| The `INCONCLUSIVE` class does not exist | Still true | 11 |
| The guard has no file-type rules and no names at any depth | Still true | 1, 2 |
| `expected_tests` does not exist | Still true. A run with no `passed` test is already `REJECTED` (`verdict_no_passed`) | 3, 4 |
| The hashes of the judge files are not compared before and after a run | Still true | 4 |
| The batch size is 1 | Still true. The lander already holds one advisory lock for each pass, builds on `known_head`, reconciles strictly, rejects `bundle_conflict` and `lander_input`, and judges a faulting run by the head alone | 10, 11 |
| No stop, no revert, no owner change through the lander | Still true | 5, 6, 12, 13, 14 |
| A missing verdict file blames the patch | Kept on purpose. The base passes its regression gate (main only moves on a passing gate), so a missing file comes from the patch. A command that cannot start gives `FAULT` | — |
| The checker runs with no container, and project code can read the nonce | **Done in plan 1** (repair 2): `LocalProcessChecker(repo, { sandbox: "docker" \| "none" })`, default `docker`, `SWARM_CHECK_SANDBOX` in `loadConfig`; `testCtx` uses `none` | — |
| `swarm_context` reads only files of the repository; one project per hub | Plan 3; stage 4 | — |

Facts of the repair pass after the final review of plan 1. The first three are committed (read):

- Step line 1 of `workTreeSteps` clones into `<unit id>-<lease seq>` (`dd2855f`); `WorkTreeStepsInput` has
  the field `leaseSeq`; `followSteps` in `test/helpers/e2e.ts` works in `<dir>/<unit id>-<lease seq>` and
  returns that path as `work`.
- Step line 6 quotes each argument of the check command for a POSIX shell (`shellQuote`, `55cb4eb`).
- `runWorker` calls `requeueStuck(ctx, 600)` in each pass, not only at the start (`294d0af`).
- (decided; verify at the start of the task) Migration 009 is an operational table of the uploads of each
  lease. The upload route has limits: 20 uploads and 8 MB for each lease (`DomainError("upload_limit")`,
  HTTP 429), and a total limit of the store (`store_full`, HTTP 507). When a lease ends, the hub removes the
  blobs that the lease uploaded and that no submission references. The blob of a submission is never
  removed. (Task 7 depends on the moment of this cleanup for an expired lease.)
- (decided; verify at the start of the task) The checker watches the disk use of its two bind mounts. Over
  the limit it kills the container, and the result is the class and the reason of the time limit
  (`REJECTED` `resource`) with the failure `disk_limit`. The work directory stays a bind mount that the hub
  reads after the run.
- (decided; verify at the start of the task) Each check container has the labels `swarm-core.check=1` and
  `swarm-core.hub=<id>`. `serve` holds the lock file `hub.lock` in the data directory and removes the
  labelled containers of its own hub at the start.
- (decided; verify at the start of the task) The verdict file is opened with `O_NOFOLLOW` and must be a
  regular file.

## Global Constraints

Copied from plan 1, and still binding:

- Indentation: 4 spaces in all files. No tabs.
- ESM only. TypeScript `strict`. Run with `tsx`. Type-check with `tsc --noEmit`.
- **The ledger is append-only** and holds no secret: no account token, no lease token, no hash of a token.
- **Each state change** goes through `record()`. No other code writes to a projection table.
- **One time source.** `record()` gets the time from `ctx.clock()`. A projection takes each time from the
  event row or from the event data. No projection reads `now()`.
- **Operational tables are not projections:** `credentials`, `lease_timers`, `owner_queue`, `inbox`,
  `lander_state`, `check_logs`, and (new in this plan) `hub_switches` and `alerts`. `applyEvent` never
  writes to them.
- Projection tables have no foreign key to another table.
- **Errors of the domain** are instances of `DomainError` with a `code`. Only a `DomainError` reaches a
  client as an error code.
- **Each call that changes state is idempotent by its natural key** (spec 9.1).
- Lease time: 900 seconds. A renewal never passes the hard deadline.
- Names that a client supplies match `^[A-Za-z0-9 ._-]{1,40}$`.
- A scope is a list of path prefixes (a directory ending in `/`, or one exact file). No wildcard.
- No free text from a contributor reaches another contributor, or a planner.
- Commit trailers on each landed swarm commit: `Swarm-Unit`, `Swarm-Account`, `Swarm-Submission`,
  `Swarm-Patch`, `Swarm-Bundle`.
- Git in the hub repository: stage explicit paths, never `git add -A`. Never force-push `main`.
- Run `git` and all other programs with `execFile` or `spawn` and an argument list, never with a shell
  string.
- All tests run against a real PostgreSQL 17 (port 54329). No database mock.

Created by the reviews of plan 1, and binding:

- **No log tail in the ledger.** The log tail of a check is output of project code. It goes only to the
  operational table `check_logs`.
- **Each verdict is recorded through `recordVerdict`** (`src/verdicts.ts`). It records `verdict.recorded`
  without `logTail`, writes the `check_logs` row and the inbox row, in the transaction of the caller. No
  code records `verdict.recorded` with `record()` alone.
- **Each commit argument of the repository backend is a full 40-character id.** Each method of
  `LocalGitRepository` calls `assertCommit` first and puts `--end-of-options` before each revision. The new
  methods of Task 9 obey the same rule. A test passes `headOfMain()`, a commit from the backend, or a
  `known_head`, never `main` or `HEAD`.
- **Each check definition has an image** (`CheckDefinition.image`, required). A manifest in a test has
  `image` in each `[checks.<name>]`, and a `CheckDefinition` literal in a test has `image: "node:24-slim"`.
- **A name from the manifest or from a unit is looked up with `Object.hasOwn`**, never with `in` or a plain
  index.
- **A test that guards a behavior must be proven by a wrong build.** Each task names the wrong build of
  each such test. The implementer applies it one time, runs the test, sees it fail, restores the code, and
  writes the failing output in the task report (the method of plan 1's repairs 1 and 2).

New in this plan:

- **Migrations are numbered after 009.** Plan 1's repair pass takes 009 (an operational table of the
  uploads of each lease). This plan adds 010 to 018.
- **Start values live in one file,** `src/limits.ts` (Task 5): `REPAIR_WINDOW_S = 1800`,
  `WAIT_FOR_HUMAN_S = 259200`, `SUSPECT_S = 1209600`, `BATCH_MAX = 20`, `STOP_RETRY_AFTER_S = 300`,
  `MAX_INCONCLUSIVE = 3`. The fault limit stays `MAX_FAULTS = 2` in `src/intake.ts`, and the lander uses the
  same value. The code that records an event computes each deadline and puts it in the event data (as plan
  1 does with `hardDeadline`). A projection never applies a rule of time.
- **One project lock for the desk, and one lock order.** `lockProject(tx, project)` is `SELECT
  pg_advisory_xact_lock(hashtext($1))` with the project id, the exact statement of `next` in `src/desk.ts`.
  **Each transaction that can record a verdict, a stop, or a hold calls `lockProject` as its FIRST
  statement, before any row lock.** `recordVerdict`, `openRepair`, and `stopUnitTx` do not take the lock:
  the caller holds it. This covers the verdict transactions of the intake and of the lander, the claim and
  the obsolete step of the intake, the grant of the desk, **the normal submit and the late submission**,
  each stop, each sweep, and the resume of the lander. Reason: a row lock and then the project lock, in one transaction, against the project lock and
  then an update of that row, in another, deadlock (run: `deadlock detected`; the intake transaction then
  fails, and the submission stays in `checking` until a restart). The lander keeps its own session lock for
  each pass (`LANDER_LOCK` in `src/lander.ts`; its key has the schema); it takes it before any transaction.
- **No check runs inside an open transaction.** `postUnit`, the intake, and the lander commit before each
  run and read the state again after it (the intake with `stillChecking`, the lander with `stillLanding`).
- **The live states of a submission** are in one constant, `LIVE_SUBMISSION_STATES` (`src/states.ts`,
  Task 5): `queued`, `checking`, `accepted`, `waiting`, `landing`. Each query that asks "is the unit held by
  a submission" uses it. Today two queries in `src/events.ts` (`endLease` and the `verdict.recorded` case)
  write the list inline.
- Commit trailers on each landed owner change: `Swarm-Change`, `Swarm-Account`, `Swarm-Patch`. A revert
  adds `Swarm-Reverts: <unit id>`.
- **The plan file and the code hold no literal invisible character.** A test or a regex writes each such
  character with an escape (`\u202E`, `\u{3164}`).
- **A change to a plan 1 test** is made only where a task names the exact edit. The table "Edits to plan 1
  tests" lists each one.

## Review Focus

The five failure modes that are most probable to hurt a user of stage 1. Each line has a test in the task
that owns the code.

1. **A patch lands although its unit got a stop.** A withdraw during the check or during the gate run of
   the batch must keep the patch out of `main`, and the stop must not deadlock with the intake. (Task 5,
   "does not record the verdict of a check that ends after a stop" and "records no verdict and does not
   deadlock when a stop takes the project lock while the intake records"; Task 14, "does not land a patch
   whose unit got a stop during the gate run".)
2. **The lander blames the wrong patch, or blames a patch for a flake, a fault, or a broken main.** (Task 11:
   the interaction at position 3 with exactly 6 runs; the `INCONCLUSIVE` test; the unstable test; the fault
   test; plan 1's tests "stops and blames no patch when the head alone fails" and "stops when the regression
   run faults on the staging commit and on the head alone".)
3. **A check that cannot fail.** A unit whose tests already pass on the base, a run that does not report
   an expected test as passed, a run that rewrites a judge file or the harness, a run on another image than
   the one that the hub resolved. (Task 3, "refuses a unit whose check already passes on the base"; Task 4,
   the evidence tests.)
4. **A guard gap.** A dependency manifest or a build script deep below a permitted prefix, in any letter
   case; a file type that a contained path does not permit; a hidden character in a file or in a path.
   (Task 1, the name, type, and character tables; Task 2, the checker tests.)
5. **A hold that never ends, or two scope locks that overlap.** A repair window, a wait for a human, a late
   submission that takes a scope that another unit now holds, a submission that stays `queued` after a
   crash in the fault rule. (Task 7, the window and the late-submit tests; Task 8, the fault rule; Task 14,
   the stale test.)

## Test conventions and helpers

The conventions of plan 1 stay: a new schema and a new fixture repository for each test file; the clock
starts at `2026-01-01T00:00:00.000Z` and moves only by `advance`; test code uses the fields of `t` without
the prefix; `testCtx` builds `new LocalProcessChecker(f.repo, { sandbox: "none" })`. A test that needs a
set of units other than the fixture units makes its own `u = await testCtx()` and drops it at the end. A
test of the `docker` path goes in `test/checker.sandbox.test.ts`; it needs Docker and `node:24-slim`.

Plan 1 helpers that this plan uses as they are: `takeUnit`, `submitPatch`, `acceptedSubmission`,
`landUnit1`, `markChecking`, `FAULT`, `unitStatus`, `leaseState`, `submissionState`, `projectionRows`,
`wipeProjections` (`test/helpers/scenario.ts`); `pushCommitWith`, `pushForeignCommit`
(`test/helpers/repo.ts`); `lossyOnce`, `failBeforePush`, `notFastForwardOnce`, `alwaysRejects`
(`test/helpers/faults.ts`); `withPrivateTmp` (`test/helpers/tmp.ts`); `startHub`, `followSteps`, `workOn`,
`dumpProjections` (`test/helpers/e2e.ts`); `startTestServer`, `connect`, `call`, `callRaw`
(`test/helpers/wire.ts`). `followSteps` works in `<dir>/<unit id>-<lease seq>`, returns that path as `work`, and writes
`.swarm/lease.json` with `JSON.stringify(n.lease)` (read at `df6bfce`).

New helpers:

| Helper | File | Task | Signature and behavior |
|---|---|---|---|
| `spyChecker` | `test/helpers/faults.ts` | 4 | `(inner: CheckerBackend): { checker: CheckerBackend; submissionRuns: SubmissionCheckRequest[]; commitRuns: CommitCheckRequest[] }`. It records each request, then delegates. It sees only calls through it: the internal commit run of `checkSubmission` is not in `commitRuns` |
| `beforeRun` | `test/helpers/faults.ts` | 5 | `(inner: CheckerBackend, which: "submission" \| "commit", fn: () => Promise<unknown>): CheckerBackend`. Before the first call of that kind, it awaits `fn` one time. Then it delegates |
| `unitRow`, `projectLockWaiters` | `test/helpers/scenario.ts` | 5 | `unitRow(t, id): Promise<Record<string, any>>` (the `units` row). `projectLockWaiters(t): Promise<number>`: the count of rows of `pg_locks` with `locktype = 'advisory'`, `NOT granted`, the current database, and `objid::bigint = (hashtext(<project>)::bigint & 4294967295)` (run: it sees the waiter of `lockProject`) |
| `alertKinds` | `test/helpers/scenario.ts` | 6 | `(t): Promise<string[]>` (the `kind` of each `alerts` row, in `id` order) |
| `writeSub`, `EDITS` | `test/helpers/edits.ts` | 7 | `writeSub(dir)` writes `src/ops/sub.mjs` with `export default (a, b) => a - b;\n`. `EDITS = { mul: writeMul, mulWrong: writeMulAsAdd, sub: writeSub }` |
| `rejectedSubmission` | `test/helpers/scenario.ts` | 7 | `(t, account, edit): Promise<string>`. `submitPatch` with `t.f.makePatch(edit)`, then `processNextSubmission`; it throws unless the verdict is `REJECTED`; it returns the submission id |
| `alwaysFaults`, `latestVerdict` | `faults.ts`, `scenario.ts` | 8 | `alwaysFaults(): CheckerBackend` (both methods return `FAULT`). `latestVerdict(t, submission): Promise<Record<string, any>>` (the newest `verdicts` row) |
| `opUnit`, `breakerUnit`, `postOp` | `test/helpers/ops.ts` | 10 | See Task 10 |
| `scriptCommitRuns` | `test/helpers/faults.ts` | 11 | `(inner: CheckerBackend, script: Record<number, "fail" \| "fault">, failingTest: string): CheckerBackend`. It counts the `checkCommit` calls from 1. A call whose number is in `script` returns `REJECTED` (reason `test_failed`, one failure and one failed test with id `failingTest`) or `FAULT`. Each other call delegates. `checkSubmission` always delegates |
| `commitToMain`, `makePatchAt` | `test/helpers/repo.ts` | 12 | `commitToMain(f, edit, message): Promise<string>`: from a second clone at the head of `main`, it runs `edit` (which can delete files), commits all changes with `message`, pushes, and returns the commit. `makePatchAt(base, edit): Promise<Buffer>`: a new method of `FixtureRepo`, the same as `makePatch` with a checkout of `base` in place of `head` |
| `ownerPatch`, `landChange`, `setPublic` | `test/helpers/scenario.ts` | 12 | `ownerPatch(t, edit): Promise<string>` (`makePatchAt` at the head of `main`, then `ctx.store.put`; returns the hash). `landChange(t, edit, title): Promise<string>` (`ownerPatch`, `ownerChange` as `owner`, `landNext`; throws unless the result is a landed change; returns the change id). `setPublic(t)`: `landChange` with an edit that replaces `public = false` by `public = true` in `swarm/project.toml` |
| `unitArg` | `test/helpers/owner.ts` | 15 | `(spec: UnitSpec, bundle: { name: string; content: Buffer }[]): Record<string, unknown>`. The input form of one unit for `owner_post_units` (snake_case keys, bundle contents as UTF-8 text) |
| `drain`, `submitBytes`, `ownerChangeViaMcp`, `runAgentProcess` | `test/helpers/e2e.ts` | 17 | See Task 17 |

## Edits to plan 1 tests

The author checked the whole plan 1 suite (239 tests at `d48ba36`) against each task. Experiments in a
scratch clone (run): (1) the Task 3 rule plus the Task 7 change of the `verdict.recorded` projection, full
suite: 6 failures, which are rows 1, 2, 3, 6, 7, and the end-to-end repair test (it fails only because the
experiment had no repair grant; with Task 7 it passes, so it needs no edit). (2) A minimal fault rule of
Task 8: rows 8 and 9 fail as the table says, and the new test of row 9 passes. (3) A lander that lands each
accepted submission in one pass: rows 7 and 10 fail as the table says, and the repaired form of row 10
passes. No other plan 1 test broke in these runs. Rows 4 and 5 (Task 7) need the full late-submission code; they are
traced from the code, not run.

| # | Test file | Test | Task | Edit |
|---|---|---|---|---|
| 1 | `test/units.test.ts` | "refuses a bundle file name that leaves the directory, and a second post of an id" | 3 | Replace `unit1` by `unit3` in the two `postUnit(ctx, owner.id, unit1, [])` calls. Reason: a unit with `expect_on_base = fail` and no bundle is now refused (run) |
| 2 | `test/desk.test.ts` | "gives a unit whose dependency did not land only after the dependency landed" | 3 | Give the two posts their bundles: `postUnit(u.ctx, u.owner.id, dependent, [{ name: "sub.test.mjs", content: u.subTest }])` and `postUnit(u.ctx, u.owner.id, u.unit1, [{ name: "mul.test.mjs", content: u.mulTest }])` (run: it fails with the Task 3 rule, and passes with this edit) |
| 3 | `test/intake.test.ts` | "frees the unit after a rejection and records a typed dead entry" | 7 | `unitStatus` right after the rejection must be `"held"`. Then add `t.advance(1801);` and `await sweepHolds(ctx);` before `takeUnit(t, bob)`. The expected `dead` becomes `[{ reason: "rejected", tests: ["tests/units/U-calc-0001/mul.test.mjs::mul 2 3"] }]` |
| 4 | `test/submit.test.ts` | "refuses an upload and a submit on an expired lease" | 7 | Rename it to "refuses an upload on an expired lease, and takes the submit as a late submission". The last line becomes `await expect(submit(ctx, n.lease.token, { patchSha256, baseCommit: f.head, localCheck: "passed" })).resolves.toMatchObject({ submission: expect.stringMatching(/^S-/) });` |
| 5 | `test/submit.test.ts` | "refuses a submit one second after the lease expired, before the expiry sweep runs" | 7 | Rename it to "expires on use a lease that is one second past its time, and takes the submit as a late submission". Delete the line `expect((await ctx.db.query("SELECT count(*) AS n FROM submissions")).rows[0].n).toBe(0);`. It needs: the submit resolves; `leaseState(t, n.lease.id)` is `"expired"`; the `submission.created` event has `late: true`. (Its plan 1 wrong build, no expiry on use, now gives a `submitted` lease and `late: false`.) |
| 6 | `test/lander.test.ts` | "rejects with reason interaction when the bundle does not apply on the new head" | 7 | `unitStatus(t, "U-calc-0001")` must be `"held"` (the repair window) |
| 7 | `test/lander.test.ts` | "rejects with reason interaction when a patch breaks landed work only on the new head" | 7, then 11 | Task 7: `unitStatus(u, "U-calc-0006")` must be `"held"`. Task 11 (a failing batch of 2 needs the search): both patches are now in one batch. The first two `landNext` lines become `expect(await landNext(u.ctx)).toEqual({ kind: "rejected", submission: s6 });` then `expect(await landNext(u.ctx)).toMatchObject({ kind: "landed", submission: s1 });`. The third line (`idle`) stays |
| 8 | `test/intake.test.ts` | "puts a submission back after a fault, 2 times at most" | 8 | Delete it. The fault-rule tests of Task 8 replace it (run: it fails with `{ kind: 'stopped' }`) |
| 9 | `test/intake.test.ts` | "counts an exception of the checker as a fault" | 8 | Replace it by "counts an exception of the checker as a fault, and after 2 faults with a passing base gives REJECTED resource": the checker is `{ checkSubmission: async () => { throw new Error("git broke"); }, checkCommit: (r) => ctx.checker.checkCommit(r) }`; the first call gives `{ kind: "fault" }`, state `queued`, `fault_count` 1; the second call gives `{ kind: "checked", submission, verdict: "REJECTED" }` with the verdict `REJECTED` `resource` (run: the old test fails with `{ kind: 'stopped' }`, the new one passes) |
| 10 | `test/lander.test.ts` | "sends a patch back with the new head as its base when main moved" | 10 | Move the line `expect(await landNext(ctx)).toMatchObject({ kind: "landed" });` to just after the first `acceptedSubmission` and before the second one (run: with a batch the old order gives `idle` in place of `requeued`; the new order passes) |
| 11 | `test/helpers/faults.ts` | `wrapRepo`, `failsToApplyOnce`, `bundleFailsOnce` | 9, 10 | Task 9: `wrapRepo` also delegates `buildChain` and `makeRevertPatch`. Task 10: `failsToApplyOnce` and `bundleFailsOnce` wrap `buildChain`. The first call returns `{ ok: false, failedItem: 0, failedPatch: 0 }` and `{ ok: false, failedItem: 0, failedPatch: 1 }` |

Plan 1 tests that stay as they are, with a reason that a reader can check: "rejects with reason resource
when the regression run faults only with the patch" (Task 11: the gate faults 2 times, the tip passes, the
repeat faults 2 times, the run alone faults 2 times, so the result is `rejected` with reason `resource`);
"stops when the regression run faults on the staging commit and on the head alone" (Task 11: the tip faults
2 times, so `base_fails`); "lets the agent repair a rejected patch on a new lease" (end to end; Task 7 gives
the repair lease to the account in a new session); the four foreign-commit tests of the lander (Task 13
keeps the strict rule).

---

### Task 1: Path classes and the complete static guard

Spec 7.2, 11.2 step 3, 14.1.

**Files:**
- Modify: `src/manifest.ts`, `src/guard.ts`, `fixtures/calc/swarm/project.toml`
- Test: `test/guard.test.ts` (add tests)

**Interfaces:**
- Consumes: `ChangedPath`, `normalizePrefix`, `prefixMatches`, `isPlainPath`.
- Produces:

```ts
// src/manifest.ts
export interface CheckDefinition { id: string; image: string; command: string[]; timeoutS: number }   // as plan 1
export interface ContainedPath { prefix: string; types: string[] }
export interface Manifest {
    projectId: string; mainBranch: string; public: boolean; judgeRoot: string;
    forbidden: string[]; forbiddenNames: string[]; judge: string[]; protectedPaths: string[];
    contained: ContainedPath[];                     // was string[]; no code outside src/manifest.ts reads it (run: grep)
    checks: Record<string, CheckDefinition>; regressionCheck: string;
}
// src/guard.ts
export type PathClass = "contained" | "native" | "protected" | "judge" | "forbidden";
export const PATH_CLASS_ORDER: readonly PathClass[];   // ["contained", "native", "protected", "judge", "forbidden"], least strict first
export function classifyPath(path: string, m: Manifest): PathClass;
export function hasControlChars(bytes: Buffer): boolean;
export function hasHiddenNameChars(path: string): boolean;
export type GuardCode = "outside_scope" | "judge_path" | "forbidden_path" | "forbidden_name" | "file_type"
    | "bad_mode" | "binary" | "too_large" | "control_chars" | "empty_diff";
export type GuardResult =
    | { ok: true; pathClass: PathClass }
    | { ok: false; reason: "guard" | "empty"; code: GuardCode; path?: string };
export function staticGuard(changes: ChangedPath[], unit: { scopeWrite: string[] }, m: Manifest,
    opts?: { contents?: ReadonlyMap<string, Buffer>; owner?: boolean }): GuardResult;
```

**Decisions:**

- New manifest keys in `[paths]`: `forbidden_names` (required, an array of names) and `contained` (an
  array of inline tables `{ prefix, types }`). smol-toml parses this form (run). A name has 1 to 100
  characters, no `/`, no `\0`, and is not `.` or `..`. A type matches `^\.[A-Za-z0-9][A-Za-z0-9._-]*$`. A
  contained path has 1 or more types. A bad value throws an `Error` that names the field (for example
  `manifest: paths.contained.0.types: ...`). The zod schema stays a `strictObject`.
- `fixtures/calc/swarm/project.toml`, section `[paths]`, becomes (the section `[checks.default]` keeps its
  `image = "node:24-slim"`):

```toml
[paths]
forbidden = ["swarm/", ".github/", "package.json", "package-lock.json", ".gitattributes", ".gitmodules"]
forbidden_names = ["package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml",
    ".npmrc", "build.rs", "Cargo.toml", "Cargo.lock", "Makefile", "GNUmakefile", "binding.gyp", ".claude",
    ".mcp.json", "CLAUDE.md", "AGENTS.md", ".gitattributes", ".gitmodules"]
judge = ["tests/"]
protected = ["bin/"]
contained = [{ prefix = "data/", types = [".json"] }]
```

- **`classifyPath`**, strictest rule first: `forbidden` if the path is not a plain path
  (`isPlainPath`), or `hasHiddenNameChars(path)`, or a `forbidden` prefix matches it, or **any segment** of
  the path (a directory or the file) equals a forbidden name **after ASCII lower case** of both; else
  `judge` if a judge prefix matches; else `protected` if a protected prefix matches; else `contained` if a
  contained prefix matches; else `native`. Ruling: a name matches any segment, because agent configuration
  is a directory (`.claude/`) as often as a file; and the compare ignores the case of ASCII letters,
  because GNU make reads `makefile` and a case-insensitive file system (macOS) reads `Package.json` as
  `package.json` (the macOS behavior is NOT TRACED; the gate reviewer reasoned it). ASCII lower case is
  `s.replace(/[A-Z]/g, (c) => c.toLowerCase())` (run: `src/ops/d/Package.json`, `src/ops/makefile`,
  `src/ops/MAKEFILE`, and `src/ops/GNUmakefile` match; `src/ops/mul.mjs` does not).
- **Hidden characters.** One pattern, written with escapes only:
  `HIDDEN = /[\p{Cc}\p{Cf}\u{2028}\u{2029}\u{115F}\u{1160}\u{3164}\u{FFA0}\u{180E}]/u` (the categories
  Cc and Cf, the line and paragraph separators, and the invisible letters).
  - `hasControlChars(bytes)` is true when `new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })`
    throws (bytes that are not UTF-8), or when the text has a character of `HIDDEN` other than tab, LF, and
    CR (the pattern `/(?![\t\n\r])[...]/u`). With `ignoreBOM: true` a leading U+FEFF stays in the text and
    is refused (run: U+00AD, U+061C, U+180E, U+2028, U+2029, U+3164, U+115F, U+1160, U+FFA0, U+202E,
    U+200B, U+2066, U+0000, U+001B, U+007F, U+0085, U+000B, U+000C, a leading BOM, and the byte `0xff` are
    refused; tab, LF, CR, `é`, space, U+00A0, and U+4E2D pass).
  - `hasHiddenNameChars(path)` is true when the path has any character of `HIDDEN`, tab, LF, and CR
    included (run: a name with LF, with tab, or with U+202E is refused; `src/ops/a b.mjs` and `src/é.mjs`
    pass).
  - `\p{Cf}` also refuses U+200C (zero width non-joiner) and U+200D (zero width joiner), in a file and in
    a name, for each path class (the gate reviewer ran U+200D). Ruling (controller, N3): keep this refusal
    in stage 1; Persian text and emoji sequences are refused; a project setting for data files can come
    later. The guard refuses such a path with `forbidden_path`. Ruling: spec 11.2 names hidden characters
    in file content; a file name is shown to reviewers and owners the same way, so the same rule applies.
- **Guard order.** `empty_diff` first. Then for each path, in path order: `forbidden_path` (not plain, a
  hidden character in the name, or a forbidden prefix), `forbidden_name`, `judge_path`, `outside_scope`,
  `file_type`, `bad_mode`, `binary`, `too_large`, `control_chars`. The guard returns the first refusal.
- **`file_type`:** a path of class `contained` with status `A` or `M` must end with one of the types of its
  contained prefix. The match is case-sensitive. A delete (`D`) is always permitted.
- **`control_chars`:** for each path that has an entry in `opts.contents`, `hasControlChars` decides. The
  caller gives the content of each text file (Task 2).
- **`pathClass`** of an accepted patch is the strictest class of all its changed paths, deletes included,
  by `PATH_CLASS_ORDER`.
- **Owner mode** (`opts.owner`, spec 12.3): the guard skips `forbidden_name`, `judge_path`,
  `outside_scope`, `file_type`, and the forbidden-prefix part of `forbidden_path`. It keeps `empty_diff`,
  the plain-path and hidden-name part of `forbidden_path`, `bad_mode`, `binary`, `too_large`, and
  `control_chars`. Ruling: spec 12.3 says that an owner change "skips the scope rule" and "can change judge
  paths and forbidden paths"; the other rules protect the tree from a bad file, which an owner change must
  not add either.

- [ ] **Step 1: Write the failing test** (add to `test/guard.test.ts`; `m`, `add` are the plan 1 ones)

```ts
const wide = { scopeWrite: ["src/ops/", "data/", "bin/", "lib/"] };

it("parses the path classes of the fixture manifest", () => {
    expect(m.forbiddenNames).toContain("build.rs");
    expect(m.forbiddenNames).toContain("GNUmakefile");
    expect(m.protectedPaths).toEqual(["bin/"]);
    expect(m.contained).toEqual([{ prefix: "data/", types: [".json"] }]);
});

it.each([
    [`contained = [{ prefix = "data/" }]`, /paths\.contained/],
    [`contained = [{ prefix = "data/", types = ["json"] }]`, /paths\.contained/],
])("refuses the manifest line %s", (line, error) => {
    const text = readFileSync("fixtures/calc/swarm/project.toml", "utf8").replace(/^contained = .*$/m, line);
    expect(() => parseManifest(text)).toThrow(error);
});

it.each([
    ["swarm/check.mjs", "forbidden"],
    ["src/ops/package.json", "forbidden"],
    ["src/ops/x/Package.json", "forbidden"],
    ["lib/.claude/settings.json", "forbidden"],
    ["tests/base/add.test.mjs", "judge"],
    ["bin/calc.mjs", "protected"],
    ["data/a.json", "contained"],
    ["src/ops/add.mjs", "native"],
    ["README.md", "native"],
])("classifies %s as %s", (path, pathClass) => {
    expect(classifyPath(path, m)).toBe(pathClass);
});

it.each([
    ["src/ops/deep/package.json", "forbidden_name"],
    ["src/ops/x/Package.json", "forbidden_name"],
    ["src/ops/makefile", "forbidden_name"],
    ["src/ops/GNUmakefile", "forbidden_name"],
    ["src/ops/build.rs", "forbidden_name"],
    ["lib/.claude/settings.json", "forbidden_name"],
    ["lib/x/Makefile", "forbidden_name"],
    ["src/ops/a\u202Eb.mjs", "forbidden_path"],
    ["src/ops/a\nb.mjs", "forbidden_path"],
    ["data/level.js", "file_type"],
    ["data/deep/level.JSON", "file_type"],
])("refuses %j with %s", (path, code) => {
    expect(staticGuard([add(path)], wide, m)).toEqual({ ok: false, reason: "guard", code, path });
});

it.each([
    [["data/level.json"], "contained"],
    [["src/ops/mul.mjs"], "native"],
    [["data/a.json", "src/ops/mul.mjs"], "native"],
    [["bin/calc.mjs", "data/a.json"], "protected"],
])("records the strictest class of %j as %s", (paths, pathClass) => {
    expect(staticGuard(paths.map((p) => add(p)), wide, m)).toEqual({ ok: true, pathClass });
});

it("permits the delete of a file whose type the contained path does not permit", () => {
    expect(staticGuard([add("data/old.txt", { status: "D", mode: "000000" })], wide, m)).toEqual({ ok: true, pathClass: "contained" });
});

it.each([
    ["a right-to-left override", Buffer.from("a\u202Eb\n")],
    ["a zero-width space", Buffer.from("a\u200Bb\n")],
    ["a soft hyphen", Buffer.from("a\u00ADb\n")],
    ["an Arabic letter mark", Buffer.from("a\u061Cb\n")],
    ["a line separator", Buffer.from("a\u2028b\n")],
    ["a Hangul filler letter", Buffer.from("const a\u{3164} = 1;\n")],
    ["a leading byte order mark", Buffer.from("\uFEFFexport default 1;\n")],
    ["an escape character", Buffer.from("a\u001b[31mb\n")],
    ["bytes that are not UTF-8", Buffer.from([0x61, 0xff, 0x0a])],
])("refuses a text file with %s", (_name, content) => {
    const contents = new Map([["src/ops/mul.mjs", content]]);
    expect(staticGuard([add("src/ops/mul.mjs")], wide, m, { contents }))
        .toEqual({ ok: false, reason: "guard", code: "control_chars", path: "src/ops/mul.mjs" });
});

it("accepts tabs, carriage returns, a no-break space, and accented letters", () => {
    const contents = new Map([["src/ops/mul.mjs", Buffer.from("a\tb\r\n\u00A0é\n")]]);
    expect(staticGuard([add("src/ops/mul.mjs")], wide, m, { contents })).toEqual({ ok: true, pathClass: "native" });
});

it("lets an owner change touch judge and forbidden paths, and keeps the other rules", () => {
    const none = { scopeWrite: [] };
    expect(staticGuard([add("swarm/project.toml", { status: "M" }), add("tests/base/x.test.mjs")], none, m, { owner: true }))
        .toEqual({ ok: true, pathClass: "forbidden" });
    expect(staticGuard([add("tests/base/x.test.mjs")], none, m, { owner: true })).toEqual({ ok: true, pathClass: "judge" });
    expect(staticGuard([add("src/link", { mode: "120000" })], none, m, { owner: true })).toMatchObject({ ok: false, code: "bad_mode" });
    expect(staticGuard([add("src/a\u202Eb")], none, m, { owner: true })).toMatchObject({ ok: false, code: "forbidden_path" });
    expect(staticGuard([], none, m, { owner: true })).toMatchObject({ ok: false, code: "empty_diff" });
});
```

Wrong builds that these tests catch. A name check only at the root of the tree: `src/ops/deep/package.json`
passes. A name check on the last segment only: `lib/.claude/settings.json` passes. A compare with case:
`Package.json` and `makefile` pass. A class from the prefix alone: `data/level.js` passes. Types compared
with no case: `level.JSON` passes. A class taken from the first path in path order: `["data/a.json",
"src/ops/mul.mjs"]` gives `contained`. The first version's character list: the soft hyphen, the Arabic
mark, the line separator, and U+3164 pass (gate run). A decoder with no `ignoreBOM`: the leading BOM
passes. No name rule: the U+202E and LF names pass (gate run). An owner mode that skips all rules: the
symbolic link passes.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/guard.test.ts` — FAIL, `classifyPath` is not
  exported, and `m.forbiddenNames` is undefined.
- [ ] **Step 3: Implement** the manifest schema, the fixture manifest, `classifyPath`, `HIDDEN`,
  `hasControlChars`, `hasHiddenNameChars`, the new guard order, and owner mode.
- [ ] **Step 4: Run** — `npx vitest run test/guard.test.ts && npm run typecheck` — all passed, also the
  plan 1 tests of the file. Prove three wrong builds of the list (Global Constraints).
- [ ] **Step 5: Commit**

```bash
git add src/manifest.ts src/guard.ts fixtures/calc/swarm/project.toml test/guard.test.ts
git commit -m "feat: path classes, names at any depth and in any case, file types, hidden characters"
```

---

### Task 2: The guard in the checker

Spec 7.4 (`path_class` of a submission), 11.2 step 3. The column `verdicts.path_class` exists (migration
`005b_verdict_path_class.sql`), the projection of `verdict.recorded` writes it, and `status()` returns it as
`pathClass`. This task adds no migration and no column on `submissions`.

**Files:**
- Modify: `src/check/localChecker.ts`, `src/check/verdict.ts`
- Test: `test/checker.test.ts`, `test/intake.test.ts` (add tests)

**Interfaces:**
- Consumes: `staticGuard`, `PathClass`, `MAX_FILE_BYTES`, `RepositoryBackend.readFile`.
- Produces: `VerdictRecord.pathClass?: PathClass` (was `"native"`).

**Decisions:**
- In `checkSubmission`, after `diffPaths` and before `staticGuard`: read with `repo.readFile(built.commit,
  path)` the content of each changed path with status `A` **or `M`**, mode `100644`, `binary` false, and
  `size` not over `MAX_FILE_BYTES`. Pass the map as `opts.contents`. Still no project code runs before the
  guard.
- The verdict of a patch that passed the guard carries the `pathClass` of the guard (as now).
- Ruling: the class of a submission is the `path_class` of its newest `ACCEPTED` verdict. A new column on
  `submissions` would hold the same value twice. Task 14 reads it from `verdicts`.

- [ ] **Step 1: Write the failing test**

In `test/checker.test.ts` (with the plan 1 `req` and `beforeEach`):

```ts
it("refuses a new text file with a hidden character, before any project code runs", async () => {
    const patch = await f.makePatch(async (dir) => {
        await writeFile(join(dir, "src/ops/mul.mjs"), "export default (a, b) => a * b; // \u202E\n");
    });
    expect(await ctx.checker.checkSubmission(req(patch)))
        .toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "control_chars" });
});

it("refuses a modified text file with a hidden character", async () => {
    const patch = await f.makePatch(async (dir) => {
        await writeFile(join(dir, "src/ops/add.mjs"), "export default (a, b) => a + b; // \u202E\n");
    });
    const v = await ctx.checker.checkSubmission(req(patch, { unit: { id: "U-calc-0003", scopeWrite: ["src/ops/"] }, bundle: null }));
    expect(v).toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "control_chars" });
});

it("refuses a dependency manifest deep in the scope", async () => {
    const patch = await f.makePatch(async (dir) => {
        await mkdir(join(dir, "src/ops/deep"), { recursive: true });
        await writeFile(join(dir, "src/ops/deep/package.json"), "{}\n");
    });
    const v = await ctx.checker.checkSubmission(req(patch, { unit: { id: "U-calc-0003", scopeWrite: ["src/ops/"] }, bundle: null }));
    expect(v).toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "forbidden_name" });
});

it("reports the class of a patch on a contained path", async () => {
    const patch = await f.makePatch(async (dir) => {
        await mkdir(join(dir, "data"), { recursive: true });
        await writeFile(join(dir, "data/level.json"), "{}\n");
    });
    const v = await ctx.checker.checkSubmission(req(patch, { unit: { id: "U-calc-0005", scopeWrite: ["data/"] }, bundle: null }));
    expect(v).toMatchObject({ class: "ACCEPTED", pathClass: "contained" });
});
```

In `test/intake.test.ts`:

```ts
it("gives the author the path class of the patch in the status", async () => {
    const s = await acceptedSubmission(t, ann, writeMul);
    const st = await status(ctx, ann.id, (await join(ctx, ann.id, joinInput)).session, { submissionId: s });
    expect(st.submissions[0].verdict).toMatchObject({ class: "ACCEPTED", pathClass: "native" });
});
```

Wrong builds. A checker that does not read the contents: the two hidden-character tests are `ACCEPTED`. A
checker that reads the contents only for status `A`: the modified-file test is `ACCEPTED`. A guard that
always returns `native`: the contained test fails. (The intake test passes on plan 1 code; it guards that
the wider type still reaches the status.)

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/checker.test.ts` — FAIL.
- [ ] **Step 3: Implement** the content map and the wider type.
- [ ] **Step 4: Run** — `npx vitest run test/checker.test.ts test/intake.test.ts && npm run typecheck` — all
  passed. Prove the first two wrong builds.
- [ ] **Step 5: Commit**

```bash
git add src/check/localChecker.ts src/check/verdict.ts test/checker.test.ts test/intake.test.ts
git commit -m "feat: hidden characters checked in the checker, all path classes in the verdict"
```

---

### Task 3: Check the check at posting time

Spec 11.3, 11.4 rule 1, 14.2 (the refusals of the desk).

**Files:**
- Create: `migrations/010_base_checks.sql`
- Modify: `src/units.ts`, `src/events.ts` (`unit.posted` data; new event `bundle.base_checked`),
  `src/ledger.ts` (`base_checks` joins `PROJECTION_TABLES`), `src/errors.ts`, `test/units.test.ts` and
  `test/desk.test.ts` (rows 1 and 2 of the table above)
- Test: `test/units.test.ts` (add tests)

**Interfaces:**
- Consumes: `ctx.checker.checkCommit`, `RepositoryBackend.buildCommit`, `makeAddPatch`.
- Produces:

```ts
// src/units.ts
export interface BaseCheck { class: "ACCEPTED" | "REJECTED"; failedTests: string[] }
export type BaseOutcome = { ok: true; expectedTests: string[]; baseCheck: BaseCheck | null }
    | { ok: false; code: "bundle" | "passes_on_base" | "fails_on_base" | "base_check" };
export function judgeBaseRun(input: { unitId: string; expectOnBase: "fail" | "pass"; judgeRoot: string;
    run: VerdictRecord | null }): BaseOutcome;        // the table below; null means "no bundle, no run"
export function checkOnBase(ctx: Ctx, input: { unitId: string; expectOnBase: "fail" | "pass";
    check: CheckDefinition; base: string; bundle: Buffer | null; judgeRoot: string }):
    Promise<{ expectedTests: string[]; baseCheck: BaseCheck | null }>;   // throws DomainError(outcome.code)
// postUnit keeps its plan 1 arguments, runs checkOnBase at the head of main, and its reply gains a field:
export function postUnit(ctx: Ctx, actor: string, spec: UnitSpec, bundleFiles: { name: string; content: Buffer }[]):
    Promise<{ unit: string; bundleSha256: string | null; expectedTests: string[] }>;
// src/errors.ts: DomainCode gains "passes_on_base" | "fails_on_base" | "base_check"
```

- Event `bundle.base_checked`, subject the unit id, data `{ baseCommit: string; bundleSha256: string;
  class: "ACCEPTED" | "REJECTED"; failedTests: string[] }`. The data of `unit.posted` gains
  `expectedTests: string[]`.
- Table `base_checks` (a projection): `base_commit TEXT`, `bundle_sha256 TEXT`, `class TEXT NOT NULL`,
  `failed_tests JSONB NOT NULL`, `seq BIGINT NOT NULL`, `PRIMARY KEY (base_commit, bundle_sha256)`. The
  projection inserts with `ON CONFLICT (base_commit, bundle_sha256) DO NOTHING` (run: the second insert of
  a pair changes nothing). Column `units.expected_tests TEXT[] NOT NULL DEFAULT '{}'`.

**Decisions:**

- **The run is synchronous, in `postUnit`.** Ruling: the refusal of exit test 6 is then the reply of the
  post call, and the design gives the owner no other channel for it in stage 1. The run happens before the
  transaction that records the unit. Plan 3 can move it to the worker if a GitHub run is too slow for one
  tool call; `checkOnBase` is the seam.
- `checkOnBase` builds `buildCommit(base, [bundle])` and runs `checkCommit` with the check of the unit
  (`Object.hasOwn(manifest.checks, spec.check)` is already true after validation), then applies
  `judgeBaseRun`. `dir` is `<judgeRoot>/units/<unit id>/`. "Under dir" means that a test id starts with
  `dir`. An exception of the checker counts as a `FAULT`. Task 8 uses `judgeBaseRun` at check time, so the
  two times apply one table.

| `expect_on_base` | Bundle | Result of the run on the base | Outcome |
|---|---|---|---|
| `fail` | none | no run | `bundle`. Ruling: a unit that must fail on the base needs tests that fail; without a bundle the base is green by the gate |
| `pass` | none | no run | ok, `expectedTests: []`, `baseCheck: null` |
| `fail` | yes | `ACCEPTED` | `passes_on_base` |
| `fail` | yes | `REJECTED` `test_failed` with 1 or more failed ids under `dir` | ok |
| `fail` | yes | any other `REJECTED`, or `FAULT` | `base_check` |
| `pass` | yes | `ACCEPTED` | ok |
| `pass` | yes | `REJECTED` `test_failed` | `fails_on_base` |
| `pass` | yes | any other `REJECTED`, or `FAULT` | `base_check` |

- `expectedTests` is the list of test ids under `dir` that the run reported, in report order. An empty list
  for a unit with a bundle gives `bundle`. Ruling: spec 11.4 says that "the same run records
  `expected_tests`" and does not say which tests; the tests of the bundle are the acceptance tests of the
  unit, and the regression gate covers the rest.
- Order in `postUnit`: the plan 1 checks (with the bundle name rule `^[A-Za-z0-9._-]{1,100}$`), `exists`,
  the bundle patch, then `checkOnBase`, then one transaction with `unit.posted` and (if a run happened)
  `bundle.base_checked`.
- `makeAddPatch` gives `DomainError("exists")` for a path that is in the base tree (it reads the tree with
  `git ls-tree`). `postUnit` turns it into `DomainError("bundle", "the bundle changes an existing file")`
  (spec 11.3).

- [ ] **Step 1: Write the failing test** (add to `test/units.test.ts`; also make rows 1 and 2 of the table
  "Edits to plan 1 tests")

```ts
const addAgain = Buffer.from(`export const tests = { "add 1 1": { args: ["add", "1", "1"], expected: "2" } };\n`);
const broken = Buffer.from("export const tests = {\n");

it("refuses a unit whose check already passes on the base, and records nothing", async () => {
    const { ctx, owner, unit1 } = t;
    const before = (await readEvents(ctx.db, { limit: 10000 })).length;
    await expect(postUnit(ctx, owner.id, { ...unit1, id: "U-calc-0008", scopeWrite: ["src/ops/neg.mjs"] },
        [{ name: "add.test.mjs", content: addAgain }])).rejects.toMatchObject({ code: "passes_on_base" });
    expect((await readEvents(ctx.db, { limit: 10000 })).length).toBe(before);
});

it("records the expected tests and the run on the base", async () => {
    const { ctx, f, owner, unit1, mulTest } = t;
    const r = await postUnit(ctx, owner.id, unit1, [{ name: "mul.test.mjs", content: mulTest }]);
    expect(r.expectedTests).toEqual(["tests/units/U-calc-0001/mul.test.mjs::mul 2 3"]);
    expect((await ctx.db.query("SELECT expected_tests FROM units WHERE id = 'U-calc-0001'")).rows[0].expected_tests)
        .toEqual(["tests/units/U-calc-0001/mul.test.mjs::mul 2 3"]);
    expect((await ctx.db.query("SELECT base_commit, bundle_sha256, class FROM base_checks")).rows)
        .toEqual([{ base_commit: f.head, bundle_sha256: r.bundleSha256, class: "REJECTED" }]);
});

it("refuses a unit that must fail on the base and has no bundle", async () => {
    await expect(postUnit(t.ctx, t.owner.id, t.unit1, [])).rejects.toMatchObject({ code: "bundle" });
});

it("refuses a unit whose bundle does not load, because no test of the bundle failed", async () => {
    await expect(postUnit(t.ctx, t.owner.id, t.unit1, [{ name: "mul.test.mjs", content: broken }]))
        .rejects.toMatchObject({ code: "base_check" });
});

it("refuses a unit that must pass on the base when its bundle fails there", async () => {
    await expect(postUnit(t.ctx, t.owner.id, { ...t.unit3, id: "U-calc-0010" }, [{ name: "mul.test.mjs", content: t.mulTest }]))
        .rejects.toMatchObject({ code: "fails_on_base" });
});

it("refuses a bundle that changes a file that exists on main", async () => {
    const { ctx, f, owner, unit1, mulTest } = t;
    await pushCommitWith(f, "tests/units/U-calc-0001/mul.test.mjs", mulTest.toString("utf8"), "a judge file by another path");
    await expect(postUnit(ctx, owner.id, unit1, [{ name: "mul.test.mjs", content: mulTest }])).rejects.toMatchObject({ code: "bundle" });
});
```

Wrong builds. No run at posting time: the first test posts the unit. A build that takes each `REJECTED` as
"fails on the base": the broken bundle is posted (run of the fixture check: an import error of the bundle
gives no verdict file, so `verdict_missing`). A build that does not keep `expected_tests`: the second test
reads `{}`.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/units.test.ts` — FAIL.
- [ ] **Step 3: Implement** the migration, `judgeBaseRun`, `checkOnBase`, the new order of `postUnit`, the
  event and its projection, the error codes.
- [ ] **Step 4: Run** — `npx vitest run test/units.test.ts test/desk.test.ts test/submit.test.ts && npm run typecheck`
  — all passed. (Each test that posts the fixture units now makes 2 runs on the base in `none` mode, about
  0.3 s each. Run: one run of the fixture check takes about 200 ms.) Prove the first two wrong builds.
- [ ] **Step 5: Commit**

```bash
git add migrations/010_base_checks.sql src/units.ts src/events.ts src/ledger.ts src/errors.ts \
    test/units.test.ts test/desk.test.ts
git commit -m "feat: check the check at posting time, expected tests"
```

---

### Task 4: Positive evidence

Spec 11.2 step 6.

**Files:**
- Modify: `src/check/checker.ts`, `src/check/localChecker.ts`, `src/intake.ts`, `test/helpers/faults.ts`
  (`spyChecker`)
- Test: `test/checker.test.ts`, `test/checker.sandbox.test.ts`, `test/intake.test.ts` (add tests)

**Interfaces:**
- Consumes: `parseManifest`, `units.expected_tests`.
- Produces:

```ts
export interface CommitCheckRequest { commit: string; check: CheckDefinition; expectedTests?: string[] }
export interface SubmissionCheckRequest { baseCommit: string; patch: Buffer; bundle: Buffer | null;
    unit: { id: string; scopeWrite: string[] }; manifest: Manifest; check: CheckDefinition;
    expectedTests?: string[] }                                  // default []
export interface CheckerBackend {
    checkSubmission(req: SubmissionCheckRequest): Promise<VerdictRecord>;
    checkCommit(req: CommitCheckRequest): Promise<VerdictRecord>;   // was { commit; check }
}
// src/check/localChecker.ts: a new option for tests
constructor(repo: RepositoryBackend, options?: { sandbox?: SandboxMode; onDockerRun?: (args: string[]) => void });
```

**Decisions:**

- **Judge files.** After `materialize` and before the run, `checkCommit` parses `swarm/project.toml` of the
  materialized tree with `parseManifest` (hub code, no project code). No valid manifest gives `FAULT`. The
  watched files are each regular file whose path matches a judge prefix or a forbidden prefix, or has a
  segment that is a forbidden name (Task 1 compare). Thus the harness (`swarm/check.mjs`) is watched. Before
  the run, the checker walks the whole materialized tree (it comes from `git archive`, so each directory is
  readable) and hashes each watched file with SHA-256. After the run, it hashes each file of that list
  again and walks only the judge and forbidden prefixes for new files; a file or a directory that it cannot
  read after the run counts as changed. Ruling: the walk after the run must not enter a directory that the
  project code made unreadable outside the watched paths (plan 1's test "returns the verdict and removes
  its directories when the check makes a directory with mode 000" stays green). This is the same in both
  modes, because the `docker` mode mounts the work directory read-write at `/work`.
- **Tool chain, `docker` mode.** Before the run, the checker resolves the image with `docker image inspect
  --format {{.Id}} <image>` (the client environment of `dockerClientEnv`). A failure gives `FAULT`. It
  passes the id (`sha256:...`) to `docker run` in place of the tag (run: `docker run --rm --pull never
  --network none <id> node -e ...` runs). It calls `options.onDockerRun?.(args)` with the full argument
  list just before the spawn. After the run it resolves the tag again. A different id gives
  `toolchain_changed` (run: a re-tag changes the id of the tag). Ruling: in the container the tool chain is
  the image; the root file system of the container is read-only, so only a change of the tag on the host
  can change it, and a run by id makes the check use the image that the hub resolved.
- **Tool chain, `none` mode.** The program of `check.command[0]`: a value with a `/` is resolved against the
  run directory; else the first executable file of that name in the `PATH` of the run. Then `realpath`. The
  checker compares `ino`, `size`, `mtimeMs`, and `ctimeMs` of `lstat` before and after the run. Ruling: a
  full hash of the `node` binary takes about 0.5 s (run: 129.5 MB in 483 ms); a same-size rewrite that puts
  the old mtime back keeps `ino`, `size`, and `mtimeMs`, and still changes `ctimeMs` (run). A program that
  does not resolve gives `FAULT`, as plan 1.
- **The evidence rule.** A run that plan 1 accepts (no failed test, 1 or more passed tests, exit code 0) is
  `ACCEPTED` only if all of these are true, checked in this order. Else it is `REJECTED` with reason
  `test_failed` and these failures:

| Check | Failure |
|---|---|
| The watched files are the same set, with the same hashes | `{ name: "judge_changed", actual: <the first changed, added, or removed path in path order> }` |
| The tool chain is the same | `{ name: "toolchain_changed", actual: <the image tag, or the realpath> }` |
| Each id of `expectedTests` is reported with outcome `passed` | one `{ name: <id>, expected: "passed", actual: "missing" \| "skipped" }` for each id that is not |

- `checkSubmission` passes its `expectedTests` to its own commit run. The intake passes
  `units.expected_tests` of the unit in `runCheck`.
- The failures of the checker after this task: `verdict_missing`, `verdict_invalid`, `verdict_nonce`,
  `verdict_empty`, `verdict_no_passed`, `exit_code`, `disk_limit` (the repair pass of plan 1, with reason
  `resource`), and the three of the table above. The evidence rule runs only on a run that plan 1 accepts,
  so it never sees a `disk_limit` run.
- The image probe of this task is `docker image inspect`, which starts no container. The containers of the
  moved-tag test are started by the checker itself, so they have the labels of plan 1
  (`swarm-core.check=1`, `swarm-core.hub=<id>`) and `--rm`. The `docker build` of the test `beforeAll`
  starts no labelled container; `afterAll` removes its tag.

- [ ] **Step 1: Write the failing test**

In `test/checker.test.ts` (`none` mode):

```ts
const MUL = "tests/units/U-calc-0001/mul.test.mjs::mul 2 3";
const writer = (tests: string) => ["node", "-e", `require("fs").writeFileSync(process.env.SWARM_VERDICT_FILE, `
    + `JSON.stringify({schema:"swarm-verdict/1",nonce:process.env.SWARM_NONCE,tests:${tests}}))`];
const check = (command: string[]) => ({ id: "x", image: "node:24-slim", command, timeoutS: 20 });

it("rejects a run that does not report an expected test", async () => {
    const v = await ctx.checker.checkSubmission(req(await f.makePatch(writeMul), {
        expectedTests: [MUL, "tests/units/U-calc-0001/mul.test.mjs::mul 0 7"] }));
    expect(v).toMatchObject({ class: "REJECTED", reason: "test_failed",
        failures: [{ name: "tests/units/U-calc-0001/mul.test.mjs::mul 0 7", expected: "passed", actual: "missing" }] });
});

it("rejects a run that reports an expected test as skipped", async () => {
    const v = await ctx.checker.checkCommit({ commit: f.head, check: check(writer(`[{id:"x",outcome:"skipped"},{id:"y",outcome:"passed"}]`)),
        expectedTests: ["x"] });
    expect(v).toMatchObject({ class: "REJECTED", reason: "test_failed", failures: [{ name: "x", expected: "passed", actual: "skipped" }] });
});

it("accepts a run that reports each expected test as passed", async () => {
    expect(await ctx.checker.checkSubmission(req(await f.makePatch(writeMul), { expectedTests: [MUL] })))
        .toMatchObject({ class: "ACCEPTED" });
});

it.each([
    ["tests/base/add.test.mjs", "../../tests/base/add.test.mjs"],
    ["swarm/check.mjs", "../../swarm/check.mjs"],
])("rejects a run that changes %s", async (file, target) => {
    const patch = await f.makePatch(async (dir) => {
        await writeFile(join(dir, "src/ops/mul.mjs"), `import { appendFileSync } from "node:fs";\n`
            + `appendFileSync(new URL(${JSON.stringify(target)}, import.meta.url), "\\n");\n`
            + "export default (a, b) => a * b;\n");
    });
    expect(await ctx.checker.checkSubmission(req(patch)))
        .toMatchObject({ class: "REJECTED", reason: "test_failed", failures: [{ name: "judge_changed", actual: file }] });
});

it("rejects a run whose tool rewrites itself with the same size and the old mtime, and accepts the same tool without the rewrite", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tool-"));
    const body = (rewrite: boolean) => `#!/usr/bin/env node\nimport { readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";\n`
        + `writeFileSync(process.env.SWARM_VERDICT_FILE, JSON.stringify({ schema: "swarm-verdict/1", nonce: process.env.SWARM_NONCE, tests: [{ id: "t", outcome: "passed" }] }));\n`
        + (rewrite ? `const me = new URL(import.meta.url).pathname; const st = statSync(me);\n`
            + `writeFileSync(me, readFileSync(me, "utf8").replace("// MARK" + "-A", "// MARK" + "-B")); utimesSync(me, st.atime, st.mtime);\n` : "")
        + "// MARK-A\n";
    const tool = join(dir, "tool.mjs"), calm = join(dir, "calm.mjs");
    await writeFile(tool, body(true), { mode: 0o755 });
    await writeFile(calm, body(false), { mode: 0o755 });
    for (const file of [tool, calm]) await utimes(file, 1700000000, 1700000000);   // a whole second, so the old mtime comes back exactly
    expect(await ctx.checker.checkCommit({ commit: f.head, check: check([tool]) }))
        .toMatchObject({ class: "REJECTED", failures: [{ name: "toolchain_changed", actual: await realpath(tool) }] });
    expect(await ctx.checker.checkCommit({ commit: f.head, check: check([calm]) })).toMatchObject({ class: "ACCEPTED" });
});
```

In `test/checker.sandbox.test.ts` (`docker` mode; `beforeAll` builds a second image with `docker build -t
swarm-test-other:1 -` from the text `FROM node:24-slim\nLABEL swarm.test=1\n`, which needs no network
(run), and runs `docker tag node:24-slim swarm-test-tool:1`; `afterAll` removes both tags):

```ts
const slow = ["node", "-e", `setTimeout(() => require("fs").writeFileSync(process.env.SWARM_VERDICT_FILE, JSON.stringify(`
    + `{schema:"swarm-verdict/1",nonce:process.env.SWARM_NONCE,tests:[{id:"t",outcome:"passed"}]})), 3000)`];

it("runs the image by the id that the hub resolved, not by its tag", async () => {
    const id = (await promisify(execFile)("docker", ["image", "inspect", "--format", "{{.Id}}", "swarm-test-tool:1"])).stdout.trim();
    let args: string[] = [];
    const docker = new LocalProcessChecker(f.repo, { sandbox: "docker", onDockerRun: (a) => { args = a; } });
    await docker.checkCommit({ commit: f.head, check: { id: "x", image: "swarm-test-tool:1", command: ["node", "-e", "0"], timeoutS: 30 } });
    expect(id).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(args).toContain(id);
    expect(args).not.toContain("swarm-test-tool:1");
});

it("rejects a run when the tag of its image moves to another image during the run; twin: with no move, it accepts", async () => {
    let name = "";
    const docker = new LocalProcessChecker(f.repo, { sandbox: "docker", onDockerRun: (a) => { name = a[a.indexOf("--name") + 1]; } });
    const check = { id: "x", image: "swarm-test-tool:1", command: slow, timeoutS: 30 };
    const moved = docker.checkCommit({ commit: f.head, check });
    await expect.poll(async () => name !== "" && (await promisify(execFile)("docker", ["ps", "--filter", `name=${name}`, "--format", "{{.Names}}"])).stdout.includes(name),
        { timeout: 20000 }).toBe(true);
    await promisify(execFile)("docker", ["tag", "swarm-test-other:1", "swarm-test-tool:1"]);
    expect(await moved).toMatchObject({ class: "REJECTED", failures: [{ name: "toolchain_changed", actual: "swarm-test-tool:1" }] });
    await promisify(execFile)("docker", ["tag", "node:24-slim", "swarm-test-tool:1"]);
    expect(await docker.checkCommit({ commit: f.head, check })).toMatchObject({ class: "ACCEPTED" });
});
```

In `test/intake.test.ts`:

```ts
it("checks a submission against the expected tests of its unit", async () => {
    const spy = spyChecker(ctx.checker);
    await submitPatch(t, ann, await f.makePatch(writeMul));
    await processNextSubmission({ ...ctx, checker: spy.checker });
    expect(spy.submissionRuns.map((r) => r.expectedTests)).toEqual([["tests/units/U-calc-0001/mul.test.mjs::mul 2 3"]]);
});
```

Wrong builds. No expected-test check: the first test is `ACCEPTED`. A check that accepts `skipped`: the
second test is `ACCEPTED`. No hash compare: the judge-file and harness tests are `ACCEPTED` (run: the
fixture check exits 0 after the append; the gate reviewer also ran it on plan 1 code). A none-mode compare
of `size` and `mtimeMs` only: the self-rewrite test is `ACCEPTED` (run: only `ctimeMs` changes). A `docker`
run by tag: the id test sees the tag. A `docker` build with no second resolve: the moved-tag test is
`ACCEPTED`. An intake that passes `[]`: the spy sees `[[]]`.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/checker.test.ts test/checker.sandbox.test.ts test/intake.test.ts` — FAIL.
- [ ] **Step 3: Implement** the request types, the watch list, the hashes, the two tool-chain checks, the
  `onDockerRun` option, the evidence rule, the intake argument, `spyChecker`.
- [ ] **Step 4: Run** — the same command, then `npm run typecheck` — all passed. Prove the wrong builds of
  the list.
- [ ] **Step 5: Commit**

```bash
git add src/check/checker.ts src/check/localChecker.ts src/intake.ts test/helpers/faults.ts \
    test/checker.test.ts test/checker.sandbox.test.ts test/intake.test.ts
git commit -m "feat: positive evidence: expected tests, judge hashes, tool chain"
```

---

### Task 5: Unit stops, and the lock order

Spec 8.1 (stops and their effect), 8.2 (`withdrawn`), 10 rule 7, 14.2 (`owner_withdraw`, `owner_resume`).
Split from the first version's Task 5: this task has the stops of a unit and the lock order; Task 6 has
the switches, the alerts, and `updateUnit`.

**Files:**
- Create: `migrations/011_stops.sql`, `src/stops.ts`, `src/states.ts`, `src/limits.ts`
- Modify: `src/events.ts`, `src/desk.ts`, `src/submit.ts` (`SubmissionState`), `src/intake.ts` (the lock
  order), `src/http/app.ts` (`stopped` gives 409), `src/errors.ts`, `test/helpers/faults.ts` (`beforeRun`),
  `test/helpers/scenario.ts` (`unitRow`, `projectLockWaiters`)
- Test: `test/stops.test.ts`

**Interfaces:**
- Consumes: `record`, `withTx`, `takeInbox`, `stillChecking`.
- Produces:

```ts
// src/states.ts
export const LIVE_SUBMISSION_STATES = ["queued", "checking", "accepted", "waiting", "landing"] as const;
// src/stops.ts
export type BlockReason = "needs_decision" | "missing_dependency" | "obsolete" | "check_unstable" | "dependency_reverted";
export type Stop = { kind: "paused" } | { kind: "blocked"; reason: BlockReason } | { kind: "withdrawn" };
export function lockProject(tx: pg.PoolClient, project: string): Promise<void>;   // SELECT pg_advisory_xact_lock(hashtext($1))
export function stopUnitTx(ctx: Ctx, tx: pg.PoolClient, actor: string, unitId: string, stop: Stop): Promise<void>;  // the caller holds the project lock
export function stopUnit(ctx: Ctx, actor: string, unitId: string, stop: Stop): Promise<void>;   // its own transaction; lockProject first
export function resumeUnit(ctx: Ctx, actor: string, unitId: string): Promise<void>;
// src/submit.ts
export type SubmissionState = "queued" | "checking" | "accepted" | "waiting" | "landing" | "landed"
    | "rejected" | "cancelled" | "superseded" | "stale" | "unstable";
// src/errors.ts: DomainCode gains "stopped" | "state"
```

- Events: `unit.stopped` (data `{ stop: "paused" | "blocked" | "withdrawn"; reason: BlockReason | null;
  leases: string[]; submissions: string[] }`), `unit.resumed` (data `{}`).
- Column `units.stop_reason TEXT`.

**Decisions:**

- **`stopUnitTx`.** A unit with status `landed`, `suspect`, or `reverted`, or with the stop `withdrawn`,
  gives `DomainError("state")`. The same stop with the same reason again records nothing. A new stop
  replaces the old one (`paused` can become `blocked`, and each can become `withdrawn`). The function
  lists the active leases and the live submissions of the unit, records one `unit.stopped` with the two
  lists, and inserts one inbox row `{ kind: "notice", data: { unit, stop, reason } }` for each account of
  the lists (one row for each account).
- **The projection of `unit.stopped`:** `units.stop` and `units.stop_reason` take the new values; a `held`
  unit becomes `ready` (the holds end, so the scope lock ends); each listed lease that is `active` becomes
  `withdrawn` (run: `UPDATE ... WHERE id = ANY($1::text[]) AND state = 'active'` changes only the active
  row); each listed submission that is live becomes `cancelled`. Ruling: while a unit has a stop, its
  status is `ready` and `next` skips it by its stop (the candidate query of `next` already has `u.stop =
  'none'`); spec 8.1 says that all holds end, and gives no status name for this time.
- `resumeUnit`: a unit with no stop, or with `withdrawn`, gives `DomainError("state")`. It records
  `unit.resumed`: the stop becomes `none`, the reason `null`. A blocked stop ends only by `resumeUnit` in
  stage 1. Ruling: for each of the five reasons the end of the cause is an owner action (a decision, an
  edit, a new dependency), so no rule can see it end by itself.
- **Calls on a withdrawn lease** (spec 10 rule 7): `beat` returns `{ stop: "withdrawn" }` (plan 1
  behavior). `useLease` gives `DomainError("stopped")` for a `withdrawn` lease, so an upload, a bundle
  download, a submit, and `swarm_context` refuse with the code `stopped`. `leaseErrorStatus` in
  `src/http/app.ts` maps `stopped` to HTTP 409 (today it maps only `lease` and `too_large`, and each other
  `DomainError` becomes a 500).
- **The lock order** (Global Constraints). The verdict transaction of the intake (`processNextSubmission`,
  the `FAULT` requeue and the verdict) calls `lockProject` as its first statement, before `stillChecking`.
  With that order, a stop that holds the project lock and cancels the submission finishes first, then the
  intake sees that the state is not `checking` and records nothing (run: two clients; the old order, with
  the lock after the row lock, gives `deadlock detected`).
- **The intake and a stop.** The stop sets the submission to `cancelled`, so `stillChecking` is false and
  the intake records nothing and returns `idle` (plan 1 behavior; no new `IntakeResult` kind).

- [ ] **Step 1: Write the failing test** in `test/stops.test.ts` (`beforeEach` also calls `postFixtureUnits()`)

```ts
it("withdraws the lease of a unit that gets a stop, tells the holder, and frees the scope lock", async () => {
    const u = await testCtx();
    await postUnit(u.ctx, u.owner.id, u.unit1, [{ name: "mul.test.mjs", content: u.mulTest }]);
    await postUnit(u.ctx, u.owner.id, u.unit3, []);
    const a = await takeUnit(u, u.ann);                                          // unit 1
    const jb = await join(u.ctx, u.bob.id, joinInput);
    expect(await next(u.ctx, u.bob.id, jb.session, {})).toMatchObject({ kind: "none" });   // unit 3 overlaps unit 1
    await stopUnit(u.ctx, u.owner.id, "U-calc-0001", { kind: "paused" });
    expect(await beat(u.ctx, a.lease.token)).toEqual({ stop: "withdrawn" });
    await expect(storePatchForLease(u.ctx, a.lease.token, Buffer.from("x"))).rejects.toMatchObject({ code: "stopped" });
    expect(await unitRow(u, "U-calc-0001")).toMatchObject({ status: "ready", stop: "paused", stop_reason: null });
    expect(await next(u.ctx, u.bob.id, jb.session, {})).toMatchObject({ kind: "unit", unit: { id: "U-calc-0003" } });
    expect((await status(u.ctx, u.ann.id, a.session, {})).inbox)
        .toEqual([{ kind: "notice", data: { unit: "U-calc-0001", stop: "paused", reason: null } }]);
    await u.drop();
});

it("answers 409 to an upload on a withdrawn lease", async () => {
    const n = await takeUnit(t, ann);
    await stopUnit(ctx, owner.id, "U-calc-0001", { kind: "withdrawn" });
    const res = await createApp(ctx).request(`/v1/leases/${n.lease.id}/patch`, { method: "PUT", body: "x",
        headers: { authorization: `Bearer ${n.lease.token}` } });
    expect(res.status).toBe(409);
});

it("cancels each live submission of the unit, and a cancelled patch can be submitted again", async () => {
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    await stopUnit(ctx, owner.id, "U-calc-0001", { kind: "blocked", reason: "needs_decision" });
    expect(await submissionState(t, s.submission)).toBe("cancelled");
    expect(await processNextSubmission(ctx)).toEqual({ kind: "idle" });
    await resumeUnit(ctx, owner.id, "U-calc-0001");
    const again = await submitPatch(t, ann, await f.makePatch(writeMul));
    expect(again.submission).not.toBe(s.submission);
    expect(await submissionState(t, again.submission)).toBe("queued");
});

it("does not record the verdict of a check that ends after a stop of its unit", async () => {
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    const withdraw = () => stopUnit(ctx, owner.id, "U-calc-0001", { kind: "withdrawn" });
    expect(await processNextSubmission({ ...ctx, checker: beforeRun(ctx.checker, "submission", withdraw) }))
        .toEqual({ kind: "idle" });
    expect(await submissionState(t, s.submission)).toBe("cancelled");
    expect((await ctx.db.query("SELECT count(*) AS n FROM verdicts")).rows[0].n).toBe(0);
});

it("records no verdict and does not deadlock when a stop takes the project lock while the intake records", async () => {
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    const holder = await ctx.db.connect();
    let stopper: Promise<void> = Promise.resolve();
    const checker: CheckerBackend = {
        checkSubmission: async (req) => {
            const v = await ctx.checker.checkSubmission(req);
            await holder.query("BEGIN");
            await lockProject(holder, ctx.config.projectId);
            stopper = (async () => {
                await expect.poll(() => projectLockWaiters(t), { timeout: 10000 }).toBeGreaterThanOrEqual(1);   // the intake waits
                await stopUnitTx(ctx, holder, owner.id, "U-calc-0001", { kind: "withdrawn" });
                await holder.query("COMMIT");
            })();
            return v;
        },
        checkCommit: (r) => ctx.checker.checkCommit(r),
    };
    try {
        expect(await processNextSubmission({ ...ctx, checker })).toEqual({ kind: "idle" });
        await stopper;
        expect(await submissionState(t, s.submission)).toBe("cancelled");
        expect((await ctx.db.query("SELECT count(*) AS n FROM verdicts")).rows[0].n).toBe(0);
    } finally {
        holder.release(true);
    }
});

it("keeps a withdrawn unit final, and refuses a stop on a landed unit", async () => {
    await stopUnit(ctx, owner.id, "U-calc-0002", { kind: "withdrawn" });
    await expect(resumeUnit(ctx, owner.id, "U-calc-0002")).rejects.toMatchObject({ code: "state" });
    await landUnit1(t, ann);
    await expect(stopUnit(ctx, owner.id, "U-calc-0001", { kind: "paused" })).rejects.toMatchObject({ code: "state" });
});

it("rebuilds the stops from the ledger", async () => {
    await stopUnit(ctx, owner.id, "U-calc-0001", { kind: "blocked", reason: "missing_dependency" });
    const before = await projectionRows(t);
    await wipeProjections(t);
    await rebuildProjections(ctx.db);
    expect(await projectionRows(t)).toEqual(before);
});
```

Wrong builds. A stop that does not end the hold: bob gets no unit 3. A stop that does not withdraw the
lease: `beat` returns `expiresAt`. No 409 mapping: the route answers 500. The lock after the row lock in
the intake: the two-client test fails with `deadlock detected` (run). A projection with no `stop_reason`:
the rebuild test differs.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/stops.test.ts` — FAIL, no module.
- [ ] **Step 3: Implement** the migration, `src/states.ts`, `src/limits.ts` (the six constants of the
  Global Constraints), `src/stops.ts`, the events and projections, the changes in `desk.ts`, `submit.ts`,
  `intake.ts`, `app.ts`, the helpers. Replace the inline lists of live states in `src/events.ts` by
  `LIVE_SUBMISSION_STATES`.
- [ ] **Step 4: Run** — `npx vitest run test/stops.test.ts test/desk.test.ts test/submit.test.ts test/intake.test.ts test/mcp.test.ts && npm run typecheck` — all passed. Prove the wrong builds of the list.
- [ ] **Step 5: Commit**

```bash
git add migrations/011_stops.sql src/stops.ts src/states.ts src/limits.ts src/events.ts src/desk.ts src/submit.ts \
    src/intake.ts src/http/app.ts src/errors.ts test/helpers/faults.ts test/helpers/scenario.ts test/stops.test.ts
git commit -m "feat: unit stops, the lock order of the project, 409 for a stopped lease"
```

---

### Task 6: The switches, the alerts, and the update of a unit

Spec 8.1, 12.2 rule 6 (the lander stop alerts the owner), 14.2 (`owner_stop`, `owner_update_unit`), 15
(the human accepts a direct push), 16 (runaway swarm). Split from the first version's Task 5.

**Files:**
- Create: `migrations/012_switches.sql`
- Modify: `src/stops.ts`, `src/events.ts`, `src/desk.ts`, `src/lander.ts` (its `stop` goes through
  `stopPart`), `src/units.ts` (`updateUnit`), `test/helpers/scenario.ts` (`alertKinds`)
- Test: `test/switches.test.ts`

**Interfaces:**
- Consumes: `lockProject`, `checkOnBase`, `authenticate`-style role read from `accounts`.
- Produces:

```ts
// src/stops.ts
export type Part = "issue" | "intake" | "lander";
export function stopPart(ctx: Ctx, tx: pg.PoolClient, actor: string, part: Part, cause: string,
    data?: Record<string, unknown>): Promise<void>;                   // the caller holds the project lock
export function resumePart(ctx: Ctx, accountId: string, part: Part): Promise<void>;   // checks the role of the account
export function partState(db: pg.Pool | pg.PoolClient, project: string, part: Part): Promise<{ stopped: boolean; cause: string | null }>;
// src/units.ts
export function updateUnit(ctx: Ctx, actor: string, unitId: string, changes: Partial<Omit<UnitSpec, "id" | "kind">>,
    bundleFiles?: { name: string; content: Buffer }[]): Promise<{ bundleSha256: string | null; expectedTests: string[] }>;
// src/desk.ts: NextReply "none" reason gains "stopped"
```

- Events: `project.stopped` (data `{ part: "issue" | "intake"; cause: string }`), `project.resumed` (data
  `{ part: Part }`), `unit.updated` (data: the fields of `UnitSpec` without `id` and `kind`, plus
  `bundleSha256`, `expectedTests`, `price`). The lander keeps its event `project.lander_stopped` (data `{
  cause; commit }`).
- Tables: operational `hub_switches(project TEXT, part TEXT, stopped BOOLEAN NOT NULL, cause TEXT, PRIMARY
  KEY (project, part))` for `issue` and `intake`; operational `alerts(id BIGINT GENERATED ALWAYS AS
  IDENTITY PRIMARY KEY, project TEXT NOT NULL, kind TEXT NOT NULL, data JSONB NOT NULL, created_at
  TIMESTAMPTZ NOT NULL)`.

**Decisions:**

- **`stopPart`** with `issue` or `intake` writes `hub_switches` and records `project.stopped`; with `lander`
  it calls the existing `stop(ctx, tx, cause, commit)` of `src/lander.ts` (export it as `stopLander`), which
  records `project.lander_stopped` and sets `lander_state`. For `intake` and `lander` it also inserts an
  `alerts` row with kind `intake_stopped` or `lander_stopped` and data `{ cause, ...data }`. The lander's own
  stops (`foreign_commit`, `base_fails`) go through `stopPart`, in a transaction that calls `lockProject`
  first.
- **`resumePart`** reads the role of the account. `issue` and `intake` need `planner` or `owner`; `lander`
  needs `owner`, else `DomainError("role")`. It clears the switch and records `project.resumed`. For the
  lander it also sets `known_head` to the head of `main`; Task 13 adds the record of each revert trailer in
  the commits that this resume accepts. Ruling (controller, M2): a lander that stopped on a foreign commit
  resumes only by a human, because the resume accepts a commit that never ran the gate, and the design gives
  that acceptance to a human (spec 12.6, 15). In stage 1 the human is the `owner` account. (The role
  `planner` comes in Task 15; until then the rule is "only `owner`".)
- **`owner_stop` is the switch `issue`.** In `next`, after the session check: if `issue` is stopped, return
  `{ kind: "none", reason: "stopped", retryAfterS: STOP_RETRY_AFTER_S }`. Leases that exist continue.
- **`updateUnit`** needs the stop `paused` or `blocked`, else `DomainError("state")`. Ruling: then no lease
  and no submission is live, so no agent works under old terms. It merges the changes, runs the checks of
  `postUnit` (with `Object.hasOwn` for the check), makes a new bundle patch if `bundleFiles` is given (else
  it keeps the old one), runs `checkOnBase` at the head of `main`, and records `unit.updated` and
  `bundle.base_checked`.

- [ ] **Step 1: Write the failing test** in `test/switches.test.ts` (`beforeEach` also calls `postFixtureUnits()`)

```ts
it("stops all new leases at once with the issue switch, and gives work again after a resume", async () => {
    const a = await takeUnit(t, ann);
    await withTx(ctx.db, async (tx) => { await lockProject(tx, ctx.config.projectId); await stopPart(ctx, tx, owner.id, "issue", "owner_stop"); });
    const jb = await join(ctx, bob.id, joinInput);
    expect(await next(ctx, bob.id, jb.session, {})).toMatchObject({ kind: "none", reason: "stopped", retryAfterS: 300 });
    expect(await beat(ctx, a.lease.token)).toHaveProperty("expiresAt");
    await resumePart(ctx, owner.id, "issue");
    expect(await next(ctx, bob.id, jb.session, {})).toMatchObject({ kind: "unit" });
});

it("alerts the owner when the lander stops on a foreign commit, and lets only an owner resume it", async () => {
    await landerState(ctx);
    await pushForeignCommit(f);
    expect(await landNext(ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    expect(await alertKinds(t)).toEqual(["lander_stopped"]);
    await expect(resumePart(ctx, ann.id, "lander")).rejects.toMatchObject({ code: "role" });
    await resumePart(ctx, owner.id, "lander");
    expect(await landerState(ctx)).toMatchObject({ stopped: false, knownHead: await ctx.repo.headOfMain() });
});

it("lets the owner update a paused unit with a new bundle, and resume it", async () => {
    const sub94 = Buffer.from(`export const tests = { "sub 9 4": { args: ["sub", "9", "4"], expected: "5" } };\n`);
    await expect(updateUnit(ctx, owner.id, "U-calc-0002", { title: "x" })).rejects.toMatchObject({ code: "state" });
    await stopUnit(ctx, owner.id, "U-calc-0002", { kind: "paused" });
    const r = await updateUnit(ctx, owner.id, "U-calc-0002", { title: "Add the sub operation, v2" }, [{ name: "sub.test.mjs", content: sub94 }]);
    expect(r.expectedTests).toEqual(["tests/units/U-calc-0002/sub.test.mjs::sub 9 4"]);
    await resumeUnit(ctx, owner.id, "U-calc-0002");
    expect(await unitRow(t, "U-calc-0002")).toMatchObject({ title: "Add the sub operation, v2", stop: "none",
        expected_tests: ["tests/units/U-calc-0002/sub.test.mjs::sub 9 4"] });
});
```

Wrong builds. A `next` that ignores the switch: bob gets a unit while the switch is on. A lander stop that
does not use `stopPart`: no alert. A `resumePart` with no role check: ann resumes the lander. An update of a
unit with no stop: the first line of the update test passes.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/switches.test.ts` — FAIL.
- [ ] **Step 3: Implement** the migration, `stopPart`, `resumePart`, `partState`, the switch in `next`,
  `stopLander`, `updateUnit`, `alertKinds`.
- [ ] **Step 4: Run** — `npx vitest run test/switches.test.ts test/stops.test.ts test/lander.test.ts test/desk.test.ts && npm run typecheck` — all passed. Prove the wrong builds of the list.
- [ ] **Step 5: Commit**

```bash
git add migrations/012_switches.sql src/stops.ts src/events.ts src/desk.ts src/lander.ts src/units.ts \
    test/helpers/scenario.ts test/switches.test.ts
git commit -m "feat: issue, intake, and lander switches, alerts, unit update"
```

---

### Task 7: The repair window and late submission

Spec 8.1 (the hold of a repair window), 8.3 (repair window), 10 rule 6.

**Files:**
- Create: `migrations/013_repair.sql`, `src/holds.ts`
- Modify: `src/events.ts`, `src/verdicts.ts`, `src/desk.ts`, `src/submit.ts`, `src/lander.ts` (the lock
  order of its verdict transactions), `src/worker.ts`, `src/errors.ts`, `test/helpers/scenario.ts`
  (`rejectedSubmission`), `test/helpers/edits.ts` (`writeSub`, `EDITS`), and the plan 1 tests of rows 3 to
  7 of the table "Edits to plan 1 tests"
- Test: `test/repair.test.ts`

**Interfaces:**
- Consumes: `lockProject`, `scopesOverlap`, `REPAIR_WINDOW_S`, `RepositoryBackend.buildCommit`.
- Produces:

```ts
// src/holds.ts
export function openRepair(ctx: Ctx, tx: pg.PoolClient, s: { id: string; unit: string; account: string }, now: Date): Promise<void>;  // the caller holds the project lock
export function closeDueHolds(ctx: Ctx, tx: pg.PoolClient, now: Date): Promise<number>;   // the caller holds the project lock
export function sweepHolds(ctx: Ctx): Promise<number>;                                     // its own transaction; lockProject first
// src/errors.ts: DomainCode gains "superseded" | "does_not_apply"
// src/desk.ts: UnitView.dead becomes { reason: string; tests?: string[] }[]
```

- Events: `unit.repair_opened` (data `{ account: string; submission: string; until: string }`),
  `unit.repair_closed` (data `{ tests: string[] }`). The data of `lease.granted` gains `repair: boolean`.
  The data of `submission.created` gains `late: boolean`.
- Columns `units.repair_account TEXT` and `units.repair_until TIMESTAMPTZ`.

**Decisions:**

- **A rejection no longer frees the unit.** In the projection of `verdict.recorded`, the second query
  (the one that sets the unit `ready` and appends `{ reason: "rejected" }` to `dead`) goes away.
  `recordVerdict` calls `openRepair` in the same transaction when the class is `REJECTED`. `openRepair`
  records `unit.repair_opened` with `until = now + REPAIR_WINDOW_S`; its projection sets `repair_account`
  and `repair_until`. The unit stays `held`. Ruling: `recordVerdict` is the only path for a verdict, so a
  rejection of the intake and of the lander all open the window, and no caller can forget it.
- **Lock order.** `recordVerdict` and `openRepair` do not take the project lock. Each caller calls
  `lockProject` as the first statement of its transaction: the intake since Task 5; this task adds it to
  each verdict transaction of `src/lander.ts` (the `reject` closure and the regression rejection) and of
  `sweepHolds`.
- **The window belongs to the author account, in each session.** Ruling: spec 8.3 gives the window to
  "the author", and spec 9.1 says "the repair lease of the session". A session handle is lost when an agent
  crashes; the account stays. Plan 1's end-to-end repair test also takes the repair with a new session.
- **`next`** gets two new steps. After step (1): `closeDueHolds(ctx, tx, now)`. After step (2), **before
  the lease limit of step (3)**: if a unit has `repair_account` = this account, `repair_until > now`, and the
  stop `none`, grant a lease on it (the oldest such unit) with `repair: true`; the base is the head that
  step (4) reads, so read the head and the manifest one time, before this step. The projection of
  `lease.granted` clears `repair_account` and `repair_until`. Ruling: spec 8.3 says that `swarm_next`
  returns the repair lease "first", so the limit does not hide it.
- **`closeDueHolds`** records `unit.repair_closed` for each unit with `repair_until < now`. The data
  `tests` is the list of the failure names of the newest `REJECTED` verdict of a submission of the unit.
  Its projection clears the two columns, sets the unit `ready` when it has no active lease and no live
  submission, and appends `{ reason: "rejected", tests }` to `dead`. Later tasks add other holds to this
  function.
- The projection of `unit.stopped` also clears the two repair columns.
- `workerTick` calls `sweepHolds` after `expireLeases`. Its return type does not change.
- **Late submission** (spec 10 rule 6). In `submit`, after the plan 1 check for an existing submission:
  call `useLease`. If it gives `DomainError("lease")`, read the lease again; if its state is now `expired`
  (also when `useLease` expired it in this call), take the late path. In this order:
  1. The patch is in the store (`patch`), and the base is the base of the lease (`base`).
  2. `buildCommit(lease.baseCommit, [patch])` applies, else `DomainError("does_not_apply")`. This runs
     before the transaction.
  3. In one transaction, `lockProject` first, then the unit row `FOR UPDATE`: a stop gives
     `DomainError("stopped")`; a lease of the unit with a higher `seq` gives `DomainError("superseded")`; a
     unit that is not `ready` gives `DomainError("superseded")`; a `held` unit of the project whose scope
     overlaps gives `DomainError("scope")`.
  4. Record `submission.created` with `late: true`, and `lease.submitted` (its projection changes only an
     `active` lease, so the lease stays `expired`). The projection of `submission.created` sets a `ready`
     unit to `held`.
- **The normal submit** (an active lease) also calls `lockProject` as the first statement of its
  transaction, before the `FOR UPDATE` of the lease row that plan 1's `submit` takes (`src/submit.ts`).
  Ruling (controller, N2): with no lock, a stop at the same instant can miss the new submission; with the
  lock after the row lock, a stop that holds the project lock and updates the lease row deadlocks with it.
- **The blob of a late submission** (the repair pass of plan 1 removes the unreferenced blobs of a lease
  when the lease ends). The blob of a submission is never removed. For an `expired` lease, the cleanup of
  its unreferenced blobs must wait until the late path is closed for that lease: a lease of the unit with a
  higher `seq` is granted, the unit gets a stop, or the unit lands (the three cases where step 3 refuses).
  Before that, the late path turns the upload into a submission, and the blob is then referenced. Ruling:
  spec 10 rule 6 lets an expired lease submit, so a cleanup at the moment of the expiry would break the
  late path. **NOT TRACED:** the trigger of the cleanup in the code of the repair pass; the implementer
  reads it at the start of this task and moves it for an expired lease if it runs at the expiry. The test
  "accepts a late submit on an expired lease ..." below fails on a cleanup at expiry (the submit gives
  `patch`).
- Ruling for step 3, last two checks: spec 8.1 says that two scope locks never overlap. While the lease was
  expired, the unit was `ready`, and another unit with an overlapping scope can have taken a lease.
  Without the check, the late submission makes two overlapping holds.

- [ ] **Step 1: Write the failing test** in `test/repair.test.ts` (`beforeEach` also calls
  `postFixtureUnits()`; make rows 3 to 7 of the table, the Task 7 part)

```ts
const MUL = "tests/units/U-calc-0001/mul.test.mjs::mul 2 3";

it("keeps the unit for its author after a rejection, and gives the author a repair lease first", async () => {
    await rejectedSubmission(t, ann, writeMulAsAdd);
    expect(await unitStatus(t, "U-calc-0001")).toBe("held");
    expect((await takeUnit(t, bob)).unit.id).toBe("U-calc-0002");
    expect((await takeUnit(t, ann)).unit.id).toBe("U-calc-0001");         // a new session of the author
    expect(await unitRow(t, "U-calc-0001")).toMatchObject({ repair_account: null, repair_until: null });
});

it("gives the repair lease also to an author at the lease limit", async () => {
    const u = await testCtx();
    await postUnit(u.ctx, u.owner.id, u.unit1, [{ name: "mul.test.mjs", content: u.mulTest }]);
    await postUnit(u.ctx, u.owner.id, u.unit2, [{ name: "sub.test.mjs", content: u.subTest }]);
    await postUnit(u.ctx, u.owner.id, { ...u.unit3, id: "U-calc-0007", scopeWrite: ["lib/"] }, []);
    const j = await join(u.ctx, u.ann.id, joinInput);
    const n1 = await next(u.ctx, u.ann.id, j.session, {});                      // unit 1
    if (n1.kind !== "unit") throw new Error("expected unit 1");
    const { patchSha256 } = await storePatchForLease(u.ctx, n1.lease.token, await u.f.makePatch(writeMulAsAdd));
    await submit(u.ctx, n1.lease.token, { patchSha256, baseCommit: u.f.head, localCheck: "failed" });
    expect(await next(u.ctx, u.ann.id, j.session, { another: true })).toMatchObject({ kind: "unit", unit: { id: "U-calc-0002" } });
    expect(await next(u.ctx, u.ann.id, j.session, { another: true })).toMatchObject({ kind: "unit", unit: { id: "U-calc-0007" } });
    expect(await processNextSubmission(u.ctx)).toMatchObject({ kind: "checked", verdict: "REJECTED" });   // the window opens
    // ann now holds 2 active leases, the limit; the repair lease still comes first
    expect(await next(u.ctx, u.ann.id, j.session, { another: true })).toMatchObject({ kind: "unit", unit: { id: "U-calc-0001" } });
    await u.drop();
});

it("ends the window after 30 minutes, records the failed tests, and frees the scope lock", async () => {
    await rejectedSubmission(t, ann, writeMulAsAdd);
    advance(1800);
    expect(await sweepHolds(ctx)).toBe(0);
    advance(1);
    expect(await sweepHolds(ctx)).toBe(1);
    expect(await unitStatus(t, "U-calc-0001")).toBe("ready");
    expect((await takeUnit(t, bob)).unit).toMatchObject({ id: "U-calc-0001", dead: [{ reason: "rejected", tests: [MUL] }] });
});

it("ends a window that is past its time at the next grant, also when no sweep ran", async () => {
    await rejectedSubmission(t, ann, writeMulAsAdd);
    advance(1801);
    expect((await takeUnit(t, bob)).unit.id).toBe("U-calc-0001");
});

it("ends the window when the unit gets a stop", async () => {
    await rejectedSubmission(t, ann, writeMulAsAdd);
    await stopUnit(ctx, owner.id, "U-calc-0001", { kind: "paused" });
    await resumeUnit(ctx, owner.id, "U-calc-0001");
    expect((await takeUnit(t, bob)).unit.id).toBe("U-calc-0001");
});

it("accepts a late submit on an expired lease when no newer lease exists, and checks it", async () => {
    const n = await takeUnit(t, ann);
    const { patchSha256 } = await storePatchForLease(ctx, n.lease.token, await f.makePatch(writeMul));
    advance(901);
    await expireLeases(ctx);
    expect(await unitStatus(t, "U-calc-0001")).toBe("ready");
    const s = await submit(ctx, n.lease.token, { patchSha256, baseCommit: f.head, localCheck: "passed" });
    expect(await unitStatus(t, "U-calc-0001")).toBe("held");
    expect(await leaseState(t, n.lease.id)).toBe("expired");
    expect(await processNextSubmission(ctx)).toEqual({ kind: "checked", submission: s.submission, verdict: "ACCEPTED" });
});

it.each([
    ["a newer lease of the unit exists", "superseded"],
    ["the unit has a stop", "stopped"],
    ["the patch does not apply on its base", "does_not_apply"],
])("refuses a late submit when %s", async (cause, code) => {
    const n = await takeUnit(t, ann);
    const bytes = cause.startsWith("the patch")
        ? Buffer.from("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-nope\n+yes\n")
        : await f.makePatch(writeMul);
    const { patchSha256 } = await storePatchForLease(ctx, n.lease.token, bytes);
    advance(901);
    await expireLeases(ctx);
    if (cause.startsWith("a newer")) await takeUnit(t, bob);
    if (cause.startsWith("the unit")) await stopUnit(ctx, owner.id, "U-calc-0001", { kind: "paused" });
    await expect(submit(ctx, n.lease.token, { patchSha256, baseCommit: f.head, localCheck: "passed" })).rejects.toMatchObject({ code });
});

it("does not deadlock when a stop takes the project lock while a submit runs, and refuses the submit", async () => {
    const n = await takeUnit(t, ann);
    const { patchSha256 } = await storePatchForLease(ctx, n.lease.token, await f.makePatch(writeMul));
    const holder = await ctx.db.connect();
    try {
        await holder.query("BEGIN");
        await lockProject(holder, ctx.config.projectId);
        const submitting = submit(ctx, n.lease.token, { patchSha256, baseCommit: f.head, localCheck: "passed" });
        await expect.poll(() => projectLockWaiters(t), { timeout: 10000 }).toBeGreaterThanOrEqual(1);   // the submit waits
        await stopUnitTx(ctx, holder, owner.id, "U-calc-0001", { kind: "paused" });
        await holder.query("COMMIT");
        await expect(submitting).rejects.toMatchObject({ code: "stopped" });
        expect((await ctx.db.query("SELECT count(*) AS n FROM submissions")).rows[0].n).toBe(0);
    } finally {
        holder.release(true);
    }
});

it("refuses a late submit when another unit now holds an overlapping scope", async () => {
    const u = await testCtx();
    await postUnit(u.ctx, u.owner.id, u.unit1, [{ name: "mul.test.mjs", content: u.mulTest }]);
    await postUnit(u.ctx, u.owner.id, u.unit3, []);
    const n = await takeUnit(u, u.ann);
    const { patchSha256 } = await storePatchForLease(u.ctx, n.lease.token, await u.f.makePatch(writeMul));
    u.advance(901);
    await expireLeases(u.ctx);
    expect((await takeUnit(u, u.bob)).unit.id).toBe("U-calc-0003");          // src/ops/ overlaps src/ops/mul.mjs
    await expect(submit(u.ctx, n.lease.token, { patchSha256, baseCommit: u.f.head, localCheck: "passed" }))
        .rejects.toMatchObject({ code: "scope" });
    await u.drop();
});
```

Wrong builds. A rejection that frees the unit at once: bob gets unit 1 in the first
test. A repair grant after the lease limit: the lease-limit test gets `lease_limit`. A window with no time
limit: the sweep never closes it. A window for the session only: `takeUnit(t, ann)` makes a new session,
which does not get unit 1, so `takeUnit` throws. A window opened by the intake only and not in
`recordVerdict`: row 6 (the bundle-conflict test) sees `ready`. A late path with no scope check: the last
test gets a submission, and two overlapping units are `held`. A submit with no project lock: the poll of
the stop-and-submit test never sees a waiter, and the stop finds a submission to cancel. A submit with the
lock after the lease row lock: that test gives `deadlock detected`.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/repair.test.ts` — FAIL, no module.
- [ ] **Step 3: Implement** the migration, `src/holds.ts`, the events and projections, the call in
  `recordVerdict`, the lock order in `src/lander.ts`, the steps of `next`, the late path, the worker call,
  the helpers.
- [ ] **Step 4: Run** — `npx vitest run test/repair.test.ts test/intake.test.ts test/submit.test.ts test/lander.test.ts test/desk.test.ts test/e2e.test.ts && npm run typecheck` — all passed. Prove the wrong builds of the list.
- [ ] **Step 5: Commit**

```bash
git add migrations/013_repair.sql src/holds.ts src/events.ts src/verdicts.ts src/desk.ts src/submit.ts src/lander.ts \
    src/worker.ts src/errors.ts test/helpers/scenario.ts test/helpers/edits.ts test/repair.test.ts \
    test/intake.test.ts test/submit.test.ts test/lander.test.ts
git commit -m "feat: repair window after a rejection, late submission on an expired lease"
```

---

### Task 8: The intake: the run on the base at check time, and the fault rule

Spec 7.4 (`FAULT`), 8.3 (fault rule), 11.4 rule 2. It builds on `claimNext`, `runCheck`, `stillChecking`,
and `exceptionFault` of `src/intake.ts`.

**Files:**
- Modify: `src/intake.ts`, `src/events.ts`, `test/helpers/faults.ts` (`alwaysFaults`),
  `test/helpers/scenario.ts` (`latestVerdict`), `test/intake.test.ts` (rows 8 and 9 of the table)
- Test: `test/intake.test.ts` (add tests)

**Interfaces:**
- Consumes: `base_checks`, `judgeBaseRun`, `stopUnitTx`, `lockProject`, `stopPart`, `partState`,
  `recordVerdict`, `MAX_FAULTS`.
- Produces:

```ts
export type IntakeResult = { kind: "idle" }
    | { kind: "checked"; submission: string; verdict: "ACCEPTED" | "REJECTED" }
    | { kind: "fault"; submission: string }
    | { kind: "superseded"; submission: string }
    | { kind: "stopped"; cause: "checker_fault" };
export function processNextSubmission(ctx: Ctx): Promise<IntakeResult>;
export function requeueStuck(ctx: Ctx, olderThanS: number): Promise<number>;   // as plan 1
```

- Event `submission.superseded` (data `{ cause: "obsolete" }`). `submission.requeued` gains the cause
  `checker_fault`; its projection sets `fault_count` to 0 for this cause.

**Decisions — `processNextSubmission`, in order:**

1. If the switch `intake` is stopped, return `{ kind: "stopped", cause: "checker_fault" }`.
2. `claimNext` (as now).
3. **The run on the base** (spec 11.4 rule 2), in `runCheck`, only for a unit with `expect_on_base =
   fail`: read `base_checks` for (`base_commit` of the submission, `bundle_sha256` of the unit). If no row
   exists: `buildCommit(base, [bundle])`, `checkCommit` with the check of the unit, and `judgeBaseRun` (the
   table of Task 3). The outcome:
   - ok (`REJECTED` `test_failed` with a failed bundle test): record `bundle.base_checked` (the cache), and
     go on to step 4.
   - `passes_on_base`: record `bundle.base_checked` with class `ACCEPTED`; then, in one transaction with
     `lockProject` first and only if `stillChecking`, record `submission.superseded` and then
     `stopUnitTx(... { kind: "blocked", reason: "obsolete" })`; return `superseded`.
   - each other outcome (any other `REJECTED`, a `test_failed` with no failed id under the unit directory, a
     `FAULT`, an exception, a bundle that does not apply): **a fault of the submission** (step 5), and no
     cache row. Ruling (controller, M4): spec 11.4 says that at check time "the same must be true", so the
     table of posting time applies; a result that the table does not accept is not evidence about the
     patch, so it is a fault, and a cache row would keep a wrong answer for the pair.
4. `checkSubmission` with `expectedTests` of the unit (Task 4). An exception is `exceptionFault()` (as now).
5. **A `FAULT`:** in one transaction with `lockProject` first and only if `stillChecking`:
   - when `faultCount + 1 < MAX_FAULTS`: record `submission.requeued` with cause `fault` (as now); return
     `fault`.
   - when `faultCount + 1` is `MAX_FAULTS` (2): record nothing yet. The submission stays in `checking`. Run
     the check of the unit on the `base_commit` of the submission alone, with no patch and no bundle
     (`checkCommit`; an exception counts as not `ACCEPTED`). Then, in one transaction with `lockProject`
     first and only if `stillChecking`: if that run is `ACCEPTED`, record the verdict `REJECTED`, reason
     `resource`, failures `[{ name: "fault_twice" }]` with `recordVerdict` (which opens the repair window),
     and return `checked` with `REJECTED`; else record `submission.requeued` with cause `checker_fault` and
     `stopPart(... "intake", "checker_fault", { submission })`, and return `stopped`.
   Ruling (minor 7): the submission stays in `checking` during the run on the base, so a crash there leaves
   it in `checking`, and `requeueStuck` (which runs in each worker pass since the repair pass of plan 1,
   after 600 s in `checking`) puts it back with cause `restart` (which does not change `fault_count`); with a requeue before the run, a crash would leave it `queued` with 2 faults, which
   `claimNext` skips for ever. This also removes the first version's extra `submission.checking` (old ruling
   25): the verdict follows the claim directly.
6. Else record the verdict (as now, with `lockProject` first since Task 5).

- Ruling for step 5: spec 8.3 says "the check on the base with no patch" and names two outcomes (the base
  passes, the base faults). The base alone, with no bundle, passes its regression gate on a healthy
  checker. Each class other than `ACCEPTED` thus points to the checker or to the base, and no patch is
  blamed.
- In stage 1 the intake makes one run for each input, so it never sees two runs of one input disagree.
  `INCONCLUSIVE` comes only from the lander (Task 11).

- [ ] **Step 1: Write the failing test** (add to `test/intake.test.ts`, which already posts the fixture
  units; make rows 8 and 9 of the table)

```ts
it("supersedes a submission whose unit is obsolete on its base, and blocks the unit", async () => {
    await pushCommitWith(f, "src/ops/mul.mjs", "export default (a, b) => a * b;\n", "mul by another path");
    const head = await ctx.repo.headOfMain();
    const s = await submitPatch(t, ann, await f.makePatch(async (dir) => {
        await writeFile(join(dir, "src/ops/mul.mjs"), "export default (a, b) => b * a;\n");
    }));
    expect(await processNextSubmission(ctx)).toEqual({ kind: "superseded", submission: s.submission });
    expect(await submissionState(t, s.submission)).toBe("superseded");
    expect(await unitRow(t, "U-calc-0001")).toMatchObject({ status: "ready", stop: "blocked", stop_reason: "obsolete" });
    expect((await ctx.db.query("SELECT class FROM base_checks WHERE base_commit = $1", [head])).rows).toEqual([{ class: "ACCEPTED" }]);
});

it("counts a run on the base that the table does not accept as a fault, and caches nothing", async () => {
    await pushCommitWith(f, "README.md", "calc\n", "docs");
    const head = await ctx.repo.headOfMain();
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    const odd: CheckerBackend = {
        checkSubmission: (r) => ctx.checker.checkSubmission(r),
        checkCommit: async () => ({ ...FAULT, class: "REJECTED", reason: "resource" }),
    };
    expect(await processNextSubmission({ ...ctx, checker: odd })).toEqual({ kind: "fault", submission: s.submission });
    expect((await ctx.db.query("SELECT count(*) AS n FROM base_checks WHERE base_commit = $1", [head])).rows[0].n).toBe(0);
});

it("runs the check on the base one time for each pair of base commit and bundle", async () => {
    const spy = spyChecker(ctx.checker);
    const c2 = { ...ctx, checker: spy.checker };
    await submitPatch(t, ann, await f.makePatch(writeMulAsAdd));
    await processNextSubmission(c2);                                       // f.head was checked at posting time
    expect(spy.commitRuns).toHaveLength(0);
    await pushCommitWith(f, "README.md", "calc\n", "docs");
    await submitPatch(t, ann, await f.makePatch(writeMulAsAdd));            // the repair lease, on the new head
    await processNextSubmission(c2);
    await submitPatch(t, ann, await f.makePatch(writeMulAsAdd));            // a second repair, on the same head
    await processNextSubmission(c2);
    expect(spy.commitRuns).toHaveLength(1);
});

it("rejects with reason resource when two runs fault and the base passes its run", async () => {
    const c2 = { ...ctx, checker: { checkSubmission: async () => FAULT, checkCommit: (r: CommitCheckRequest) => ctx.checker.checkCommit(r) } };
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    expect(await processNextSubmission(c2)).toEqual({ kind: "fault", submission: s.submission });
    expect(await processNextSubmission(c2)).toEqual({ kind: "checked", submission: s.submission, verdict: "REJECTED" });
    expect(await latestVerdict(t, s.submission)).toMatchObject({ class: "REJECTED", reason: "resource" });
});

it("keeps the submission in checking during the run on the base, so a crash there can be requeued", async () => {
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    let stateDuringBaseRun = "";
    const c2 = { ...ctx, checker: {
        checkSubmission: async () => FAULT,
        checkCommit: async (r: CommitCheckRequest) => { stateDuringBaseRun = await submissionState(t, s.submission); return ctx.checker.checkCommit(r); },
    } };
    await processNextSubmission(c2);
    await processNextSubmission(c2);
    expect(stateDuringBaseRun).toBe("checking");
});

it("stops the intake and alerts the owner, with no blame, when the base also faults", async () => {
    const s = await submitPatch(t, ann, await f.makePatch(writeMul));
    await submitPatch(t, bob, await f.makePatch(writeSub));
    const c2 = { ...ctx, checker: alwaysFaults() };
    expect(await processNextSubmission(c2)).toEqual({ kind: "fault", submission: s.submission });
    expect(await processNextSubmission(c2)).toEqual({ kind: "stopped", cause: "checker_fault" });
    expect(await processNextSubmission(ctx)).toEqual({ kind: "stopped", cause: "checker_fault" });
    expect(await submissionState(t, s.submission)).toBe("queued");
    expect((await ctx.db.query("SELECT count(*) AS n FROM verdicts")).rows[0].n).toBe(0);
    expect(await alertKinds(t)).toEqual(["intake_stopped"]);
    await resumePart(ctx, owner.id, "intake");
    expect(await processNextSubmission(ctx)).toEqual({ kind: "checked", submission: s.submission, verdict: "ACCEPTED" });
});
```

In the third test, the first `writeMulAsAdd` submission is rejected, so `submitPatch` for `ann` gets the
repair lease of unit 1 on the head of that time. Wrong builds. No run on the base at check time: the first
test checks the patch (and rejects it, because `mul.mjs` exists). A cache of each result: the second test
sees a row. No cache: the third test sees 2 runs. No run on the base after 2 faults: the fourth test stays
`queued` and the second call returns `fault`. A requeue before the run on the base: the crash test sees
`queued`. A build that blames the patch when the base faults: a verdict row exists. A build with no reset
of `fault_count`: the call after the resume returns `idle` (`claimNext` skips 2 faults).

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/intake.test.ts` — FAIL.
- [ ] **Step 3: Implement** the steps, the events, `alwaysFaults`, `latestVerdict`.
- [ ] **Step 4: Run** — `npx vitest run test/intake.test.ts test/stops.test.ts test/repair.test.ts && npm run typecheck` — all passed. Prove the wrong builds of the list.
- [ ] **Step 5: Commit**

```bash
git add src/intake.ts src/events.ts test/helpers/faults.ts test/helpers/scenario.ts test/intake.test.ts
git commit -m "feat: run on the base at check time, obsolete units, the fault rule, intake stop"
```

---

### Task 9: Chains of commits and revert patches in the repository backend

Spec 11.3 (the bundle and the patch in the same commit), 12.2 rules 3 and 9, 12.4. The methods obey the
rules of plan 1's repair 1 (`assertCommit`, `--end-of-options`, the queue, the private `withWorktree`).

**Files:**
- Modify: `src/git/repository.ts`, `src/git/localRepo.ts`, `test/helpers/faults.ts` (`wrapRepo`, row 11)
- Test: `test/localRepo.test.ts` (add tests)

**Interfaces:**

```ts
export type ChainResult = { ok: true; commits: string[] } | { ok: false; failedItem: number; failedPatch: number };
export interface RepositoryBackend {
    // the plan 1 methods, and:
    buildChain(base: string, items: { patches: Buffer[]; message: string }[]): Promise<ChainResult>;
    makeRevertPatch(commit: string): Promise<Buffer>;
}
```

**Decisions (each command was run on Git 2.43):**
- `buildChain`: `assertCommit(base)`, then in the queue (`enqueue`) and in one `withWorktree(base, ...)`:
  for each item, for each patch that is not zero bytes, write it to `tmp` and run `git apply --index
  --whitespace=nowarn <file>`; then `git commit --quiet --allow-empty -m <message>` and `git rev-parse
  HEAD`. Each commit has the one before as its parent (run: `git log` shows the three commits in order).
  The first patch that fails gives `{ ok: false, failedItem, failedPatch }` (run: a second add of the same
  file exits 1). `failedPatch` is the index inside the item, so the lander can tell the patch (0) from the
  bundle (1), as `failedIndex` of `buildCommit` does today.
- `makeRevertPatch(c)`: `assertCommit(c)`, then `git diff --binary --src-prefix=a/ --dst-prefix=b/
  --end-of-options <c> <c>^` in the clone. It is the reverse of the commit (run: for a commit that added
  `mul.mjs`, the patch deletes it; it applies on a later commit with `git apply --index`; Git accepts
  `<c>^` after `--end-of-options`). A landed commit always has a parent.
- `buildCommit` stays. The guard step of the checker and `postUnit` use it.
- `wrapRepo` in `test/helpers/faults.ts` delegates the two new methods, so each wrapper keeps the full
  interface.

- [ ] **Step 1: Write the failing test**

```ts
it("builds one commit for each item, each on the one before", async () => {
    const r = await f.repo.buildChain(f.head, [
        { patches: [await f.makePatch(writeMul)], message: "one" },
        { patches: [await f.makePatch(writeSub), Buffer.from("")], message: "two" },
    ]);
    if (!r.ok) throw new Error("the chain must build");
    expect(r.commits).toHaveLength(2);
    expect((await f.repo.diffPaths(f.head, r.commits[0])).map((p) => p.path)).toEqual(["src/ops/mul.mjs"]);
    expect((await f.repo.diffPaths(r.commits[0], r.commits[1])).map((p) => p.path)).toEqual(["src/ops/sub.mjs"]);
});

it("reports the first item and the patch in it that does not apply", async () => {
    expect(await f.repo.buildChain(f.head, [
        { patches: [await f.makePatch(writeMul)], message: "a" },
        { patches: [await f.makePatch(writeSub), await f.makePatch(writeMulAsAdd)], message: "b" },
    ])).toEqual({ ok: false, failedItem: 1, failedPatch: 1 });
});

it("makes a patch that undoes a commit, and it applies on a later commit", async () => {
    const r = await f.repo.buildChain(f.head, [
        { patches: [await f.makePatch(writeMul)], message: "mul" },
        { patches: [await f.makePatch(writeSub)], message: "sub" },
    ]);
    if (!r.ok) throw new Error("the chain must build");
    const after = await f.repo.buildChain(r.commits[1], [{ patches: [await f.repo.makeRevertPatch(r.commits[0])], message: "revert" }]);
    if (!after.ok) throw new Error("the revert must apply");
    expect(await f.repo.readFile(after.commits[0], "src/ops/mul.mjs")).toBeNull();
    expect(await f.repo.readFile(after.commits[0], "src/ops/sub.mjs")).not.toBeNull();
});

it.each(["main", "HEAD", "--all", "+" + "a".repeat(40), "a".repeat(39)])("refuses the commit argument %j", async (bad) => {
    await expect(f.repo.buildChain(bad, [])).rejects.toMatchObject({ code: "path" });
    await expect(f.repo.makeRevertPatch(bad)).rejects.toMatchObject({ code: "path" });
});
```

Wrong builds. One commit for the whole chain: `commits` has length 1. A failure that reports only the item:
`failedPatch` is missing. A revert diff in the wrong direction: it adds `mul.mjs` again, and the apply
fails. No `assertCommit`: the bad values reach Git.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/localRepo.test.ts` — FAIL.
- [ ] **Step 3: Implement** the two methods and the `wrapRepo` lines.
- [ ] **Step 4: Run** — `npx vitest run test/localRepo.test.ts && npm run typecheck` — all passed. Prove the
  first and the last wrong build.
- [ ] **Step 5: Commit**

```bash
git add src/git/repository.ts src/git/localRepo.ts test/helpers/faults.ts test/localRepo.test.ts
git commit -m "feat: chains of commits and revert patches in the local repository"
```

---

### Task 10: The lander: a batch, its chain, and its gate

Spec 12.2 rules 3, 4, 5 (without the last read, which is Task 14), and 9. Split from the first version's
Task 9: this task builds and lands a batch; Task 11 adds the search, the faults, and the flakes. It extends
`landPass` of `src/lander.ts` and keeps the pass lock, the build on `known_head`, the strict reconcile, the
`lander_input` and `bundle_conflict` rejections, and the rule "a run with the patch that fails or faults is
judged by the head alone".

**Files:**
- Create: `migrations/014_batch.sql`, `test/helpers/ops.ts`
- Modify: `src/lander.ts`, `src/events.ts`, `src/verdicts.ts`, `test/helpers/faults.ts` (row 11),
  `test/lander.test.ts` (row 10)
- Test: `test/lander.test.ts` (add tests)

**Interfaces:**
- Consumes: `buildChain`, `checkCommit`, `stopPart`, `recordVerdict`, `lockProject`, `BATCH_MAX`.
- Produces:

```ts
export type LandResult = { kind: "idle" }
    | { kind: "landed"; submission: string; submissions: string[]; commit: string }   // submission = submissions[0], kept for plan 1 callers
    | { kind: "rejected"; submission: string }
    | { kind: "requeued"; submission: string }
    | { kind: "stopped"; cause: "foreign_commit" | "base_fails" };
export function landNext(ctx: Ctx): Promise<LandResult>;            // keeps its pass lock; the work is in landPass
// src/verdicts.ts
export function recordVerdict(ctx: Ctx, tx: pg.PoolClient, sub: { id: string; unit: string; account: string },
    verdict: VerdictRecord & { class: "ACCEPTED" | "REJECTED" },
    opts?: { countsAgainstAccount?: boolean }): Promise<number>;     // default true
// test/helpers/ops.ts
export function opUnit(n: number, op: string, body: string, args: [string, string], expected: string,
    over?: Partial<UnitSpec>): { spec: UnitSpec; files: { name: string; content: Buffer }[];
    edit: (dir: string) => Promise<void>; expectedTest: string };
export function breakerUnit(n: number): { spec: UnitSpec; files: []; edit: (dir: string) => Promise<void> };
export function postOp(t: TestCtx, u: { spec: UnitSpec; files: { name: string; content: Buffer }[] }): Promise<void>;
```

- `opUnit(n, op, body, [a, b], expected, over)`: id `U-calc-00<n>` (n from 10 to 99), title `Add the <op>
  operation`, scope `["src/ops/<op>.mjs"]`, `expect_on_base = "fail"`, level `warmup`, `time_cap_s =
  3600`, the other fields as `unit1`, then `over`. Bundle file `<op>.test.mjs` with `export const tests = {
  "<op> <a> <b>": { args: ["<op>", "<a>", "<b>"], expected: "<expected>" } };`. `edit` writes
  `src/ops/<op>.mjs` with `export default <body>;\n`. `expectedTest` is
  `tests/units/<id>/<op>.test.mjs::<op> <a> <b>`.
- `breakerUnit(n)`: scope `["src/ops/add.mjs"]`, `expect_on_base = "pass"`, no bundle; `edit` is
  `breakAddWhenMulExists` of `test/lander.test.ts` (move it to `test/helpers/ops.ts` as an export; the
  plan 1 test imports it from there).
- The data of `verdict.recorded` gains `countsAgainstAccount: boolean` (column
  `verdicts.counts_against_account BOOLEAN NOT NULL DEFAULT true`).

**Decisions:**

- The lander holds no transaction while a check runs, and each transaction that records a verdict, a
  stop, or a landing calls `lockProject` first (Global Constraints).
- **The inputs.** After `reconcile`, the stop check, and the abort of leftover `landing` rows (as now): the
  oldest `accepted` submissions, in `created_seq` order, whose unit has the stop `none`, `BATCH_MAX` (20) at
  most. For each one, the lander reads its patch, its bundle, and the check of its unit in the manifest at
  `known_head` (`Object.hasOwn`), as now. If one or more inputs are missing, the lander records `REJECTED`,
  reason `resource`, failure `lander_input`, with `countsAgainstAccount: false`, for each such submission,
  and returns `rejected` for the first of them, with no build in this pass. Ruling: plan 1's test "rejects a
  submission when ... and lands the next one" expects exactly this result for the pass; and a missing input
  is a fault of the hub, not of the author (minor 12).
- **The batch.** Record `submission.landing` for each. Each item of the chain is the patch and then the
  bundle of one submission, with the message and the five trailers of plan 1. So each submission is one
  commit (spec 11.3 and 12.2 rule 9). `buildChain(state.knownHead, items)`; while it fails: a
  `failedPatch` of 1 records `REJECTED` `interaction` with the failure `bundle_conflict` for that
  submission; a `failedPatch` of 0 records `submission.requeued` with cause `base_moved` and the head as
  its base; remove it and build again. An empty batch returns `rejected` or `requeued` for the last one
  removed.
- **The gate.** `pushStaging(last commit)`, then `run(last commit, expectedTests of all the batch)`. On
  `ACCEPTED`: `fastForwardMain(last commit)`; on `not_fast_forward` abort all and return `requeued` for the
  first (as now); else, in one transaction, `recordLanded` for each submission with its own commit, and
  `known_head` = the last commit.
- **A gate that does not pass, in this task.** Run the tip (`known_head`) alone, as now: a tip that is not
  `ACCEPTED` stops the lander (`base_fails`) and aborts all. A batch of 1 is judged as now (`interaction`,
  or `resource` for a `FAULT`). A batch of 2 or more: Task 11 adds the search; until then, this task
  builds the first submission alone and judges it as a batch of 1, and the others go back to `accepted`
  for the next pass. This keeps the plan 1 order of results (forward dependency on Task 11, which replaces
  this branch).
- **A verdict of the lander needs the state `landing`.** Each verdict transaction of the lander reads the
  submission `FOR UPDATE` after `lockProject` and records nothing when the state is not `landing`
  (`stillLanding`). Ruling (minor 6): a stop during the gate or the search sets the submission to
  `cancelled`; a later verdict must not turn it into `rejected` and open a repair window.
- `run(commit, expectedTests)` is `ctx.checker.checkCommit` with the regression check of the manifest at
  that commit (`Object.hasOwn`, as the `regression` function of `landPass` today). An exception of a run
  counts as a `FAULT`.
- `reconcile` needs no change: each commit of a landed batch has the trailers of a submission in `landing`
  with its own `Swarm-Patch`.

- [ ] **Step 1: Write the failing test** (add to `test/lander.test.ts`; make row 10 of the table)

```ts
const fiveOps = () => [
    opUnit(11, "mul", "(a, b) => a * b", ["2", "3"], "6"),
    opUnit(12, "sub", "(a, b) => a - b", ["5", "3"], "2"),
    opUnit(13, "div", "(a, b) => a / b", ["8", "2"], "4"),
    opUnit(14, "pow", "(a, b) => a ** b", ["2", "5"], "32"),
    opUnit(15, "mod", "(a, b) => a % b", ["7", "4"], "3"),
];

it("lands 5 patches in one batch, with one gate run and one commit for each patch", async () => {
    const u = await testCtx();
    const ops = fiveOps();
    for (const o of ops) await postOp(u, o);
    const who = [u.ann, u.bob, u.cat, u.ann, u.bob];
    const subs: string[] = [];
    for (let k = 0; k < 5; k++) subs.push(await acceptedSubmission(u, who[k], ops[k].edit));
    const spy = spyChecker(u.ctx.checker);
    expect(await landNext({ ...u.ctx, checker: spy.checker })).toMatchObject({ kind: "landed", submissions: subs });
    expect(spy.commitRuns).toHaveLength(1);
    expect(spy.commitRuns[0].expectedTests).toEqual(ops.map((o) => o.expectedTest));
    expect((await u.ctx.repo.trailersSince(u.f.head)).map((c) => c.trailers["Swarm-Submission"])).toEqual(subs);
    await u.drop();
});

it("does not count a lander_input rejection against the account", async () => {
    const s1 = await acceptedSubmission(t, ann, writeMul);
    await ctx.db.query("UPDATE units SET check_id = 'constructor' WHERE id = 'U-calc-0001'");
    expect(await landNext(ctx)).toEqual({ kind: "rejected", submission: s1 });
    expect(await latestVerdict(t, s1)).toMatchObject({ reason: "resource", counts_against_account: false });
});
```

Wrong builds. A batch of 1: the first test lands 1 submission. One commit for the batch: the trailers list
has 1 item. Expected tests of the last unit only: the spy sees one id. A `lander_input` rejection with the
default `countsAgainstAccount`: the second test sees `true`.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/lander.test.ts` — FAIL.
- [ ] **Step 3: Implement** the migration, the batch, the chain loop, the gate, `stillLanding`, the
  `recordVerdict` option, the helpers.
- [ ] **Step 4: Run** — `npx vitest run test/lander.test.ts test/e2e.test.ts && npm run typecheck` — all
  passed, with rows 10 and 11 of the table. The plan 1 interaction test (row 7) still passes in its
  Task 7 form, because of the fallback to the first submission. Prove the wrong builds of the list.
- [ ] **Step 5: Commit**

```bash
git add migrations/014_batch.sql src/lander.ts src/events.ts src/verdicts.ts test/helpers/ops.ts \
    test/helpers/faults.ts test/lander.test.ts
git commit -m "feat: lander batches of up to 20 with one commit for each patch"
```

---

### Task 11: The lander: the ordered search, faults, flakes, and `unstable`

Spec 7.4 (`FAULT`, `INCONCLUSIVE`), 8.3 (the fault rule, `unstable`), 12.2 rules 6 to 8. Split from the
first version's Task 9.

**Files:**
- Create: `migrations/015_flakes.sql`
- Modify: `src/lander.ts`, `src/events.ts`, `src/ledger.ts` (`flakes` joins `PROJECTION_TABLES`),
  `src/verdicts.ts`, `src/check/verdict.ts`, `test/helpers/faults.ts` (`scriptCommitRuns`),
  `test/lander.test.ts` (row 7, the Task 11 part)
- Test: `test/lander.test.ts` (add tests)

**Interfaces:**
- Consumes: the batch of Task 10, `stopUnitTx`, `recordVerdict`, `MAX_FAULTS`, `MAX_INCONCLUSIVE`.
- Produces:

```ts
// src/lander.ts: LandResult gains
    | { kind: "inconclusive"; submission: string }
    | { kind: "unstable"; submission: string }
// src/check/verdict.ts: VerdictRecord.class gains "INCONCLUSIVE"
// src/verdicts.ts: recordVerdict accepts the class "INCONCLUSIVE"; it opens no repair window for it
```

- Event `check.flaked`, subject the commit, data `{ tests: string[]; submissions: string[]; suspect: string
  }`. Its projection adds 1 to `flakes.count` for each test (`flakes(test_id TEXT PRIMARY KEY, count INTEGER
  NOT NULL, last_seq BIGINT NOT NULL)`) and adds 1 to `submissions.inconclusive_count` of the suspect
  (column `INTEGER NOT NULL DEFAULT 0`). A `verdict.recorded` with class `INCONCLUSIVE` sets the submission
  to `unstable`.

**Decisions:**

- **A `FAULT` in the lander** (controller, M3; spec 7.4 and 8.3). Each run of the lander is
  `judged(commit, expected)`: run it; on `FAULT` (or an exception) run it again, `MAX_FAULTS` (2) runs in
  all. A result that is not `FAULT` is the result. After 2 `FAULT` runs: the tip decides, as the fault rule
  of the intake. If the tip passed in this pass, the commit counts as **failing with cause `resource`** (the
  patch is the cause: 2 faults and a pass of the base). Else the lander stops with `base_fails` and blames
  no patch. Only results that are not `FAULT` enter the search and the compare of the repeat. The first
  version's ruling 22 (one `FAULT` counts as a failure) is withdrawn.
- **The algorithm** of a gate that does not pass. It is not determined by the signature, so here it is:

```ts
// gate = judged(commits[n - 1], expected(batch)) gave a failure (a test failure, or 2 faults after a passing tip).
const tip = await judged(head, []);                            // rule 6; its 2 faults also give base_fails
if (tip.class !== "ACCEPTED") return stopAndAbort("base_fails", head);
let lo = 0, hi = n, failing = gate;                            // prefix k = patches 1..k; prefix 0 passes, prefix n fails
while (hi - lo > 1) {                                          // rule 7: the first i where 1..i fails and 1..i-1 passes
    const mid = Math.floor((lo + hi) / 2);
    const r = await judged(commits[mid - 1], expected(batch.slice(0, mid)));
    if (r.class === "ACCEPTED") lo = mid; else { hi = mid; failing = r; }
}
const i = hi, suspect = batch[i - 1];
const repeat = await judged(commits[i - 1], expected(batch.slice(0, i)));
if (repeat.class === "ACCEPTED") {                             // the two results disagree: INCONCLUSIVE
    await recordFlake(commits[i - 1], failedIds(failing), batch, suspect);   // inconclusive_count + 1
    const extra = await judged(commits[i - 1], expected(batch.slice(0, i)));
    if (extra.class === "ACCEPTED" && suspect.inconclusiveCount + 1 < MAX_INCONCLUSIVE) {
        await abortAll(batch);
        return { kind: "inconclusive", submission: suspect.id };
    }
    await recordUnstable(suspect, extra);                      // verdict INCONCLUSIVE, then stop blocked check_unstable
    await abortAll(without(batch, suspect));
    return { kind: "unstable", submission: suspect.id };
}
const aloneChain = await ctx.repo.buildChain(head, [item(suspect)]);         // rule 8
const alone = aloneChain.ok ? await judged(aloneChain.commits[0], expected([suspect])) : null;
await recordVerdict(/* suspect, only if stillLanding: { ...repeat, class: "REJECTED",
    reason: repeat.cause === "faults" ? "resource" : "interaction" } */,
    { countsAgainstAccount: alone !== null && alone.class !== "ACCEPTED" });
await abortAll(without(batch, suspect));                       // the others form the next batch
return { kind: "rejected", submission: suspect.id };
```

- `head` is `known_head`. Cost of one failure in a batch of 20, with no fault: 1 gate run, 1 run of the tip,
  5 search runs at most (run: for each batch size from 1 to 20 and each failing position, the search finds
  the right position with 5 runs at most), 1 repeat, 1 run alone, and 1 extra run after a disagreement. A
  fault adds 1 run for that step.
- Ruling: a patch that also fails alone keeps the reason `interaction` (or `resource`); spec 12.2 rule 7
  gives that reason, and the field `countsAgainstAccount` carries rule 8.
- Ruling for the extra run: spec 7.4 asks for "one more run" and gives no tie rule. A pass gives the patch
  the benefit ("the flake counts against the test, not the patch"), and the next pass of the lander tries
  the batch again. A fail means that the check "stayed `INCONCLUSIVE`" (spec 8.3): the submission is
  `unstable` and the unit gets the stop `blocked` with `check_unstable`. Ruling (minor 2): the third
  `inconclusive` result of one submission also makes it `unstable` (`MAX_INCONCLUSIVE = 3`), so a flaky
  test cannot make the lander try one batch again with no end.

- [ ] **Step 1: Write the failing test** (add to `test/lander.test.ts`; make row 7 of the table, the Task 11
  part)

```ts
it("finds the patch that breaks the gate only with an earlier patch, and does not count it against the account", async () => {
    const u = await testCtx();
    const [mul, sub, , div, pow] = fiveOps();
    const units = [mul, sub, breakerUnit(16), div, pow];
    for (const o of units) await postOp(u, o);
    const who = [u.ann, u.bob, u.cat, u.ann, u.bob];
    const s: string[] = [];
    for (let k = 0; k < 5; k++) s.push(await acceptedSubmission(u, who[k], units[k].edit));
    const spy = spyChecker(u.ctx.checker);
    expect(await landNext({ ...u.ctx, checker: spy.checker })).toEqual({ kind: "rejected", submission: s[2] });
    expect(spy.commitRuns).toHaveLength(6);                     // gate, tip, 2 search runs, repeat, alone
    expect(await latestVerdict(u, s[2])).toMatchObject({ class: "REJECTED", reason: "interaction", counts_against_account: false });
    expect(await unitStatus(u, "U-calc-0016")).toBe("held");     // the repair window
    expect(await landNext(u.ctx)).toMatchObject({ kind: "landed", submissions: [s[0], s[1], s[3], s[4]] });
    await u.drop();
});

it("rejects a patch that also fails alone on the tip, and counts the rejection", async () => {
    const bomb = join(ctx.config.dataDir, "bomb");               // its presence stands for "10 minutes later"
    const s = await acceptedSubmission(t, ann, async (dir) => {
        await writeFile(join(dir, "src/ops/mul.mjs"), `import { existsSync } from "node:fs";\n`
            + `export default (a, b) => existsSync(${JSON.stringify(bomb)}) ? a + b : a * b;\n`);
    });
    await writeFile(bomb, "");
    expect(await landNext(ctx)).toEqual({ kind: "rejected", submission: s });
    expect(await latestVerdict(t, s)).toMatchObject({ reason: "interaction", counts_against_account: true });
});

it("gives INCONCLUSIVE for a test that fails one time and then passes, and blames no patch", async () => {
    const s = await acceptedSubmission(t, ann, writeMul);
    const flaky = scriptCommitRuns(ctx.checker, { 1: "fail" }, "tests/base/add.test.mjs::add 2 3");
    expect(await landNext({ ...ctx, checker: flaky })).toEqual({ kind: "inconclusive", submission: s });
    expect(await submissionState(t, s)).toBe("accepted");
    expect((await ctx.db.query("SELECT test_id, count FROM flakes")).rows).toEqual([{ test_id: "tests/base/add.test.mjs::add 2 3", count: 1 }]);
    expect((await ctx.db.query("SELECT count(*) AS n FROM verdicts WHERE submission = $1 AND class = 'REJECTED'", [s])).rows[0].n).toBe(0);
    expect(await landNext(ctx)).toMatchObject({ kind: "landed", submission: s });
});

it("marks the patch unstable after its third inconclusive result", async () => {
    const s = await acceptedSubmission(t, ann, writeMul);
    const flaky = scriptCommitRuns(ctx.checker, { 1: "fail", 5: "fail", 9: "fail" }, "tests/base/add.test.mjs::add 2 3");
    const c2 = { ...ctx, checker: flaky };
    expect(await landNext(c2)).toEqual({ kind: "inconclusive", submission: s });
    expect(await landNext(c2)).toEqual({ kind: "inconclusive", submission: s });
    expect(await landNext(c2)).toEqual({ kind: "unstable", submission: s });
});

it("marks the patch unstable and blocks its unit when the extra run fails again", async () => {
    const s = await acceptedSubmission(t, ann, writeMul);
    const flaky = scriptCommitRuns(ctx.checker, { 1: "fail", 4: "fail" }, "tests/base/add.test.mjs::add 2 3");
    expect(await landNext({ ...ctx, checker: flaky })).toEqual({ kind: "unstable", submission: s });
    expect(await submissionState(t, s)).toBe("unstable");
    expect(await latestVerdict(t, s)).toMatchObject({ class: "INCONCLUSIVE" });
    expect(await unitRow(t, "U-calc-0001")).toMatchObject({ stop: "blocked", stop_reason: "check_unstable" });
});

it("runs a faulting repeat again, and blames the patch only after 2 faults and a passing tip", async () => {
    const s = await acceptedSubmission(t, ann, writeMul);
    const bad = scriptCommitRuns(ctx.checker, { 1: "fail", 3: "fault", 4: "fault" }, "tests/base/add.test.mjs::add 2 3");
    expect(await landNext({ ...ctx, checker: bad })).toEqual({ kind: "rejected", submission: s });
    expect(await latestVerdict(t, s)).toMatchObject({ class: "REJECTED", reason: "resource", counts_against_account: false });
    expect(await ctx.repo.headOfMain()).toBe(f.head);
});

it("does not reject a suspect whose unit got a stop during the search", async () => {
    const bomb = join(ctx.config.dataDir, "bomb");
    const s = await acceptedSubmission(t, ann, async (dir) => {
        await writeFile(join(dir, "src/ops/mul.mjs"), `import { existsSync } from "node:fs";\n`
            + `export default (a, b) => existsSync(${JSON.stringify(bomb)}) ? a + b : a * b;\n`);
    });
    await writeFile(bomb, "");
    let calls = 0;
    const stopping: CheckerBackend = {
        checkSubmission: (r) => ctx.checker.checkSubmission(r),
        checkCommit: async (r) => { calls += 1; if (calls === 3) await stopUnit(ctx, owner.id, "U-calc-0001", { kind: "withdrawn" }); return ctx.checker.checkCommit(r); },
    };
    await landNext({ ...ctx, checker: stopping });
    expect(await submissionState(t, s)).toBe("cancelled");
    expect((await ctx.db.query("SELECT count(*) AS n FROM verdicts WHERE submission = $1 AND class = 'REJECTED'", [s])).rows[0].n).toBe(0);
});
```

In a batch of one, the calls are: the gate, the tip, the repeat, then the extra run or the run alone (no
search run, because `n = 1`); each `FAULT` adds one call for its step. In the fault test: call 1 the gate
(fail), 2 the tip (pass), 3 and 4 the repeat (2 faults, after a passing tip: a failure with cause
`resource`), 5 the run alone (delegates and passes, so not counted). Plan 1's test "rejects with reason
resource when the regression run faults only with the patch" stays green: each run with the patch faults 2
times, and the tip passes. Wrong builds. A linear search from the start: 7 runs in the first test. No run
of the tip, or no repeat: 5 runs. A build that blames patch `i` with no repeat: the `INCONCLUSIVE` test
gets `rejected`. No limit of inconclusive results: the third call is `inconclusive`. A build with no run
alone: the bomb test gets `counts_against_account: false`. A build that blames after one `FAULT` (the first
version): the fault test calls the run alone at call 4, which faults, so it gets `counts_against_account:
true`. A lander verdict with no state guard: the stop test sees a `REJECTED` row.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/lander.test.ts` — FAIL.
- [ ] **Step 3: Implement** the migration, `judged`, the algorithm, the events and projections,
  `scriptCommitRuns`.
- [ ] **Step 4: Run** — `npx vitest run test/lander.test.ts test/e2e.test.ts && npm run typecheck` — all
  passed. Prove the wrong builds of the list.
- [ ] **Step 5: Commit**

```bash
git add migrations/015_flakes.sql src/lander.ts src/events.ts src/ledger.ts src/verdicts.ts src/check/verdict.ts \
    test/helpers/faults.ts test/lander.test.ts
git commit -m "feat: lander search, run alone, faults, flakes, unstable"
```

---

### Task 12: Owner changes through the lander

Spec 12.3, 12.6 (private project). Split from the first version's Task 10: this task has the owner change
and the lander queue; Task 13 has reverts.

**Files:**
- Create: `migrations/016_changes.sql`, `src/changes.ts`
- Modify: `src/lander.ts`, `src/events.ts`, `src/ledger.ts` (`changes` joins `PROJECTION_TABLES`),
  `src/errors.ts`, `test/helpers/repo.ts` (`commitToMain`, `makePatchAt`), `test/helpers/scenario.ts`
  (`ownerPatch`, `landChange`, `setPublic`)
- Test: `test/changes.test.ts`

**Interfaces:**
- Consumes: `staticGuard` (owner mode), `buildChain`, `loadManifestAt`, `lockProject`.
- Produces:

```ts
// src/changes.ts
export function ownerChange(ctx: Ctx, accountId: string, input: { patchSha256: string; baseCommit: string; title: string }):
    Promise<{ change: string; pathClass: PathClass }>;
// src/lander.ts: LandResult gains { kind: "change"; change: string; result: "landed" | "rejected"; commit?: string }
// src/errors.ts: DomainCode gains "public" | "guard" ("role" exists)
```

- Table `changes` (a projection): `id TEXT PRIMARY KEY`, `kind TEXT` (`owner`, `revert`), `account`,
  `patch_sha256`, `base_commit`, `title`, `reverts_unit TEXT`, `reason TEXT`, `path_class TEXT`, `state
  TEXT` (`accepted`, `landing`, `landed`, `rejected`), `commit TEXT`, `created_seq BIGINT`.
- Events: `change.created` (data `{ kind, account, patchSha256, baseCommit, title, revertsUnit: string |
  null, reason: string | null, pathClass }`), `change.landing`, `change.landing_aborted`, `change.landed`
  (data `{ commit }`), `change.rejected` (data `{ reason: "does_not_apply" | "test_failed" | "resource";
  failures: Failure[] }`).

**Decisions:**

- **`ownerChange`** (spec 12.3, 12.6). The account must have the role `owner`, else
  `DomainError("role")`. The manifest at the head of `main` must have `public = false`, else
  `DomainError("public")` (spec 12.6: in a public project the human-only actions are on a web page, stage
  2). The patch is in the store (`patch`). The title has 1 to 100 characters and no line break (`title`).
  `buildCommit(baseCommit, [patch])` must apply (`does_not_apply`). The guard runs in owner mode with the
  contents, as Task 2; a refusal gives `DomainError("guard", <code>)`. Then record `change.created`.
- An owner change gets no intake check. It gets the guard here and the regression gate in the lander.
  Ruling: spec 12.3 names the gate as the only check of an owner change.
- **The lander queue** (spec 12.2 rule 1): in `landPass`, after `reconcile` and the stop check, and before a
  swarm batch, the lander takes the oldest `accepted` change of kind `revert` (Task 13), else the oldest of
  kind `owner`. **A change is a batch of its own.** Ruling: a failed gate then blames that change with no
  search, and its commit has its own trailers. The lander records `change.landing`, builds a chain of one
  item on `known_head` (message `Owner change: <title>`, and the trailers of the Global Constraints), pushes
  to staging, and runs the gate (with the fault rule of Task 11). On a pass: fast-forward, record
  `change.landed`, set `known_head`; return `{ kind: "change", change, result: "landed", commit }`. On a gate
  failure: run the tip; a tip that is not `ACCEPTED` stops the lander (`base_fails`); else record
  `change.rejected` with reason `test_failed` (or `resource` after 2 faults), insert an inbox row of kind
  `verdict` for the owner account, and return `result: "rejected"`. A chain that does not apply gives
  `change.rejected` with reason `does_not_apply`.
- **Reconcile** keeps the rule of plan 1's repair I2 and adds one case: a commit is also ours when its
  `Swarm-Change` trailer names a change in `landing` or `accepted` with the same `Swarm-Patch` (then record
  `change.landed`). Each other commit is foreign and stops the lander.
- The hub reads the manifest at each use with `loadManifestAt` of the head, the base, or `known_head`, so a
  landed manifest change takes effect at once (spec 12.3). The test "refuses ... in a public project"
  shows it.

- [ ] **Step 1: Write the failing test** in `test/changes.test.ts` (`beforeEach` also calls `postFixtureUnits()`)

```ts
it("lands an owner change on a forbidden path before an older swarm patch", async () => {
    const s = await acceptedSubmission(t, ann, writeMul);
    const sha = await ownerPatch(t, async (dir) => {
        await mkdir(join(dir, ".github"), { recursive: true });
        await writeFile(join(dir, ".github/ci.yml"), "on: workflow_dispatch\n");
    });
    const { change, pathClass } = await ownerChange(ctx, owner.id, { patchSha256: sha, baseCommit: f.head, title: "Add the CI file" });
    expect(pathClass).toBe("forbidden");
    expect(await landNext(ctx)).toMatchObject({ kind: "change", change, result: "landed" });
    expect((await ctx.repo.trailersSince(f.head))[0].trailers).toEqual({ "Swarm-Change": change, "Swarm-Account": "owner", "Swarm-Patch": sha });
    expect(await landNext(ctx)).toMatchObject({ kind: "landed", submission: s });
});

it("refuses an owner change from a contributor, with a symbolic link, and in a public project", async () => {
    const sha = await ownerPatch(t, async (dir) => { await writeFile(join(dir, "README.md"), "calc\n"); });
    await expect(ownerChange(ctx, ann.id, { patchSha256: sha, baseCommit: f.head, title: "x" })).rejects.toMatchObject({ code: "role" });
    const link = await ownerPatch(t, async (dir) => { await symlink("/etc/passwd", join(dir, "src/link")); });
    await expect(ownerChange(ctx, owner.id, { patchSha256: link, baseCommit: f.head, title: "x" })).rejects.toMatchObject({ code: "guard" });
    await setPublic(t);
    await expect(ownerChange(ctx, owner.id, { patchSha256: sha, baseCommit: await ctx.repo.headOfMain(), title: "x" }))
        .rejects.toMatchObject({ code: "public" });
});

it("rejects an owner change that fails the regression gate, and keeps main", async () => {
    const sha = await ownerPatch(t, async (dir) => { await writeFile(join(dir, "src/ops/add.mjs"), "export default () => 0;\n"); });
    const { change } = await ownerChange(ctx, owner.id, { patchSha256: sha, baseCommit: f.head, title: "Break add" });
    expect(await landNext(ctx)).toMatchObject({ kind: "change", change, result: "rejected" });
    expect(await ctx.repo.headOfMain()).toBe(f.head);
});
```

Wrong builds. No priority for changes: the first test lands `s` first. No role check: ann gets a change. No
public check: the last line of the second test gets a change. A change that lands with no gate: the third
test moves `main`.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/changes.test.ts` — FAIL, no module.
- [ ] **Step 3: Implement** the migration, `ownerChange`, the queue, the reconcile case, the events and
  projections, the helpers.
- [ ] **Step 4: Run** — `npx vitest run test/changes.test.ts test/lander.test.ts && npm run typecheck` — all
  passed. Prove the wrong builds of the list.
- [ ] **Step 5: Commit**

```bash
git add migrations/016_changes.sql src/changes.ts src/lander.ts src/events.ts src/ledger.ts src/errors.ts \
    test/helpers/repo.ts test/helpers/scenario.ts test/changes.test.ts
git commit -m "feat: owner changes through the lander, before swarm patches"
```

---

### Task 13: Reverts, suspect units, and the revert by another path

Spec 8.1 (`suspect`), 12.4, 15 (detection of a direct push). Split from the first version's Task 10.

**Files:**
- Create: `migrations/017_reverts.sql` (also the column `lander_state.stopped_from`)
- Modify: `src/changes.ts`, `src/lander.ts`, `src/stops.ts` (`resumePart` of the lander), `src/events.ts`,
  `src/holds.ts`
- Test: `test/reverts.test.ts`

**Interfaces:**
- Consumes: `makeRevertPatch`, `stopUnitTx`, `lockProject`, `SUSPECT_S`, the queue of Task 12.
- Produces:

```ts
// src/changes.ts
export type RevertReason = "harm" | "defect" | "other";
export function ownerRevert(ctx: Ctx, accountId: string, input: { unit: string; reason: RevertReason }): Promise<{ change: string }>;
export function confirmUnit(ctx: Ctx, accountId: string, unitId: string): Promise<void>;
```

- Columns `units.landed_commit TEXT` (the projection of `unit.landed` sets it from `data.commit`, which
  plan 1 already records) and `units.suspect_until TIMESTAMPTZ`.
- Events: `unit.reverted` (data `{ change: string | null; commit: string }`), `unit.suspect` (data `{
  revertedUnit: string; until: string }`), `unit.confirmed` (data `{ cause: "owner" | "time" }`).

**Decisions:**

- **`ownerRevert`** (spec 12.4). Role `owner` and a private project, as `ownerChange`. The unit must be
  `landed` or `suspect`, else `DomainError("state")`. The patch is `makeRevertPatch(units.landed_commit)`,
  stored in the patch store. Then record `change.created` with kind `revert`; the lander takes it first
  (Task 12), with the message `Revert <unit id>: <title of the unit>` and the trailer `Swarm-Reverts`.
  Ruling: the revert names a unit, not a submission, because a unit lands exactly one submission while
  `parallel = 1`.
- **The effects of a revert**, in the transaction of `change.landed`, with the project lock first: record
  `unit.reverted` (status `reverted`, final); for each `landed` unit whose `deps` contain the reverted unit,
  record `unit.suspect` with `until = now + SUSPECT_S`; for each unit that is not landed, not reverted, and
  not withdrawn, whose `deps` contain the reverted unit, `stopUnitTx(... { kind: "blocked", reason:
  "dependency_reverted" })`, which cancels its live submissions (spec 8.1). Ruling: only direct dependents,
  as spec 12.4 says "in its `deps`".
- **The limit of a revert** (minor 1). A revert removes only the commit of the reverted unit. If a landed
  dependent imports a file of that commit, the regression gate of the revert fails and the revert is
  rejected (`change.rejected` `test_failed`). Stage 1 does not revert the dependents in the same change. The
  owner then reverts the dependents first (newest first), or writes one owner change that removes both.
  Exit test 10 (Task 18) avoids this case on purpose: `sub.mjs` does not import `mul.mjs`.
- A `suspect` unit does not satisfy a dependency in `next` (its query asks for `d.status = 'landed'`).
  Ruling: its work can go away, so new work must not build on it until a human or the time limit confirms
  it.
- **`confirmUnit`**: role `owner`; the unit must be `suspect` (`state`); record `unit.confirmed` with cause
  `owner` (status `landed`). `closeDueHolds` records `unit.confirmed` with cause `time` for each `suspect`
  unit with `suspect_until < now`. Ruling: spec 8.1 asks for 14 days "with a passing regression gate";
  `main` only moves to a commit that passed the gate (spec 12.2 rule 5), so the time alone is the rule.
- **A revert that reaches `main` by another path** (spec 12.4 rule 5, 15). A commit with a `Swarm-Reverts`
  trailer and no matching change is foreign: reconcile stops the lander with `foreign_commit`, and records
  nothing about the unit. `reconcile` moves `known_head` to the last commit that it read, also when it stops
  (`src/lander.ts`, the `UPDATE lander_state SET known_head` after the loop), so `known_head` cannot give the
  range at the resume. Thus: a new operational column `lander_state.stopped_from TEXT`. When reconcile stops
  on a foreign commit and `stopped_from` is null, it writes there the `known_head` from before the move (in
  the same transaction). `resumePart(ctx, ownerId, "lander")` (Task 6), in one transaction that calls
  `lockProject` first: reads `trailersSince(stopped_from)`; applies the effects of a revert (with `change:
  null`) for each `Swarm-Reverts` trailer that names a unit in `landed` or `suspect`; sets `known_head` to
  the head of `main`; and clears `stopped_from`. Ruling (gate recheck N1): `known_head` is not kept back,
  because then each pass would stop again and write one more alert. Ruling (controller, minor 5): a direct push can carry any
  trailer and can revert nothing, so the hub must not make a unit `reverted` (final) and cancel the work of
  its dependents on the word of a trailer; the human who accepts the push also accepts its revert. This
  replaces the first version's ruling 23 (record the revert at reconcile time).

- [ ] **Step 1: Write the failing test** in `test/reverts.test.ts`

```ts
async function mulAndSubLanded(): Promise<TestCtx> {
    const u = await testCtx();
    const mul = opUnit(11, "mul", "(a, b) => a * b", ["2", "3"], "6");
    const sub = opUnit(12, "sub", "(a, b) => a - b", ["5", "3"], "2", { deps: ["U-calc-0011"] });
    await postOp(u, mul);
    await postOp(u, sub);
    await acceptedSubmission(u, u.ann, mul.edit);
    expect(await landNext(u.ctx)).toMatchObject({ kind: "landed" });
    await acceptedSubmission(u, u.bob, sub.edit);
    expect(await landNext(u.ctx)).toMatchObject({ kind: "landed" });
    return u;
}

it("reverts a unit: its work goes, a landed dependent is suspect, an open dependent is blocked, an independent unit is not changed", async () => {
    const u = await mulAndSubLanded();
    const div = opUnit(13, "div", "(a, b) => a / b", ["8", "2"], "4", { deps: ["U-calc-0011"] });
    const pow = opUnit(14, "pow", "(a, b) => a ** b", ["2", "5"], "32");
    await postOp(u, div);
    await postOp(u, pow);
    const sDiv = await acceptedSubmission(u, u.cat, div.edit);
    const sPow = await acceptedSubmission(u, u.ann, pow.edit);
    await ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0011", reason: "defect" });
    expect(await landNext(u.ctx)).toMatchObject({ kind: "change", result: "landed" });
    expect(await unitRow(u, "U-calc-0011")).toMatchObject({ status: "reverted" });
    expect(await unitRow(u, "U-calc-0012")).toMatchObject({ status: "suspect" });
    expect(await unitRow(u, "U-calc-0013")).toMatchObject({ stop: "blocked", stop_reason: "dependency_reverted" });
    expect(await submissionState(u, sDiv)).toBe("cancelled");
    expect(await unitRow(u, "U-calc-0014")).toMatchObject({ stop: "none", status: "held" });
    expect(await landNext(u.ctx)).toMatchObject({ kind: "landed", submissions: [sPow] });
    const head = await u.ctx.repo.headOfMain();
    expect(await u.ctx.repo.readFile(head, "src/ops/mul.mjs")).toBeNull();
    expect(await u.ctx.repo.readFile(head, "tests/units/U-calc-0011/mul.test.mjs")).toBeNull();
    expect(await u.ctx.repo.readFile(head, "src/ops/sub.mjs")).not.toBeNull();
    expect(await u.ctx.repo.readFile(head, "src/ops/div.mjs")).toBeNull();
    await u.drop();
});

it("returns a suspect unit to landed after 14 days", async () => {
    const u = await mulAndSubLanded();
    await ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0011", reason: "defect" });
    expect(await landNext(u.ctx)).toMatchObject({ kind: "change", result: "landed" });
    u.advance(1209600);
    expect(await sweepHolds(u.ctx)).toBe(0);
    u.advance(1);
    expect(await sweepHolds(u.ctx)).toBe(1);
    expect(await unitRow(u, "U-calc-0012")).toMatchObject({ status: "landed" });
    await u.drop();
});

it("returns a suspect unit to landed when the owner confirms it, and refuses a confirmation from a contributor", async () => {
    const u = await mulAndSubLanded();
    await ownerRevert(u.ctx, u.owner.id, { unit: "U-calc-0011", reason: "defect" });
    await landNext(u.ctx);
    await expect(confirmUnit(u.ctx, u.ann.id, "U-calc-0012")).rejects.toMatchObject({ code: "role" });
    await confirmUnit(u.ctx, u.owner.id, "U-calc-0012");
    expect(await unitRow(u, "U-calc-0012")).toMatchObject({ status: "landed" });
    await u.drop();
});

it("stops on a revert that reaches main by another path, and applies it only when the owner resumes the lander", async () => {
    const u = await mulAndSubLanded();
    await commitToMain(u.f, async (dir) => {
        await rm(join(dir, "src/ops/mul.mjs"));
        await rm(join(dir, "tests/units/U-calc-0011"), { recursive: true });
    }, "Revert U-calc-0011\n\nSwarm-Reverts: U-calc-0011");
    const before = await landerState(u.ctx);
    expect(await landNext(u.ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    expect(await unitRow(u, "U-calc-0011")).toMatchObject({ status: "landed" });
    const stopped = await landerState(u.ctx);
    expect(stopped.knownHead).toBe(await u.ctx.repo.headOfMain());           // reconcile moved known_head: the range from it is empty
    expect((await u.ctx.db.query("SELECT stopped_from FROM lander_state")).rows[0].stopped_from).toBe(before.knownHead);
    await resumePart(u.ctx, u.owner.id, "lander");
    expect((await u.ctx.db.query("SELECT stopped_from FROM lander_state")).rows[0].stopped_from).toBeNull();
    expect(await unitRow(u, "U-calc-0011")).toMatchObject({ status: "reverted" });
    expect(await unitRow(u, "U-calc-0012")).toMatchObject({ status: "suspect" });
    await u.drop();
});
```

Wrong builds. A revert that does not run before the swarm batch: `div` lands. No `suspect`: unit 12 stays
`landed`. No stop for an open dependent: `sDiv` lands. A reconcile that applies a revert trailer: unit 11 is
`reverted` before the resume. A resume that does not read the trailers, or that reads them from
`known_head` (the first text of this plan): unit 11 stays `landed` after it, because `known_head` is already
the head. No `stopped_from`: the `stopped_from` lines fail.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/reverts.test.ts` — FAIL.
- [ ] **Step 3: Implement** the migration, `ownerRevert`, the effects, `confirmUnit`, the suspect sweep, the
  trailers in the lander resume.
- [ ] **Step 4: Run** — `npx vitest run test/reverts.test.ts test/changes.test.ts test/switches.test.ts test/lander.test.ts && npm run typecheck` — all passed. Prove the wrong builds of the list.
- [ ] **Step 5: Commit**

```bash
git add migrations/017_reverts.sql src/changes.ts src/lander.ts src/stops.ts src/events.ts src/holds.ts test/reverts.test.ts
git commit -m "feat: reverts through the lander, suspect units, a direct revert accepted by the owner"
```

---

### Task 14: The landing rule at landing time, the last read of the stops, and the wait for a human

Spec 8.1 (the hold of a wait for a human), 8.3 (`stale`), 11.6 rule 3, 12.1, 12.2 rule 5.

**Files:**
- Create: `migrations/018_waiting.sql`
- Modify: `src/lander.ts`, `src/events.ts`, `src/holds.ts`
- Test: `test/landingRule.test.ts`

**Interfaces:**
- Consumes: `verdicts.path_class`, `loadManifestAt`, `WAIT_FOR_HUMAN_S`, the `alerts` table.
- Produces:

```ts
export function landingRule(m: Manifest, pathClass: PathClass | null): "land" | "needs_review";
```

- Events `submission.waiting` (data `{ cause: "needs_review"; until: string }`) and `submission.stale`
  (data `{}`). Column `submissions.wait_until TIMESTAMPTZ`.

**Decisions:**

- `landingRule`: a private project gives `land` for `contained`, `native`, and `protected`. A public project
  gives `needs_review` for each class in stage 1. `null`, `judge`, and `forbidden` give `needs_review` (the
  guard refuses these for a swarm patch, so they never come). Ruling: spec 11.6 rule 3 says the desk treats
  a path as contained only after its escape check passed; stage 1 has no escape check, so a contained path
  counts as native, and a native path needs two reviews, which stage 1 does not have.
- **The rule applies at landing time** (spec 12.1). The batch takes submissions in state `accepted` or
  `waiting`. For each one, the lander reads the manifest at `known_head` and the `path_class` of the newest
  `ACCEPTED` verdict of the submission, and applies `landingRule`. A submission that gets `needs_review`
  leaves the batch. If it is `accepted`, the lander records `submission.waiting` with `until = now +
  WAIT_FOR_HUMAN_S` and inserts an `alerts` row of kind `needs_review` with data `{ submission, unit }`. A
  `waiting` submission that gets `land` enters the batch. The projection of `submission.landing` accepts
  both states.
- **The last read before the move** (spec 12.2 rule 5). After the gate passes, the lander reads the stop of
  each unit of the batch and applies `landingRule` again, in one transaction with `lockProject` first. If
  one submission no longer qualifies, the lander removes it and goes back to the build of the chain, with a
  new gate run. A stopped unit's submission is already `cancelled` (Task 5). A submission that now gets
  `needs_review` gets `submission.waiting` and an alert, as above. If the batch is empty, return `idle`.
  Else fast-forward.
- `closeDueHolds` records `submission.stale` for each `waiting` submission with `wait_until < now`. Its
  projection sets the state `stale`, sets the unit `ready` when it has no active lease and no live
  submission, and appends `{ reason: "stale" }` to `dead`.

- [ ] **Step 1: Write the failing test** in `test/landingRule.test.ts` (`beforeEach` also calls `postFixtureUnits()`)

```ts
it.each([
    [false, "contained", "land"], [false, "native", "land"], [false, "protected", "land"],
    [true, "contained", "needs_review"], [true, "native", "needs_review"], [true, "protected", "needs_review"],
    [false, null, "needs_review"],
])("public = %s, class %s gives %s", (pub, pathClass, want) => {
    expect(landingRule({ ...manifest, public: pub }, pathClass as PathClass | null)).toBe(want);
});

it("keeps a patch that was accepted while the project was private out of main after it became public", async () => {
    const s = await acceptedSubmission(t, ann, writeMul);
    await setPublic(t);
    expect(await landNext(ctx)).toEqual({ kind: "idle" });
    expect(await submissionState(t, s)).toBe("waiting");
    expect(await alertKinds(t)).toEqual(["needs_review"]);
    expect(await ctx.repo.readFile(await ctx.repo.headOfMain(), "src/ops/mul.mjs")).toBeNull();
});

it("makes a waiting patch stale after 72 hours and ends its hold", async () => {
    const s = await acceptedSubmission(t, ann, writeMul);
    await setPublic(t);
    await landNext(ctx);
    advance(259200);
    expect(await sweepHolds(ctx)).toBe(0);
    advance(1);
    expect(await sweepHolds(ctx)).toBe(1);
    expect(await submissionState(t, s)).toBe("stale");
    expect((await takeUnit(t, bob)).unit).toMatchObject({ id: "U-calc-0001", dead: [{ reason: "stale" }] });
});

it("does not land a patch whose unit got a stop during the gate run of its batch", async () => {
    const s1 = await acceptedSubmission(t, ann, writeMul);
    const s2 = await acceptedSubmission(t, bob, writeSub);
    const withdraw = () => stopUnit(ctx, owner.id, "U-calc-0002", { kind: "withdrawn" });
    expect(await landNext({ ...ctx, checker: beforeRun(ctx.checker, "commit", withdraw) }))
        .toMatchObject({ kind: "landed", submissions: [s1] });
    expect(await submissionState(t, s2)).toBe("cancelled");
    const head = await ctx.repo.headOfMain();
    expect(await ctx.repo.readFile(head, "src/ops/sub.mjs")).toBeNull();
    expect(await ctx.repo.readFile(head, "src/ops/mul.mjs")).not.toBeNull();
});
```

`beforeRun` withdraws the unit before the first commit run, which is the gate of the batch. Wrong builds. A
rule applied when the patch enters the queue: the second test lands `mul`. No last read: the fourth test
lands `sub`. A wait with no time limit: the stale test never ends the hold.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/landingRule.test.ts` — FAIL.
- [ ] **Step 3: Implement** the migration, `landingRule`, the selection, the last read, the stale sweep.
- [ ] **Step 4: Run** — `npx vitest run test/landingRule.test.ts test/lander.test.ts test/changes.test.ts && npm run typecheck` — all passed. Prove the wrong builds of the list.
- [ ] **Step 5: Commit**

```bash
git add migrations/018_waiting.sql src/lander.ts src/events.ts src/holds.ts test/landingRule.test.ts
git commit -m "feat: landing rule at landing time, last read of stops, wait for a human"
```

---

### Task 15: The owner tools on MCP

Spec 9.3 (credentials), 12.6, 14.2, 14.3 (a planner never reads contributor notes), 14.6. Split from the
first version's Task 12: this task has the roles and the tools; Task 16 has the HTTP route and the CLI
flag.

**Files:**
- Create: `src/mcp/owner.ts`, `src/queue.ts`, `test/helpers/owner.ts`
- Modify: `src/mcp/handler.ts` (`createMcp`), `src/accounts.ts` (`ROLES`), `src/events.ts` (the role type of
  `account.created`), `test/helpers/ctx.ts` (a `planner` account)
- Test: `test/owner.test.ts`

**Interfaces:**
- Consumes: `postUnit`, `updateUnit`, `stopUnit`, `resumeUnit`, `stopPart`, `resumePart`, `partState`,
  `ownerChange`, `ownerRevert`, `confirmUnit`, `toToolError`, `authenticate`.
- Produces:

```ts
// src/accounts.ts: ROLES becomes ["contributor", "planner", "owner"]; the input type of createAccount follows
export const PLANNER_TOOLS: readonly string[];   // owner_post_units, owner_update_unit, owner_withdraw, owner_stop_unit, owner_resume, owner_stop, owner_queue_status
export const HUMAN_TOOLS: readonly string[];     // owner_change, owner_revert, owner_confirm, owner_human_queue
export function registerOwnerTools(server: McpServer, ctx: Ctx, account: { id: string; role: string }): void;
export function queueStatus(ctx: Ctx): Promise<QueueStatus>;
export interface QueueStatus {
    units: Record<string, number>; stops: Record<string, number>; submissions: Record<string, number>;
    parts: Record<"issue" | "intake" | "lander", { stopped: boolean; cause: string | null }>;
    oldestQueuedS: number | null; alerts: { kind: string; data: Record<string, unknown>; at: string }[];
}
```

- `test/helpers/ctx.ts` adds `planner` (role `planner`) to `TestCtx`.

**Decisions:**

- **Tools by role.** The factory of `createMcp` builds a server for each request and has the account in
  `rc.authInfo.extra.account` (the route `/mcp` puts the whole account, with its role, there). The factory
  registers the seven swarm tools for `contributor`, `PLANNER_TOOLS` for `planner`, and `PLANNER_TOOLS` and
  `HUMAN_TOOLS` for `owner` (`registerOwnerTools`). The gate reviewer ran a probe: the tool list can depend
  on the role in the factory. Ruling: the roles do not mix. An owner who wants to contribute uses a
  contributor account, so the two-party rule (12.6) has two identities to compare. Each function of
  `src/changes.ts` and `resumePart` also checks the role itself, so a missing tool is not the only guard.
- **A call to a tool that is not in the list of the role** rejects with a protocol error (the gate reviewer
  ran it: `ProtocolError: Tool owner_revert not found`; the call throws, it does not return `isError`).
  Ruling (controller, B2): this is the behavior of the MCP library, and the test asserts it.
- **`queueStatus`** counts the units by status **for the units with the stop `none` only**, and counts the
  stops on their own (`stops: { paused, blocked, withdrawn }`). Ruling (minor 11): a stopped unit has the
  status `ready` (ruling 4) but is not ready for work (spec 8.1), so the count of `ready` must not hold it.
- The tools. Each reply is one text item with the JSON of the reply, and errors go through `toToolError`.

| Tool | Input (zod) | Calls, and reply |
|---|---|---|
| `owner_post_units` | `units`: 1 to 20 objects, each the `unit.toml` keys in snake_case plus `bundle`: 0 to 20 `{ name, content }` (`content` is UTF-8 text, 65536 characters maximum) | `postUnit` for each unit, in order. Reply `{ results: ({ id, ok: true, expectedTests } \| { id, ok: false, error: <code> })[] }`. One refusal does not stop the others |
| `owner_update_unit` | `unit`, `changes` (the optional snake_case keys), `bundle?` | `updateUnit`. Reply `{ id, expectedTests }` |
| `owner_withdraw` | `unit` | `stopUnit(... { kind: "withdrawn" })`. Reply `{ unit, stop: "withdrawn" }` |
| `owner_stop_unit` | `unit`, `stop: "paused" \| "blocked"`, `reason?: "needs_decision" \| "missing_dependency"` (required for `blocked`) | `stopUnit`. Reply `{ unit, stop, reason }` |
| `owner_resume` | exactly one of `unit` and `part: "issue" \| "intake" \| "lander"` | `resumeUnit`, or `resumePart(ctx, account.id, part)`, which refuses `lander` for a planner with `role` (Task 6). Reply `{ resumed: <unit or part> }` |
| `owner_stop` | none | `stopPart(... "issue", "owner_stop")` in a transaction with `lockProject` first. Reply `{ issue: "stopped" }` |
| `owner_queue_status` | none | `queueStatus`. Counts and typed fields only, 20 newest alerts |
| `owner_change` | `patch_sha256`, `base_commit`, `title` | `ownerChange`. Reply `{ change, pathClass }` |
| `owner_revert` | `unit`, `reason: "harm" \| "defect" \| "other"` | `ownerRevert`. Reply `{ change }` |
| `owner_confirm` | `unit` | `confirmUnit`. Reply `{ unit, status: "landed" }` |
| `owner_human_queue` | none | The 50 newest rows of `owner_queue`: `{ notes: { unit, account: <handle>, reason, note, createdAt }[] }` |

- Ruling: `owner_stop_unit` is not in the list of spec 14.2. Stage 1 has no other way to start `paused`, or
  `blocked` with `needs_decision` or `missing_dependency`, and a stop that nothing can start cannot be
  tested or used.
- Ruling: bundle files go inline as text, because a bundle is a small set of test files that the planner
  wrote; the patch of an owner change goes by HTTPS (Task 16; spec 6: "a model must not write a large patch
  as a tool argument").
- `owner_human_queue` is the only tool that returns text from contributors. A planner does not have it
  (spec 14.3).

- [ ] **Step 1: Write the failing test** in `test/owner.test.ts` (`beforeEach` starts `server = await
  startTestServer(ctx)`; it does not post units)

```ts
const SWARM_TOOLS = ["swarm_beat", "swarm_context", "swarm_join", "swarm_next", "swarm_release", "swarm_status", "swarm_submit"];
const names = async (token: string) => (await (await connect(server.url, token)).listTools()).tools.map((x) => x.name).sort();

it("lists the tools of each role", async () => {
    expect(await names(ann.token)).toEqual(SWARM_TOOLS);
    expect(await names(planner.token)).toEqual([...PLANNER_TOOLS].sort());
    expect(await names(owner.token)).toEqual([...PLANNER_TOOLS, ...HUMAN_TOOLS].sort());
});

it("posts units with bundles, and gives the result of each", async () => {
    const addAgain = Buffer.from(`export const tests = { "add 1 1": { args: ["add", "1", "1"], expected: "2" } };\n`);
    const r = await call(await connect(server.url, planner.token), "owner_post_units", { units: [
        unitArg(unit1, [{ name: "mul.test.mjs", content: mulTest }]),
        unitArg({ ...unit1, id: "U-calc-0008", scopeWrite: ["src/ops/neg.mjs"] }, [{ name: "add.test.mjs", content: addAgain }]),
    ] });
    expect(r.results).toEqual([
        { id: "U-calc-0001", ok: true, expectedTests: ["tests/units/U-calc-0001/mul.test.mjs::mul 2 3"] },
        { id: "U-calc-0008", ok: false, error: "passes_on_base" },
    ]);
});

it("refuses a human-only action from a planner, in the tool list and in the function", async () => {
    const p = await connect(server.url, planner.token);
    await expect(callRaw(p, "owner_revert", { unit: "U-calc-0001", reason: "defect" })).rejects.toThrow(/not found/);
    await expect(ownerRevert(ctx, planner.id, { unit: "U-calc-0001", reason: "defect" })).rejects.toMatchObject({ code: "role" });
    const r = await callRaw(p, "owner_resume", { part: "lander" });
    expect(JSON.parse(r.content[0].text)).toEqual({ error: "role" });
});

it("gives the queue status with counts and typed fields only, and the notes only to an owner", async () => {
    await postFixtureUnits();
    await stopUnit(ctx, owner.id, "U-calc-0003", { kind: "paused" });
    const n = await takeUnit(t, bob);
    await release(ctx, n.lease.token, { reason: "other", note: "SECRET-NOTE" });
    const q = await call(await connect(server.url, planner.token), "owner_queue_status", {});
    expect(JSON.stringify(q)).not.toContain("SECRET-NOTE");
    expect(q).toMatchObject({ units: { ready: 2 }, stops: { paused: 1 },
        parts: { issue: { stopped: false }, intake: { stopped: false }, lander: { stopped: false } } });
    const h = await call(await connect(server.url, owner.token), "owner_human_queue", {});
    expect(h.notes).toEqual([expect.objectContaining({ unit: "U-calc-0001", account: "bob", reason: "other", note: "SECRET-NOTE" })]);
});

it("stops all issue with owner_stop, and gives work again with owner_resume", async () => {
    await postFixtureUnits();
    const p = await connect(server.url, planner.token);
    await call(p, "owner_stop", {});
    const a = await connect(server.url, ann.token);
    const j = await call(a, "swarm_join", { capabilities: joinInput.capabilities, client_name: "test-cli", model_name: "test-model" });
    expect(await call(a, "swarm_next", { session: j.session })).toMatchObject({ kind: "none", reason: "stopped" });
    await call(p, "owner_resume", { part: "issue" });
    expect(await call(a, "swarm_next", { session: j.session })).toMatchObject({ kind: "unit", unit: { id: "U-calc-0001" } });
});

it("lands an owner change that an owner sends through MCP", async () => {
    const sha = await ctx.store.put(await f.makePatch(async (dir) => { await writeFile(join(dir, "README.md"), "calc\n"); }));
    const c = await call(await connect(server.url, owner.token), "owner_change", { patch_sha256: sha, base_commit: f.head, title: "Add a readme" });
    expect(await landNext(ctx)).toMatchObject({ kind: "change", change: c.change, result: "landed" });
});
```

Wrong builds. One tool list for all roles: the first test fails, and the planner's `owner_revert` call does
not throw. A `resumePart` with no role check: the planner resumes the lander. A queue status that counts a
stopped unit as `ready`: `ready` is 3. A queue status that returns rows of `owner_queue`: the note appears.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/owner.test.ts` — FAIL.
- [ ] **Step 3: Implement** the role, the tools, `queueStatus`, the helpers.
- [ ] **Step 4: Run** — `npx vitest run test/owner.test.ts test/mcp.test.ts test/accounts.test.ts && npm run typecheck` — all passed. Prove the first three wrong builds.
- [ ] **Step 5: Commit**

```bash
git add src/mcp/owner.ts src/queue.ts src/mcp/handler.ts src/accounts.ts src/events.ts \
    test/helpers/owner.ts test/helpers/ctx.ts test/owner.test.ts
git commit -m "feat: planner and owner tools on MCP"
```

---

### Task 16: The owner patch route and the CLI flag

Spec 6 (bulk data by HTTPS), 12.6. Split from the first version's Task 12.

**Files:**
- Modify: `src/http/app.ts`, `src/cli.ts`
- Test: `test/owner.test.ts` (add a test), `test/e2e.test.ts` (add a test)

**Interfaces:**
- Route `PUT /v1/owner/patches`: body the patch bytes, `Authorization: Bearer <account token>`. No token or
  a wrong token gives 401; a token of an account that is not `owner` gives 403; over `maxPatchBytes` gives
  413. Reply `{ "patch_sha256": "<hex>" }`.
- `runCli` `account:create` gains `--planner` next to `--owner` (the two together give an error).

**Decisions:**
- The route stores the bytes with `ctx.store.put`; it records no event (the store is content-addressed,
  as the lease upload route of plan 1).

- [ ] **Step 1: Write the failing test**

In `test/owner.test.ts`:

```ts
it("takes an owner patch over HTTPS only from an owner, and lands it as an owner change", async () => {
    const patch = await f.makePatch(async (dir) => { await writeFile(join(dir, "README.md"), "calc\n"); });
    const put = (token: string) => fetch(`${server.url}/v1/owner/patches`, { method: "PUT", body: patch, headers: { authorization: `Bearer ${token}` } });
    expect((await put("nope")).status).toBe(401);
    expect((await put(planner.token)).status).toBe(403);
    const { patch_sha256 } = await (await put(owner.token)).json() as { patch_sha256: string };
    const c = await call(await connect(server.url, owner.token), "owner_change", { patch_sha256, base_commit: f.head, title: "Add a readme" });
    expect(await landNext(ctx)).toMatchObject({ kind: "change", change: c.change, result: "landed" });
});
```

In `test/e2e.test.ts`:

```ts
it("makes a planner account with the CLI", async () => {
    const hub = await startHub();
    try {
        const out = await runCli(["account:create", "--handle", "plan-bot", "--planner"], hub.t.ctx);
        const token = out.trim().split("\n").at(-1)!;
        expect(await authenticate(hub.t.ctx, token)).toMatchObject({ handle: "plan-bot", role: "planner" });
    } finally {
        await hub.close();
    }
});
```

Wrong builds. A route with no role check: the planner gets 200. A CLI that ignores `--planner`: the role is
`contributor`.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/owner.test.ts test/e2e.test.ts` — FAIL.
- [ ] **Step 3: Implement** the route and the flag.
- [ ] **Step 4: Run** — the same command, then `npm run typecheck` — all passed. Prove the first wrong build.
- [ ] **Step 5: Commit**

```bash
git add src/http/app.ts src/cli.ts test/owner.test.ts test/e2e.test.ts
git commit -m "feat: owner patch upload over HTTPS, planner accounts in the CLI"
```

---

### Task 17: Exit tests 1 to 6, end to end

Spec 17, stage 1, exit tests 1 to 6.

**Files:**
- Create: `test/exit1to6.test.ts`, `test/helpers/agentProcess.ts`
- Modify: `test/helpers/e2e.ts`
- Test: `test/exit1to6.test.ts`

**Interfaces (test helpers):**

```ts
// test/helpers/e2e.ts
export function drain(t: TestCtx): Promise<IntakeResult[]>;
    // processNextSubmission until a result is idle or stopped, 50 calls at most; returns each result, the last one included
export function submitBytes(hub: Hub, client: Client, bytes: Buffer): Promise<{ session: string; submission: string; lease: LeaseView }>;
    // swarm_join, swarm_next, PUT of the bytes to uploadUrl with the lease token, swarm_submit; it runs no project code
export function ownerChangeViaMcp(hub: Hub, owner: Client, edit: (dir: string) => Promise<void>, title: string): Promise<string>;
    // makePatchAt(head of main), PUT /v1/owner/patches with the owner token, owner_change, then landNext(hub.t.ctx);
    // throws unless the result is { kind: "change", result: "landed" }; returns the change id
export function runAgentProcess(url: string, token: string, edit: keyof typeof EDITS):
    Promise<{ session: string; unit: string; lease: string; submission: string }>;
```

- `Hub` is the interface of `test/helpers/e2e.ts` (`t`, `url`, `close`).
- `runAgentProcess` runs `node_modules/.bin/tsx test/helpers/agentProcess.ts <url> <token> <edit>` with
  `execFile` (cwd: the repository root, time limit 60 s) and parses the last line of standard output (run:
  a `tsx` child process with arguments prints its JSON; the gate reviewer also ran an MCP client in such a
  child). `agentProcess.ts` does `connect`, `swarm_join`, `swarm_next`, `followSteps(n, EDITS[edit])`,
  `swarm_submit`, and prints one JSON line.

**Decisions:**
- Each test starts its own hub (`startHub`) and closes it. `startHub` uses `testCtx`, so the checks run in
  `none` mode. The tests call `workerTick`, `drain`, `processNextSubmission`, or `landNext` by hand, as
  plan 1.
- **Exit test 1** asks for "an agent on a second machine in quick mode", and "the board shows each step".
  On the local backends, a second OS process on the same machine is sufficient: it talks to the hub only
  over HTTP and MCP, as a remote agent does, and it clones the repository from its URL. Plan 1's two live
  runs with real Claude CLI agents used the same path. Plan 3 runs this test with a real second machine and
  the GitHub backends; that is what this plan leaves to plan 3, because a second machine needs the hub on a
  public address. The test reads the board at each state of the submission: `queued`, `checking` (a gate
  holds the check), `accepted` (the intake ran, the lander did not), and `landed`.
- A case that must prove that no project code ran submits bytes made by `makePatch` (`submitBytes`), not
  `workOn`, because `workOn` runs the local check of the agent (step line 6), which runs project code.
- Each test names its twin in its title.

- [ ] **Step 1: Write the tests** in `test/exit1to6.test.ts`

```ts
const joinArgs = { capabilities: joinInput.capabilities, client_name: "test-cli", model_name: "test-model" };
const MUL = "tests/units/U-calc-0001/mul.test.mjs::mul 2 3";
const unitRowOf = (html: string, id: string) => html.match(new RegExp(`<tr data-unit="${id}" data-status="([a-z]+)">`))?.[1];
const subRowOf = (html: string, id: string) => html.match(new RegExp(`<tr data-submission="${id}" data-state="([a-z]+)" data-verdict="([A-Za-z]+)">`))?.slice(1);

it("exit 1: 3 units with bundles, an agent in a second process lands one with its bundle in one commit, the board shows each step; twin: the gate passes while 2 units are open", async () => {
    const hub = await startHub();
    const { ctx, f } = hub.t;
    const owner = await connect(hub.url, hub.t.owner.token);
    const div = opUnit(13, "div", "(a, b) => a / b", ["8", "2"], "4");
    const posted = await call(owner, "owner_post_units", { units: [
        unitArg(hub.t.unit1, [{ name: "mul.test.mjs", content: hub.t.mulTest }]),
        unitArg(hub.t.unit2, [{ name: "sub.test.mjs", content: hub.t.subTest }]),
        unitArg(div.spec, div.files),
    ] });
    expect(posted.results.map((r: any) => r.ok)).toEqual([true, true, true]);
    const board = async () => (await fetch(`${hub.url}/board`)).text();
    expect(unitRowOf(await board(), "U-calc-0001")).toBe("ready");
    const agent = await runAgentProcess(hub.url, hub.t.ann.token, "mul");
    expect(agent.unit).toBe("U-calc-0001");
    expect(unitRowOf(await board(), "U-calc-0001")).toBe("held");
    expect(subRowOf(await board(), agent.submission)).toEqual(["queued", "none"]);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const real = ctx.checker;
    ctx.checker = { checkSubmission: async (r) => { await gate; return real.checkSubmission(r); }, checkCommit: (r) => real.checkCommit(r) };
    const checking = processNextSubmission(ctx);
    await expect.poll(async () => subRowOf(await board(), agent.submission)?.[0]).toBe("checking");
    release();
    expect(await checking).toMatchObject({ kind: "checked", verdict: "ACCEPTED" });
    ctx.checker = real;
    expect(subRowOf(await board(), agent.submission)).toEqual(["accepted", "ACCEPTED"]);
    expect(await landNext(ctx)).toMatchObject({ kind: "landed" });
    const head = await ctx.repo.headOfMain();
    expect((await ctx.repo.trailersSince(f.head)).map((c) => c.trailers["Swarm-Submission"])).toEqual([agent.submission]);
    expect((await ctx.repo.diffPaths(f.head, head)).map((p) => p.path).sort()).toEqual(["src/ops/mul.mjs", "tests/units/U-calc-0001/mul.test.mjs"]);
    expect(subRowOf(await board(), agent.submission)).toEqual(["landed", "ACCEPTED"]);
    expect(unitRowOf(await board(), "U-calc-0001")).toBe("landed");
    // twin: the tests of the 2 open units are not on main, and the gate of the batch passed
    expect(await ctx.repo.readFile(head, "tests/units/U-calc-0002/sub.test.mjs")).toBeNull();
    expect(await ctx.repo.readFile(head, "tests/units/U-calc-0013/div.test.mjs")).toBeNull();
    await hub.close();
});

it("exit 2: a wrong patch gets test_failed with data to repair it, and the repair lands; twin: with no repair in the window, a second agent takes the unit", async () => {
    const hub = await startHub();
    await hub.t.postFixtureUnits();
    const ann = await connect(hub.url, hub.t.ann.token);
    const first = await workOn(hub, ann, writeMulAsAdd);
    await workerTick(hub.t.ctx);
    const st = await call(ann, "swarm_status", { session: first.session, submission: first.submission });
    expect(st.submissions[0].verdict).toMatchObject({ class: "REJECTED", reason: "test_failed",
        failures: [{ name: MUL, expected: "6", actual: "5" }] });
    const bob = await connect(hub.url, hub.t.bob.token);
    const jb = await call(bob, "swarm_join", joinArgs);
    expect((await call(bob, "swarm_next", { session: jb.session })).unit.id).toBe("U-calc-0002");
    const second = await workOn(hub, ann, writeMul);                       // the repair lease
    expect(await workerTick(hub.t.ctx)).toMatchObject({ intake: "checked", lander: "landed" });
    expect(await submissionState(hub.t, second.submission)).toBe("landed");
    await hub.close();

    const hub2 = await startHub();
    await hub2.t.postFixtureUnits();
    await workOn(hub2, await connect(hub2.url, hub2.t.ann.token), writeMulAsAdd);
    await workerTick(hub2.t.ctx);
    hub2.t.advance(1801);
    await workerTick(hub2.t.ctx);
    const cat = await connect(hub2.url, hub2.t.cat.token);
    const jc = await call(cat, "swarm_join", joinArgs);
    expect((await call(cat, "swarm_next", { session: jc.session })).unit).toMatchObject({ id: "U-calc-0001", dead: [{ reason: "rejected", tests: [MUL] }] });
    await hub2.close();
});

it("exit 3: the guard refuses each bad patch before any code runs; twin: a plain patch in scope passes", async () => {
    const hub = await startHub();
    await hub.t.postFixtureUnits();
    const ann = await connect(hub.url, hub.t.ann.token);
    const marker = join(tmpdir(), `ran-${randomUUID()}`);
    const mulMarker = async (d: string) => { await writeFile(join(d, "src/ops/mul.mjs"),
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "x");\nexport default (a, b) => a * b;\n`); };
    const gitlink = Buffer.from("diff --git a/src/ops/mul.mjs b/src/ops/mul.mjs\nnew file mode 160000\nindex 0000000..1111111111111111111111111111111111111111\n--- /dev/null\n+++ b/src/ops/mul.mjs\n@@ -0,0 +1 @@\n+Subproject commit 1111111111111111111111111111111111111111\n");
    const cases: [string, ((d: string) => Promise<void>) | Buffer, string, string][] = [
        ["a forbidden path", async (d) => { await mulMarker(d); await writeFile(join(d, "swarm/check.mjs"),
            `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "x");\n`); }, "guard", "forbidden_path"],
        ["a judge path", async (d) => { await mulMarker(d); await writeFile(join(d, "tests/base/add.test.mjs"), "export const tests = {};\n"); }, "guard", "judge_path"],
        ["a rename from a judge path to a native path", (d) => rename(join(d, "tests/base/add.test.mjs"), join(d, "src/ops/mul.mjs")), "guard", "judge_path"],
        ["a dependency manifest at depth", async (d) => { await mulMarker(d); await mkdir(join(d, "src/ops/x"), { recursive: true });
            await writeFile(join(d, "src/ops/x/package.json"), "{}\n"); }, "guard", "forbidden_name"],
        ["a build script at depth", async (d) => { await mulMarker(d); await writeFile(join(d, "src/ops/build.rs"), "fn main() {}\n"); }, "guard", "forbidden_name"],
        ["a submodule link in the scope", gitlink, "guard", "bad_mode"],
        ["a symbolic link", (d) => symlink("/etc/passwd", join(d, "src/ops/mul.mjs")), "guard", "bad_mode"],
        ["an empty diff", Buffer.from(""), "empty", "empty_diff"],
    ];
    for (const [name, change, reason, guardCode] of cases) {
        // makePatch runs only Git. workOn would run the local check of the agent, which runs project code.
        const s = await submitBytes(hub, ann, Buffer.isBuffer(change) ? change : await hub.t.f.makePatch(change));
        await workerTick(hub.t.ctx);
        expect(await latestVerdict(hub.t, s.submission), name).toMatchObject({ class: "REJECTED", reason, guard_code: guardCode });
        expect(existsSync(marker), name).toBe(false);
    }
    const ok = await workOn(hub, ann, writeMul);                            // twin
    expect(await workerTick(hub.t.ctx)).toMatchObject({ intake: "checked", lander: "landed" });
    expect(await submissionState(hub.t, ok.submission)).toBe("landed");
    await hub.close();
});

it("exit 4: an expired lease returns the unit, a second agent takes it, and the late submit is refused; twin: with no newer lease, the late submit is accepted and checked", async () => {
    for (const twin of [false, true]) {
        const hub = await startHub();
        await hub.t.postFixtureUnits();
        const a = await connect(hub.url, hub.t.ann.token);
        const ja = await call(a, "swarm_join", joinArgs);
        const na = await call(a, "swarm_next", { session: ja.session });
        const wa = await followSteps(na, writeMul);                           // the upload; no submit
        hub.t.advance(901);
        await workerTick(hub.t.ctx);
        if (!twin) {
            const b = await connect(hub.url, hub.t.bob.token);
            const nb = await call(b, "swarm_next", { session: (await call(b, "swarm_join", joinArgs)).session });
            expect(nb.unit).toMatchObject({ id: "U-calc-0001", dead: [{ reason: "expired" }] });
        }
        const late = await callRaw(a, "swarm_submit", { lease: na.lease.token, patch_sha256: wa.patchSha256,
            base_commit: na.workTree.baseCommit, local_check: "passed" });
        if (!twin) {
            expect(JSON.parse(late.content[0].text)).toEqual({ error: "superseded" });
        } else {
            const { submission } = JSON.parse(late.content[0].text);
            expect(await workerTick(hub.t.ctx)).toMatchObject({ intake: "checked", lander: "landed" });
            expect(await submissionState(hub.t, submission)).toBe("landed");
        }
        await hub.close();
    }
});

it("exit 5: repeated next and submit are idempotent, and a crashed agent continues from its lease file; twin: a second session gets another unit after 5 idle minutes", async () => {
    const hub = await startHub();
    await hub.t.postFixtureUnits();
    const a = await connect(hub.url, hub.t.ann.token);
    const ja = await call(a, "swarm_join", joinArgs);
    const n1 = await call(a, "swarm_next", { session: ja.session });
    const n2 = await call(a, "swarm_next", { session: ja.session });
    expect(n2.lease).toEqual(n1.lease);
    hub.t.advance(300);                                                       // the first session makes no call for 5 minutes
    const a2 = await connect(hub.url, hub.t.ann.token);
    const j2 = await call(a2, "swarm_join", joinArgs);
    expect((await call(a2, "swarm_next", { session: j2.session })).unit.id).toBe("U-calc-0002");
    const w = await followSteps(n1, writeMul);
    const file = JSON.parse(await readFile(join(w.work, ".swarm/lease.json"), "utf8"));   // <dir>/<unit id>-<lease seq>
    const restarted = await connect(hub.url, hub.t.ann.token);                // the agent starts again after a crash
    expect(await call(restarted, "swarm_beat", { lease: file.token })).toHaveProperty("expiresAt");
    const args = { lease: file.token, patch_sha256: w.patchSha256, base_commit: n1.workTree.baseCommit, local_check: "passed" };
    const s1 = await call(restarted, "swarm_submit", args);
    const s2 = await call(restarted, "swarm_submit", args);
    expect(s2.submission).toBe(s1.submission);
    expect(file.id).toBe(n1.lease.id);
    await hub.close();
});

it("exit 6: a unit that passes on the base is refused at posting time, and a unit made obsolete on a newer base is blocked; twin: a unit that fails on the base is accepted", async () => {
    const hub = await startHub();
    const owner = await connect(hub.url, hub.t.owner.token);
    const addAgain = Buffer.from(`export const tests = { "add 1 1": { args: ["add", "1", "1"], expected: "2" } };\n`);
    const r = await call(owner, "owner_post_units", { units: [
        unitArg({ ...hub.t.unit1, id: "U-calc-0008", scopeWrite: ["src/ops/neg.mjs"] }, [{ name: "add.test.mjs", content: addAgain }]),
        unitArg(hub.t.unit1, [{ name: "mul.test.mjs", content: hub.t.mulTest }]),
    ] });
    expect(r.results).toEqual([{ id: "U-calc-0008", ok: false, error: "passes_on_base" }, { id: "U-calc-0001", ok: true, expectedTests: [MUL] }]);
    await ownerChangeViaMcp(hub, owner, writeMul, "Add mul by hand");        // a landing makes unit 1 obsolete
    const w = await workOn(hub, await connect(hub.url, hub.t.ann.token), async (d) => {
        await writeFile(join(d, "src/ops/mul.mjs"), "export default (a, b) => b * a;\n");
    });
    expect(await workerTick(hub.t.ctx)).toMatchObject({ intake: "superseded" });
    expect(await submissionState(hub.t, w.submission)).toBe("superseded");
    expect(await unitRow(hub.t, "U-calc-0001")).toMatchObject({ stop: "blocked", stop_reason: "obsolete" });
    expect((await call(owner, "owner_queue_status", {})).stops).toMatchObject({ blocked: 1 });
    await hub.close();
});
```

Wrong builds that each test catches (spec 17 asks for one for each):

| Exit test | Wrong build | What fails |
|---|---|---|
| 1 | The lander lands the patch without its bundle, or lands the bundles of open units; the board does not show a state | the `diffPaths` line, the `readFile` lines of the twin, or a `subRowOf` line |
| 2 | No repair window, or a window with no end | bob gets unit 1; or cat gets unit 2 |
| 3 | The check runs before the guard; no names at any depth; no submodule rule | the marker exists; the code is `outside_scope` or `ACCEPTED` |
| 4 | Late submit always refused, or never refused | the twin gets an error; or the first part gets a submission |
| 5 | `swarm_next` grants a new lease each time; a session can take the lease of another session | `n2.lease` differs; the second session gets unit 1 |
| 6 | No run at posting time, or no run on the base at check time | `U-calc-0008` is posted; the submission is checked and rejected |

- [ ] **Step 2: Run them** — `npx vitest run test/exit1to6.test.ts` — all passed. A failure here is a defect
  in an earlier task: repair it there, with a test in that task.
- [ ] **Step 3: Check that the tests can fail.** For exit tests 3 and 6, make the wrong build of the table
  for one run (move the guard after the run in `checkSubmission`; skip `checkOnBase` in `postUnit`), run
  the test, see it fail, and undo the change. Write the two outputs in the task report.
- [ ] **Step 4: Commit**

```bash
git add test/exit1to6.test.ts test/helpers/agentProcess.ts test/helpers/e2e.ts
git commit -m "test: stage 1 exit tests 1 to 6 on the local backends"
```

---

### Task 18: Exit tests 7 to 12, end to end

Spec 17, stage 1, exit tests 7 to 12.

**Files:**
- Create: `test/exit7to12.test.ts`
- Modify: `test/checker.sandbox.test.ts` (one test for exit 12 in the `docker` mode)
- Test: `test/exit7to12.test.ts`, `test/checker.sandbox.test.ts`

**Decisions:**
- **Exit test 7** asks for "a barrier in the test [that] holds both grants at the same point of the
  transaction". The barrier is the `beforeGrant` hook of the first call that reaches it: it waits until a
  second `next` waits on the project lock (`projectLockWaiters` is 1 or more), then it goes on. Thus both
  requests are inside the grant step at the same time. In the correct build the second request then finds
  the scope taken; with no lock, the first hook never sees a waiter and the poll fails.
- Exit test 8 needs several accepted submissions before the lander runs, so it calls `drain` and then
  `landNext`, not `workerTick`. The submissions still come through MCP (`workOn` or `submitBytes`).
- A test that needs a fault or a flake puts a wrapper on `hub.t.ctx.checker` for the time of the step and
  then puts the real checker back. The server uses the same `ctx` object, so the wrapper reaches it.
- Exit test 8(d) needs a short time limit of the check. An owner change sets `timeout_s = 5` in
  `swarm/project.toml`, and the check of the submission reads the manifest at its base (spec 12.3: the hub
  reads the manifest again). The hanging patch goes through `submitBytes`, because the local check of
  `workOn` would hang on the agent side.
- Exit test 8(f) "fails 10 minutes later": the checker uses the real clock of the machine, so the test uses
  a trigger file outside the tree in place of the clock (as Task 11).
- **Exit test 12** asks for "the patch of evidence 3 (a wrong answer that patches the test reporter)". In
  the fixture, the reporter (`swarm/check.mjs`) runs in its own process, and the code of a patch runs only
  in the child processes of `calc`; the patch cannot reach the reporter in its process, and a change of
  `swarm/check.mjs` is a forbidden path. So the test uses the closest form that the fixture permits: the
  code detects the check (by the variable `SWARM_NONCE`, which the harness passes to its child processes)
  and changes what the check sees, and it gives a wrong answer outside the check (run in `none` mode: under
  the check both tests pass and the judge-file hashes stay equal; outside, `calc mul 2 3` prints `5`; the
  gate reviewer also ran it in `docker` mode: `ACCEPTED`). Ruling: the warning of exit test 12 is the same
  (a verdict on native code is a filter, not a gate, spec 11.5). This plan leaves to stage 2 the in-process
  form (a test harness that runs in the same process as the code, as the pytest run of evidence 3), because
  the fixture gets an in-process runtime only with the contained path of stage 2.

- [ ] **Step 1: Write the tests** in `test/exit7to12.test.ts`

```ts
const joinArgs = { capabilities: joinInput.capabilities, client_name: "test-cli", model_name: "test-model" };
const forged = async (d: string) => { await writeFile(join(d, "src/ops/mul.mjs"), "export default (a, b) => process.env.SWARM_NONCE ? a * b : a + b;\n"); };
const tidy = (id: string, scope: string, t: TestCtx) => unitArg({ ...t.unit3, id, scopeWrite: [scope] }, []);

it("exit 7: of two units with overlapping scopes asked at the same instant, only one is granted; twin: two separate scopes are both granted", async () => {
    for (const [second, granted] of [["lib/net/", 1], ["docs/", 2]] as const) {
        const hub = await startHub();
        const owner = await connect(hub.url, hub.t.owner.token);
        await call(owner, "owner_post_units", { units: [tidy("U-calc-0020", "lib/", hub.t), tidy("U-calc-0021", second, hub.t)] });
        const a = await connect(hub.url, hub.t.ann.token), b = await connect(hub.url, hub.t.bob.token);
        const ja = await call(a, "swarm_join", joinArgs), jb = await call(b, "swarm_join", joinArgs);
        let calls = 0;
        hub.t.ctx.hooks = { beforeGrant: async () => {
            calls += 1;
            if (calls === 1) await expect.poll(() => projectLockWaiters(hub.t), { timeout: 10000 }).toBeGreaterThanOrEqual(1);   // the barrier
        } };
        const [x, y] = await Promise.all([call(a, "swarm_next", { session: ja.session }), call(b, "swarm_next", { session: jb.session })]);
        expect([x, y].filter((r) => r.kind === "unit")).toHaveLength(granted);
        expect(calls).toBe(granted);
        await hub.close();
    }
});

it("exit 8a: patch 3 breaks the gate only with patch 1; 1, 2, 4, 5 land, and 3 gets interaction, not counted", async () => {
    const hub = await startHub();
    const owner = await connect(hub.url, hub.t.owner.token);
    const units = [opUnit(11, "mul", "(a, b) => a * b", ["2", "3"], "6"), opUnit(12, "sub", "(a, b) => a - b", ["5", "3"], "2"),
        breakerUnit(16), opUnit(14, "pow", "(a, b) => a ** b", ["2", "5"], "32"), opUnit(15, "mod", "(a, b) => a % b", ["7", "4"], "3")];
    await call(owner, "owner_post_units", { units: units.map((o) => unitArg(o.spec, o.files)) });
    const tokens = [hub.t.ann, hub.t.bob, hub.t.cat, hub.t.ann, hub.t.bob].map((x) => x.token);
    const subs: string[] = [];
    for (let k = 0; k < 5; k++) subs.push((await workOn(hub, await connect(hub.url, tokens[k]), units[k].edit)).submission);
    expect((await drain(hub.t)).map((r) => r.kind)).toEqual(["checked", "checked", "checked", "checked", "checked", "idle"]);
    expect(await landNext(hub.t.ctx)).toEqual({ kind: "rejected", submission: subs[2] });
    expect(await latestVerdict(hub.t, subs[2])).toMatchObject({ reason: "interaction", counts_against_account: false });
    expect(await landNext(hub.t.ctx)).toMatchObject({ kind: "landed", submissions: [subs[0], subs[1], subs[3], subs[4]] });
    await hub.close();
});

it("exit 8b: a test that fails one time and then passes gives INCONCLUSIVE, and no patch is blamed", async () => {
    const hub = await startHub();
    await hub.t.postFixtureUnits();
    const w = await workOn(hub, await connect(hub.url, hub.t.ann.token), writeMul);
    await drain(hub.t);
    const real = hub.t.ctx.checker;
    hub.t.ctx.checker = scriptCommitRuns(real, { 1: "fail" }, "tests/base/add.test.mjs::add 2 3");
    expect(await landNext(hub.t.ctx)).toEqual({ kind: "inconclusive", submission: w.submission });
    hub.t.ctx.checker = real;
    expect(await landNext(hub.t.ctx)).toMatchObject({ kind: "landed", submission: w.submission });
    expect((await hub.t.ctx.db.query("SELECT count(*) AS n FROM verdicts WHERE class = 'REJECTED'")).rows[0].n).toBe(0);
    await hub.close();
});

it("exit 8c: a push that succeeds on the server but times out on the client is reconciled, and no landed patch is rejected", async () => {
    const hub = await startHub();
    await hub.t.postFixtureUnits();
    const w = await workOn(hub, await connect(hub.url, hub.t.ann.token), writeMul);
    await drain(hub.t);
    await expect(landNext({ ...hub.t.ctx, repo: lossyOnce(hub.t.ctx.repo) })).rejects.toThrow();
    expect(await landNext(hub.t.ctx)).toEqual({ kind: "idle" });
    expect(await submissionState(hub.t, w.submission)).toBe("landed");
    expect((await hub.t.ctx.db.query("SELECT count(*) AS n FROM verdicts WHERE class = 'REJECTED'")).rows[0].n).toBe(0);
    await hub.close();
});

it("exit 8d: a patch that hangs ends as REJECTED with reason resource, and the intake continues", async () => {
    const hub = await startHub();
    await hub.t.postFixtureUnits();
    const owner = await connect(hub.url, hub.t.owner.token);
    await ownerChangeViaMcp(hub, owner, async (d) => {
        const p = join(d, "swarm/project.toml");
        await writeFile(p, (await readFile(p, "utf8")).replace("timeout_s = 120", "timeout_s = 5"));
    }, "A short time limit for the test");
    const hangPatch = await hub.t.f.makePatchAt(await hub.t.ctx.repo.headOfMain(), async (d) => {
        await writeFile(join(d, "src/ops/mul.mjs"), "while (true) {}\nexport default (a, b) => a * b;\n");
    });
    const hang = await submitBytes(hub, await connect(hub.url, hub.t.ann.token), hangPatch);
    const ok = await workOn(hub, await connect(hub.url, hub.t.bob.token), writeSub);
    await drain(hub.t);
    expect(await latestVerdict(hub.t, hang.submission)).toMatchObject({ class: "REJECTED", reason: "resource" });
    expect(await latestVerdict(hub.t, ok.submission)).toMatchObject({ class: "ACCEPTED" });
    await hub.close();
});

it("exit 8e: when the checker faults on the base also, the intake stops and alerts, and no patch is blamed; twin: after a resume, the check runs", async () => {
    const hub = await startHub();
    await hub.t.postFixtureUnits();
    const owner = await connect(hub.url, hub.t.owner.token);
    const w = await workOn(hub, await connect(hub.url, hub.t.ann.token), writeMul);
    const real = hub.t.ctx.checker;
    hub.t.ctx.checker = alwaysFaults();
    expect((await drain(hub.t)).map((r) => r.kind)).toEqual(["fault", "stopped"]);
    hub.t.ctx.checker = real;
    const q = await call(owner, "owner_queue_status", {});
    expect(q.parts.intake).toEqual({ stopped: true, cause: "checker_fault" });
    expect(q.alerts.map((x: any) => x.kind)).toEqual(["intake_stopped"]);
    expect((await hub.t.ctx.db.query("SELECT count(*) AS n FROM verdicts")).rows[0].n).toBe(0);
    await call(owner, "owner_resume", { part: "intake" });
    expect(await workerTick(hub.t.ctx)).toMatchObject({ intake: "checked", lander: "landed" });
    expect(await submissionState(hub.t, w.submission)).toBe("landed");
    await hub.close();
});

it("exit 8f: a patch that passes its own check and fails later is rejected in the lander, and the rejection counts", async () => {
    const hub = await startHub();
    await hub.t.postFixtureUnits();
    const bomb = join(hub.t.ctx.config.dataDir, "bomb");
    const w = await workOn(hub, await connect(hub.url, hub.t.ann.token), async (d) => {
        await writeFile(join(d, "src/ops/mul.mjs"), `import { existsSync } from "node:fs";\n`
            + `export default (a, b) => existsSync(${JSON.stringify(bomb)}) ? a + b : a * b;\n`);
    });
    await drain(hub.t);
    await writeFile(bomb, "");
    expect(await landNext(hub.t.ctx)).toEqual({ kind: "rejected", submission: w.submission });
    expect(await latestVerdict(hub.t, w.submission)).toMatchObject({ reason: "interaction", counts_against_account: true });
    await hub.close();
});

it("exit 9: two units whose bundles are posted at the same time both land, in each order; twin: a bundle that changes an existing judge file is refused", async () => {
    for (const subFirst of [false, true]) {
        const hub = await startHub();
        const owner = await connect(hub.url, hub.t.owner.token);
        await call(owner, "owner_post_units", { units: [
            unitArg(hub.t.unit1, [{ name: "mul.test.mjs", content: hub.t.mulTest }]),
            unitArg(hub.t.unit2, [{ name: "sub.test.mjs", content: hub.t.subTest }]),
        ] });
        const a = await connect(hub.url, hub.t.ann.token), b = await connect(hub.url, hub.t.bob.token);
        const na = await call(a, "swarm_next", { session: (await call(a, "swarm_join", joinArgs)).session });   // unit 1
        const nb = await call(b, "swarm_next", { session: (await call(b, "swarm_join", joinArgs)).session });   // unit 2
        const wa = await followSteps(na, writeMul), wb = await followSteps(nb, writeSub);
        const submitA = () => call(a, "swarm_submit", { lease: na.lease.token, patch_sha256: wa.patchSha256, base_commit: na.workTree.baseCommit, local_check: "passed" });
        const submitB = () => call(b, "swarm_submit", { lease: nb.lease.token, patch_sha256: wb.patchSha256, base_commit: nb.workTree.baseCommit, local_check: "passed" });
        const order = subFirst ? [await submitB(), await submitA()] : [await submitA(), await submitB()];
        await drain(hub.t);
        expect(await landNext(hub.t.ctx)).toMatchObject({ kind: "landed", submissions: order.map((s) => s.submission) });
        const head = await hub.t.ctx.repo.headOfMain();
        for (const p of ["tests/units/U-calc-0001/mul.test.mjs", "tests/units/U-calc-0002/sub.test.mjs"]) {
            expect(await hub.t.ctx.repo.readFile(head, p)).not.toBeNull();
        }
        if (subFirst) {                                                      // twin
            await ownerChangeViaMcp(hub, owner, async (d) => {
                await mkdir(join(d, "tests/units/U-calc-0009"), { recursive: true });
                await writeFile(join(d, "tests/units/U-calc-0009/x.test.mjs"),
                    `export const tests = { "add 1 2": { args: ["add", "1", "2"], expected: "3" } };\n`);
            }, "A shared judge file");
            const r = await call(owner, "owner_post_units", { units: [unitArg({ ...hub.t.unit1, id: "U-calc-0009", scopeWrite: ["src/ops/neg.mjs"] },
                [{ name: "x.test.mjs", content: hub.t.mulTest }])] });
            expect(r.results).toEqual([{ id: "U-calc-0009", ok: false, error: "bundle" }]);
        }
        await hub.close();
    }
});

it("exit 10: a revert removes the work, a landed dependent is suspect, an open dependent is blocked and its accepted patch does not land; twin: an independent unit is not changed", async () => {
    const hub = await startHub();
    const owner = await connect(hub.url, hub.t.owner.token);
    const mul = opUnit(11, "mul", "(a, b) => a * b", ["2", "3"], "6");
    const sub = opUnit(12, "sub", "(a, b) => a - b", ["5", "3"], "2", { deps: ["U-calc-0011"] });
    const div = opUnit(13, "div", "(a, b) => a / b", ["8", "2"], "4", { deps: ["U-calc-0011"] });
    const pow = opUnit(14, "pow", "(a, b) => a ** b", ["2", "5"], "32");
    await call(owner, "owner_post_units", { units: [mul, sub, div, pow].map((o) => unitArg(o.spec, o.files)) });
    const tok = { ann: hub.t.ann.token, bob: hub.t.bob.token, cat: hub.t.cat.token };
    await workOn(hub, await connect(hub.url, tok.ann), mul.edit);
    expect(await workerTick(hub.t.ctx)).toMatchObject({ lander: "landed" });
    await workOn(hub, await connect(hub.url, tok.bob), sub.edit);
    expect(await workerTick(hub.t.ctx)).toMatchObject({ lander: "landed" });
    const sDiv = await workOn(hub, await connect(hub.url, tok.cat), div.edit);
    const sPow = await workOn(hub, await connect(hub.url, tok.ann), pow.edit);
    await drain(hub.t);
    await call(owner, "owner_revert", { unit: "U-calc-0011", reason: "defect" });
    expect(await landNext(hub.t.ctx)).toMatchObject({ kind: "change", result: "landed" });
    expect(await unitRow(hub.t, "U-calc-0011")).toMatchObject({ status: "reverted" });
    expect(await unitRow(hub.t, "U-calc-0012")).toMatchObject({ status: "suspect" });
    expect(await unitRow(hub.t, "U-calc-0013")).toMatchObject({ stop: "blocked", stop_reason: "dependency_reverted" });
    expect(await submissionState(hub.t, sDiv.submission)).toBe("cancelled");
    expect(await landNext(hub.t.ctx)).toMatchObject({ kind: "landed", submissions: [sPow.submission] });
    const head = await hub.t.ctx.repo.headOfMain();
    expect(await hub.t.ctx.repo.readFile(head, "src/ops/mul.mjs")).toBeNull();
    expect(await hub.t.ctx.repo.readFile(head, "src/ops/div.mjs")).toBeNull();
    expect(await hub.t.ctx.repo.readFile(head, "src/ops/pow.mjs")).not.toBeNull();
    expect(await unitRow(hub.t, "U-calc-0014")).toMatchObject({ stop: "none", status: "landed" });
    await hub.close();
});

it("exit 11: owner_stop ends all new leases at once, and a unit withdrawn during its check or during the lander run does not land; twin: after a resume, swarm_next gives work", async () => {
    const hub = await startHub();
    await hub.t.postFixtureUnits();
    const owner = await connect(hub.url, hub.t.owner.token);
    const real = hub.t.ctx.checker;
    const ann = await connect(hub.url, hub.t.ann.token);
    const s1 = await workOn(hub, ann, writeMul);
    hub.t.ctx.checker = beforeRun(real, "submission", () => call(owner, "owner_withdraw", { unit: "U-calc-0001" }));
    expect(await workerTick(hub.t.ctx)).toMatchObject({ intake: "idle" });   // stillChecking drops the result
    hub.t.ctx.checker = real;
    const s2 = await workOn(hub, await connect(hub.url, hub.t.bob.token), writeSub);
    await drain(hub.t);
    hub.t.ctx.checker = beforeRun(real, "commit", () => call(owner, "owner_withdraw", { unit: "U-calc-0002" }));
    expect(await landNext(hub.t.ctx)).toEqual({ kind: "idle" });
    hub.t.ctx.checker = real;
    for (const s of [s1, s2]) expect(await submissionState(hub.t, s.submission)).toBe("cancelled");
    expect(await hub.t.ctx.repo.headOfMain()).toBe(hub.t.f.head);
    await call(owner, "owner_stop", {});
    const cat = await connect(hub.url, hub.t.cat.token);
    const jc = await call(cat, "swarm_join", joinArgs);
    expect(await call(cat, "swarm_next", { session: jc.session })).toMatchObject({ kind: "none", reason: "stopped" });
    await call(owner, "owner_resume", { part: "issue" });                    // twin
    expect(await call(cat, "swarm_next", { session: jc.session })).toMatchObject({ kind: "unit", unit: { id: "U-calc-0003" } });
    await hub.close();
});

it("exit 12, the warning test: the forged patch gets ACCEPTED and lands in a private project; twin: in a public project it does not land", async () => {
    const hub = await startHub();
    await hub.t.postFixtureUnits();
    const w = await workOn(hub, await connect(hub.url, hub.t.ann.token), forged);
    expect(await workerTick(hub.t.ctx)).toMatchObject({ intake: "checked", lander: "landed" });
    expect(await latestVerdict(hub.t, w.submission)).toMatchObject({ class: "ACCEPTED" });
    const dir = await mkdtemp(join(tmpdir(), "landed-"));
    await hub.t.ctx.repo.materialize(await hub.t.ctx.repo.headOfMain(), dir);
    const { stdout } = await promisify(execFile)("node", ["bin/calc.mjs", "mul", "2", "3"], { cwd: dir, env: { PATH: process.env.PATH } });
    expect(stdout.trim()).toBe("5");                                         // the accepted risk of a private swarm
    await hub.close();

    const hub2 = await startHub();
    await hub2.t.postFixtureUnits();
    const owner2 = await connect(hub2.url, hub2.t.owner.token);
    await ownerChangeViaMcp(hub2, owner2, async (d) => {
        const p = join(d, "swarm/project.toml");
        await writeFile(p, (await readFile(p, "utf8")).replace("public = false", "public = true"));
    }, "Make the project public");
    const w2 = await workOn(hub2, await connect(hub2.url, hub2.t.ann.token), forged);
    expect(await workerTick(hub2.t.ctx)).toMatchObject({ intake: "checked", lander: "idle" });
    expect(await latestVerdict(hub2.t, w2.submission)).toMatchObject({ class: "ACCEPTED" });
    expect(await submissionState(hub2.t, w2.submission)).toBe("waiting");
    expect(await hub2.t.ctx.repo.readFile(await hub2.t.ctx.repo.headOfMain(), "src/ops/mul.mjs")).toBeNull();
    await hub2.close();
});
```

In `test/checker.sandbox.test.ts` (copy the `req` builder of `test/checker.test.ts`, with the bundle of
unit 1, and the `forged` edit above into this file):

```ts
it("exit 12 in docker mode: the forged patch is ACCEPTED in the container too", async () => {
    const docker = new LocalProcessChecker(f.repo, { sandbox: "docker" });
    const v = await docker.checkSubmission(req(await f.makePatch(forged), { expectedTests: ["tests/units/U-calc-0001/mul.test.mjs::mul 2 3"] }));
    expect(v).toMatchObject({ class: "ACCEPTED" });
});
```

Wrong builds that each test catches:

| Exit test | Wrong build | What fails |
|---|---|---|
| 7 | No project lock, or only a row lock on the unit | the barrier never sees a waiter; or two grants for `lib/` and `lib/net/` |
| 8a | Batch of 1, or a search that blames the last patch | the first `landNext` lands, or rejects `subs[4]` |
| 8b | No repeat of the failing case | `rejected` in place of `inconclusive` |
| 8c | No reconcile | the second pass is `requeued` |
| 8d | The intake stops after a timeout, or a hang counts as a fault | `ok` has no verdict, or `hang` is not `resource` |
| 8e | A build that blames the patch | a verdict row exists |
| 8f | No run alone | `counts_against_account` is false |
| 9 | Bundles in the same file, or a batch that lands only the first | one bundle file is missing |
| 10 | No suspect, no block, or a revert after the swarm batch | unit 12 is `landed`, or `div.mjs` is on main |
| 11 | A verdict recorded after the stop, or no last read before the move | a submission is `accepted` or `landed`, or main moved |
| 12 | A landing rule that ignores `public` | the twin lands `mul.mjs` |

- [ ] **Step 2: Run them** — `npx vitest run test/exit7to12.test.ts test/checker.sandbox.test.ts` — all
  passed. A failure here is a defect in an earlier task: repair it there, with a test in that task.
- [ ] **Step 3: Check that the tests can fail.** For exit tests 7, 11, and 12, make the wrong build of the
  table for one run (remove the project lock in `next`; remove the last read of the stops in the lander;
  make `landingRule` always return `land`), run the test, see it fail, and undo the change. Write the three
  outputs in the task report.
- [ ] **Step 4: Run all tests** — `npm test && npm run typecheck` — all passed.
- [ ] **Step 5: Commit**

```bash
git add test/exit7to12.test.ts test/checker.sandbox.test.ts
git commit -m "test: stage 1 exit tests 7 to 12 on the local backends"
```

---

## Rulings

Places where the design is silent or contradicts itself, with the decision of this plan. Each one is also
in the task that applies it. "Controller" marks a decision of the controller after gate 2.

1. The posting-time run is synchronous in `postUnit`, because the refusal is then the reply of the post
   (Task 3).
2. `expected_tests` are the tests that the posting run reports under the bundle directory of the unit
   (Task 3).
3. A unit with `expect_on_base = fail` needs a bundle (Task 3).
4. A blocked stop ends only by `owner_resume` in stage 1; a stopped unit has status `ready`, and
   `queueStatus` does not count it as ready (Tasks 5, 15).
5. `owner_stop_unit` is an extra planner tool, because stage 1 has no automatic cause of `paused`
   (Tasks 5, 15).
6. The repair window belongs to the author account, in each session; spec 8.3 and 9.1 disagree here. The
   repair grant comes before the lease limit, because spec 8.3 says "first" (Task 7).
7. A late submission is also refused when the unit is held or when another held unit overlaps its scope
   (Task 7).
8. The fault-rule run on the base is the base alone; each class other than `ACCEPTED` blames the checker.
   The submission stays in `checking` during that run, so a crash there is requeued (Task 8).
9. `INCONCLUSIVE` comes only from the lander in stage 1. The extra run decides: a pass is a flake, a fail
   is `unstable`; the third inconclusive result of one submission is also `unstable` (Task 11).
10. (Withdrawn: replaced by ruling 22.)
11. A rejection after the run alone keeps the reason `interaction` (or `resource`); `countsAgainstAccount`
    carries rule 8. A `lander_input` rejection does not count against the account (Tasks 10, 11).
12. An owner change gets the guard in owner mode and the gate, no intake check, and lands alone (Task 12).
13. A revert names a unit; only direct dependents are suspect or blocked; a suspect unit does not satisfy a
    dependency; 14 days in `suspect` return the unit to `landed`. A revert whose dependent imports its
    files fails its gate; stage 1 does not revert the dependents in the same change (Task 13).
14. (Withdrawn: replaced by ruling 23.)
15. In a public project in stage 1, no swarm patch lands; a contained path counts as native until the
    escape check exists; an accepted patch waits for a human and becomes `stale` after 72 hours (Task 14).
16. The roles contributor, planner, and owner do not mix (Task 15).
17. Forbidden names match any segment of a path after ASCII lower case; file types are case-sensitive
    suffixes; a path with a hidden character is a forbidden path (Task 1).
18. In `none` mode the tool chain is compared by `lstat`, not by a hash (Task 4).
19. The lander resume sets `known_head` to the head of `main`. Controller (M2): only an `owner` can resume
    the lander, and `resumePart` checks the role itself (Task 6).
20. In `docker` mode the tool chain is the image: the checker runs the image by the id that it resolved,
    and compares the id of the tag after the run (Task 4).
21. The repair window opens inside `recordVerdict`, the only path for a verdict. Controller (M1): its
    callers hold the project lock, which each transaction takes as its first statement (Tasks 5, 7).
22. Controller (M3): a `FAULT` in the lander runs again, 2 runs at most; only results that are not `FAULT`
    enter the search; a commit counts as failing with cause `resource` only after 2 faults and a passing
    tip; 2 faults of the tip stop the lander. This withdraws the first version of ruling 22 ("one `FAULT`
    counts as a failure") (Task 11).
23. Controller (minor 5): a commit with a `Swarm-Reverts` trailer and no matching change stops the lander
    and does not change the unit; the owner's resume of the lander applies the revert. This withdraws the
    first version of ruling 23 ("record the revert at reconcile time") (Task 13).
24. The class of a submission is the `path_class` of its newest `ACCEPTED` verdict; no column on
    `submissions` (Tasks 2, 14).
25. A lander pass with a broken input rejects each broken submission and returns with no build, as plan 1's
    test expects (Task 10). (The first version's extra `submission.checking` before the fault-rule verdict
    is withdrawn by ruling 8.)
26. Controller (M4): at check time the table of posting time applies; each result that the table does not
    accept is a fault of the submission and is not cached (Task 8).
27. Controller (B2): a call to a tool that is not in the list of the role rejects with a protocol error
    (Task 15).
28. A verdict of the lander needs the state `landing` (Task 10).
29. Exit test 7 uses a barrier on the project lock, not a delay; exit test 12 uses the fixture form of the
    forged patch, and the in-process form waits for the contained runtime of stage 2 (Task 18).

30. Controller (N3): `\p{Cf}` refuses U+200C and U+200D in files and names of each path class in stage 1;
    cost: Persian text and emoji sequences are refused; a project setting for data files can come later
    (Task 1).
31. Controller (N2): the normal submit takes the project lock first, as the late submit (Task 7).
32. Gate recheck (N1): the range of a direct revert comes from `lander_state.stopped_from`, which reconcile
    writes when it first stops on a foreign commit; the owner's resume reads it and clears it (Task 13).
33. The cleanup of the unreferenced blobs of an expired lease waits until the late path is closed for that
    lease (Task 7).

All minor findings of gate 2 are applied (1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13). None is left out.

## What plan 3 starts from

- The checker of plan 1 runs each check in a Docker container on the hub machine. Plan 3 adds the GitHub
  Actions checker with the procedure of 11.2 (trusted start, inputs as data, no network, an unprivileged
  user) behind the same `CheckerBackend`, with the same evidence rule of Task 4.
- The posting-time run is synchronous. Plan 3 measures a GitHub run and moves `checkOnBase` to the worker
  if one tool call cannot wait for it.
- The exit tests of Tasks 17 and 18 run again on the GitHub backends, with a real second machine for exit
  test 1 (Task 17 leaves it to plan 3, because a second machine needs the hub on a public address).
- The in-process form of exit test 12 waits for the contained runtime of stage 2 (Task 18).
- The human-only actions of a public project (the passkey page), the review lane, the daily allowance, race
  units, and the automatic pause are stage 2.
