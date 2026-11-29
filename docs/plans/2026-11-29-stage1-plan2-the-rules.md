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

**Base:** this revision is written against the code of plan 1 at commit `90dad10` of the branch
`plan1-walking-skeleton` (after the merge `17ee2d2` of the two review repairs). The author read `src/`,
the migrations 001 to 008, the test helpers, and the reports of Tasks 7 to 13, the two reviews, and the two
repairs. Names, signatures, tables, and events in this plan are those of that code.

**Runs for this plan:** the author ran the technical claims marked "(run)" in a scratch directory on
2026-11-29: the TOML form of the manifest, the strict UTF-8 decode and the refused characters, the Git
commands of a chain and of a revert patch (also with `--end-of-options`), the forged patch and the
judge-file writer against the fixture check, the ctime rule of the tool chain, the image id of a Docker
image (a run by id, a re-tag that changes the id, an offline `docker build` of a second image), the SQL of
the base-check cache and of the stop, the ordered search, and a `tsx` child process. Claims marked **NOT
TRACED** depend on code that is not in the tree yet, or on a run that nobody made.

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
  the launcher. The revert of Task 10 does not remove points, because points do not exist yet.

## What plan 2 starts from

Plan 1 ends with a list of simplifications. The reviews of plan 1 already removed some of them.

| Plan 1 simplification | Status now | Task |
|---|---|---|
| A rejection frees the unit at once (no repair window) | Still true (`verdict.recorded` sets the unit `ready`) | 6 |
| An expired lease cannot submit | Still true | 6 |
| A fault is retried 2 times with no run on the base | Still true. An exception of the checker already counts as a fault (`exceptionFault` in `src/intake.ts`) | 7 |
| The `INCONCLUSIVE` class does not exist | Still true | 9 |
| The guard has no file-type rules and no names at any depth | Still true | 1, 2 |
| `expected_tests` does not exist | Still true. A run with no `passed` test is already `REJECTED` (`verdict_no_passed`) | 3, 4 |
| The hashes of the judge files are not compared before and after a run | Still true | 4 |
| The batch size is 1 | Still true. The lander already holds one advisory lock for each pass, builds on `known_head`, reconciles strictly, rejects `bundle_conflict` and `lander_input`, and judges a faulting run by the head alone | 9 |
| No stop, no revert, no owner change through the lander | Still true | 5, 10, 11 |
| A missing verdict file blames the patch | Kept on purpose. The base passes its regression gate (main only moves on a passing gate), so a missing file comes from the patch. A command that cannot start gives `FAULT` | — |
| The checker runs with no container, and project code can read the nonce | **Done in plan 1** (repair 2): `LocalProcessChecker(repo, { sandbox: "docker" \| "none" })`, default `docker`; `testCtx` uses `none` | — |
| `swarm_context` reads only files of the repository; one project per hub | Plan 3; stage 4 | — |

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
  methods of Task 8 obey the same rule. A test passes `headOfMain()`, a commit from the backend, or a
  `known_head`, never `main` or `HEAD`.
- **Each check definition has an image** (`CheckDefinition.image`, required). A manifest in a test has
  `image` in each `[checks.<name>]`, and a `CheckDefinition` literal in a test has `image: "node:24-slim"`.
- **A name from the manifest or from a unit is looked up with `Object.hasOwn`**, never with `in` or a plain
  index.
- **A test that guards a behavior must be proven by a wrong build.** Each task names the wrong build of
  each such test. The implementer applies it one time, runs the test, sees it fail, restores the code, and
  writes the failing output in the task report (the method of plan 1's repairs 1 and 2).

New in this plan:

- **Migrations are numbered after 008.** This plan adds 009 to 014.
- **Start values live in one file,** `src/limits.ts` (Task 5): `REPAIR_WINDOW_S = 1800`,
  `WAIT_FOR_HUMAN_S = 259200`, `SUSPECT_S = 1209600`, `BATCH_MAX = 20`, `STOP_RETRY_AFTER_S = 300`. The
  fault limit stays `MAX_FAULTS = 2` in `src/intake.ts`. The code that records an event computes each
  deadline and puts it in the event data (as plan 1 does with `hardDeadline`). A projection never applies
  a rule of time.
- **One project lock for the desk.** Each transaction that grants a lease, starts or ends a stop, takes a
  late submission, or opens or closes a hold, starts with `SELECT pg_advisory_xact_lock(hashtext($1))`
  with the project id, the exact statement of `next` in `src/desk.ts` (`lockProject`, Task 5). Reason:
  these operations change scope locks, and two of them must never interleave (spec 10 rule 3). The lander
  keeps its own session lock for each pass (`LANDER_LOCK` in `src/lander.ts`, its key has the schema).
- **No check runs inside an open transaction.** `postUnit`, the intake, and the lander commit before each
  run and read the state again after it (the intake with `stillChecking`).
- **The live states of a submission** are in one constant, `LIVE_SUBMISSION_STATES` (`src/states.ts`,
  Task 5): `queued`, `checking`, `accepted`, `waiting`, `landing`. Each query that asks "is the unit held by
  a submission" uses it. Today two queries in `src/events.ts` (`endLease` and the `verdict.recorded` case)
  write the list inline.
- Commit trailers on each landed owner change: `Swarm-Change`, `Swarm-Account`, `Swarm-Patch`. A revert
  adds `Swarm-Reverts: <unit id>`.
- **A change to a plan 1 test** is made only where a task names the exact edit. The table "Edits to plan 1
  tests" lists each one.

## Review Focus

The five failure modes that are most probable to hurt a user of stage 1. Each line has a test in the task
that owns the code.

1. **A patch lands although its unit got a stop.** A withdraw during the check or during the gate run of
   the batch must keep the patch out of `main`. (Task 5, "does not record the verdict of a check that ends
   after a stop"; Task 11, "does not land a patch whose unit got a stop during the gate run".)
2. **The lander blames the wrong patch, or blames a patch for a flake or a broken main.** (Task 9: the
   interaction at position 3 with exactly 6 runs; the `INCONCLUSIVE` test; the unstable test; plan 1's
   tests "stops and blames no patch when the head alone fails" and "stops when the regression run faults on
   the staging commit and on the head alone".)
3. **A check that cannot fail.** A unit whose tests already pass on the base, a run that does not report
   an expected test, a run that rewrites a judge file or the harness, a run on another image than the one
   that the hub checked. (Task 3, "refuses a unit whose check already passes on the base"; Task 4, the
   evidence tests.)
4. **A guard gap.** A dependency manifest or a build script deep below a permitted prefix, a file type that
   a contained path does not permit, a hidden character. (Task 1, the name, type, and character tables;
   Task 2, the checker tests.)
5. **A hold that never ends, or two scope locks that overlap.** A repair window, a wait for a human, a late
   submission that takes a scope that another unit now holds. (Task 6, the window and the late-submit
   tests; Task 11, the stale test.)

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
(`test/helpers/wire.ts`).

New helpers:

| Helper | File | Task | Signature and behavior |
|---|---|---|---|
| `spyChecker` | `test/helpers/faults.ts` | 4 | `(inner: CheckerBackend): { checker: CheckerBackend; submissionRuns: SubmissionCheckRequest[]; commitRuns: CommitCheckRequest[] }`. It records each request, then delegates. It sees only calls through it: the internal commit run of `checkSubmission` is not in `commitRuns` |
| `beforeRun` | `test/helpers/faults.ts` | 5 | `(inner: CheckerBackend, which: "submission" \| "commit", fn: () => Promise<unknown>): CheckerBackend`. Before the first call of that kind, it awaits `fn` one time. Then it delegates |
| `unitRow`, `alertKinds` | `test/helpers/scenario.ts` | 5 | `unitRow(t, id): Promise<Record<string, any>>` (the `units` row). `alertKinds(t): Promise<string[]>` (the `kind` of each `alerts` row, in `id` order) |
| `writeSub`, `EDITS` | `test/helpers/edits.ts` | 6 | `writeSub(dir)` writes `src/ops/sub.mjs` with `export default (a, b) => a - b;\n`. `EDITS = { mul: writeMul, mulWrong: writeMulAsAdd, sub: writeSub }` |
| `rejectedSubmission` | `test/helpers/scenario.ts` | 6 | `(t, account, edit): Promise<string>`. `submitPatch` with `t.f.makePatch(edit)`, then `processNextSubmission`; it throws unless the verdict is `REJECTED`; it returns the submission id |
| `alwaysFaults`, `latestVerdict` | `faults.ts`, `scenario.ts` | 7 | `alwaysFaults(): CheckerBackend` (both methods return `FAULT`). `latestVerdict(t, submission): Promise<Record<string, any>>` (the newest `verdicts` row) |
| `opUnit`, `breakerUnit`, `postOp` | `test/helpers/ops.ts` | 9 | See Task 9 |
| `scriptCommitRuns` | `test/helpers/faults.ts` | 9 | `(inner: CheckerBackend, script: Record<number, "fail" \| "fault">, failingTest: string): CheckerBackend`. It counts the `checkCommit` calls from 1. A call whose number is in `script` returns `REJECTED` (reason `test_failed`, one failure and one failed test with id `failingTest`) or `FAULT`. Each other call delegates. `checkSubmission` always delegates |
| `commitToMain`, `makePatchAt` | `test/helpers/repo.ts` | 10 | `commitToMain(f, edit, message): Promise<string>`: from a second clone at the head of `main`, it runs `edit` (which can delete files), commits all changes with `message`, pushes, and returns the commit. `makePatchAt(base, edit): Promise<Buffer>`: a new method of `FixtureRepo`, the same as `makePatch` with a checkout of `base` in place of `head` |
| `ownerPatch`, `landChange`, `setPublic` | `test/helpers/scenario.ts` | 10 | `ownerPatch(t, edit): Promise<string>` (`makePatchAt` at the head of `main`, then `ctx.store.put`; returns the hash). `landChange(t, edit, title): Promise<string>` (`ownerPatch`, `ownerChange` as `owner`, `landNext`; throws unless the result is a landed change; returns the change id). `setPublic(t)`: `landChange` with an edit that replaces `public = false` by `public = true` in `swarm/project.toml` |
| `unitArg` | `test/helpers/owner.ts` | 12 | `(spec: UnitSpec, bundle: { name: string; content: Buffer }[]): Record<string, unknown>`. The input form of one unit for `owner_post_units` (snake_case keys, bundle contents as UTF-8 text) |
| `drain`, `submitBytes`, `ownerChangeViaMcp`, `runAgentProcess` | `test/helpers/e2e.ts` | 13 | See Task 13 |

## Edits to plan 1 tests

| Test file | Test | Task | Edit |
|---|---|---|---|
| `test/units.test.ts` | "refuses a bundle file name that leaves the directory, and a second post of an id" | 3 | Replace `unit1` by `unit3` in the two `postUnit(ctx, owner.id, unit1, [])` calls. Reason: a unit with `expect_on_base = fail` and no bundle is now refused |
| `test/intake.test.ts` | "frees the unit after a rejection and records a typed dead entry" | 6 | Add `t.advance(1801);` and `await sweepHolds(ctx);` before `takeUnit(t, bob)`; `unitStatus` right after the rejection must be `"held"`. The expected `dead` becomes `[{ reason: "rejected", tests: ["tests/units/U-calc-0001/mul.test.mjs::mul 2 3"] }]` |
| `test/submit.test.ts` | "refuses an upload and a submit on an expired lease" | 6 | Rename it to "refuses an upload on an expired lease, and takes the submit as a late submission". The last line becomes `await expect(submit(ctx, n.lease.token, { patchSha256, baseCommit: f.head, localCheck: "passed" })).resolves.toMatchObject({ submission: expect.stringMatching(/^S-/) });` |
| `test/submit.test.ts` | "refuses a submit one second after the lease expired, before the expiry sweep runs" | 6 | Rename it to "expires on use a lease that is one second past its time, and takes the submit as a late submission". It needs: the submit resolves; `leaseState(t, n.lease.id)` is `"expired"`; the `submission.created` event has `late: true`. (Its wrong build of plan 1, no expiry on use, now gives a `submitted` lease and `late: false`.) |
| `test/lander.test.ts` | "rejects with reason interaction when a patch breaks landed work only on the new head" | 6, then 9 | Task 6: `unitStatus(u, "U-calc-0006")` must be `"held"` (the repair window). Task 9: both patches are now in one batch. The first two `landNext` lines become `expect(await landNext(u.ctx)).toEqual({ kind: "rejected", submission: s6 });` then `expect(await landNext(u.ctx)).toMatchObject({ kind: "landed", submission: s1 });`. The third line (`idle`) stays |
| `test/lander.test.ts` | "rejects with reason interaction when the bundle does not apply on the new head" | 6 | `unitStatus(t, "U-calc-0001")` must be `"held"` (the repair window) |
| `test/intake.test.ts` | "puts a submission back after a fault, 2 times at most" | 7 | Delete it. The two fault-rule tests of Task 7 replace it |
| `test/helpers/faults.ts` | `wrapRepo`, `failsToApplyOnce`, `bundleFailsOnce` | 8, 9 | Task 8: `wrapRepo` also delegates `buildChain` and `makeRevertPatch`. Task 9: `failsToApplyOnce` and `bundleFailsOnce` wrap `buildChain`. The first call returns `{ ok: false, failedItem: 0, failedPatch: 0 }` and `{ ok: false, failedItem: 0, failedPatch: 1 }` |

---

### Task 1: Path classes and the complete static guard

Spec 7.2, 11.2 step 3, 14.1. **Same as the first version,** with the names of the code.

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
    ".npmrc", "build.rs", "Cargo.toml", "Cargo.lock", "Makefile", "binding.gyp", ".claude", ".mcp.json",
    "CLAUDE.md", "AGENTS.md", ".gitattributes", ".gitmodules"]
judge = ["tests/"]
protected = ["bin/"]
contained = [{ prefix = "data/", types = [".json"] }]
```

- **`classifyPath`**, strictest rule first: `forbidden` if the path is not a plain path
  (`isPlainPath`), or a `forbidden` prefix matches it, or **any segment** of the path (a directory or the
  file) equals a forbidden name; else `judge` if a judge prefix matches; else `protected` if a protected
  prefix matches; else `contained` if a contained prefix matches; else `native`. Ruling: a name matches any
  segment, because agent configuration is a directory (`.claude/`) as often as a file.
- **Guard order.** `empty_diff` first. Then for each path, in path order: `forbidden_path` (not plain, or a
  forbidden prefix), `forbidden_name`, `judge_path`, `outside_scope`, `file_type`, `bad_mode`, `binary`,
  `too_large`, `control_chars`. The guard returns the first refusal.
- **`file_type`:** a path of class `contained` with status `A` or `M` must end with one of the types of its
  contained prefix. The match is case-sensitive. A delete (`D`) is always permitted.
- **`control_chars`:** for each path that has an entry in `opts.contents`, `hasControlChars` decides.
  `hasControlChars` is true when the bytes are not valid UTF-8 (`new TextDecoder("utf-8", { fatal: true })`
  throws a `TypeError`, run), or when the text contains one character of
  `/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/u`
  (run: tab, CR, LF and `é` pass; U+202E, U+200B, U+0000, and U+FEFF fail). The caller gives the content
  of each text file (Task 2).
- **`pathClass`** of an accepted patch is the strictest class of all its changed paths, deletes included,
  by `PATH_CLASS_ORDER`.
- **Owner mode** (`opts.owner`, spec 12.3): the guard skips `forbidden_path`, `forbidden_name`,
  `judge_path`, `outside_scope`, and `file_type`. It keeps `empty_diff`, `bad_mode`, `binary`,
  `too_large`, and `control_chars`. Ruling: spec 12.3 says that an owner change "skips the scope rule" and
  "can change judge paths and forbidden paths"; the other rules protect the tree from a bad file, which an
  owner change must not add either.

- [ ] **Step 1: Write the failing test** (add to `test/guard.test.ts`; `m`, `add` are the plan 1 ones)

```ts
const wide = { scopeWrite: ["src/ops/", "data/", "bin/", "lib/"] };

it("parses the path classes of the fixture manifest", () => {
    expect(m.forbiddenNames).toContain("build.rs");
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
    ["src/ops/build.rs", "forbidden_name"],
    ["lib/.claude/settings.json", "forbidden_name"],
    ["lib/x/Makefile", "forbidden_name"],
    ["data/level.js", "file_type"],
    ["data/deep/level.JSON", "file_type"],
])("refuses %s with %s", (path, code) => {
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
    ["an escape character", Buffer.from("a\u001b[31mb\n")],
    ["bytes that are not UTF-8", Buffer.from([0x61, 0xff, 0x0a])],
])("refuses a text file with %s", (_name, content) => {
    const contents = new Map([["src/ops/mul.mjs", content]]);
    expect(staticGuard([add("src/ops/mul.mjs")], wide, m, { contents }))
        .toEqual({ ok: false, reason: "guard", code: "control_chars", path: "src/ops/mul.mjs" });
});

it("accepts tabs, carriage returns, and accented letters", () => {
    const contents = new Map([["src/ops/mul.mjs", Buffer.from("a\tb\r\né\n")]]);
    expect(staticGuard([add("src/ops/mul.mjs")], wide, m, { contents })).toEqual({ ok: true, pathClass: "native" });
});

it("lets an owner change touch judge and forbidden paths, and keeps the other rules", () => {
    const none = { scopeWrite: [] };
    expect(staticGuard([add("swarm/project.toml", { status: "M" }), add("tests/base/x.test.mjs")], none, m, { owner: true }))
        .toEqual({ ok: true, pathClass: "forbidden" });
    expect(staticGuard([add("tests/base/x.test.mjs")], none, m, { owner: true })).toEqual({ ok: true, pathClass: "judge" });
    expect(staticGuard([add("src/link", { mode: "120000" })], none, m, { owner: true })).toMatchObject({ ok: false, code: "bad_mode" });
    expect(staticGuard([], none, m, { owner: true })).toMatchObject({ ok: false, code: "empty_diff" });
});
```

Wrong builds that these tests catch. A name check only at the root of the tree: `src/ops/deep/package.json`
passes. A name check on the last segment only: `lib/.claude/settings.json` passes. A class from the prefix
alone: `data/level.js` passes. Types compared with no case: `level.JSON` passes. A class taken from the
first path in path order: `["data/a.json", "src/ops/mul.mjs"]` gives `contained`. A text check with no
UTF-8 decode: the `0xff` case passes. An owner mode that skips all rules: the symbolic link passes.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/guard.test.ts` — FAIL, `classifyPath` is not
  exported, and `m.forbiddenNames` is undefined.
- [ ] **Step 3: Implement** the manifest schema, the fixture manifest, `classifyPath`, `hasControlChars`,
  the new guard order, and owner mode.
- [ ] **Step 4: Run** — `npx vitest run test/guard.test.ts && npm run typecheck` — all passed, also the
  plan 1 tests of the file. Prove two wrong builds of the list (Global Constraints).
- [ ] **Step 5: Commit**

```bash
git add src/manifest.ts src/guard.ts fixtures/calc/swarm/project.toml test/guard.test.ts
git commit -m "feat: path classes, names at any depth, file types, hidden characters in the guard"
```

---

### Task 2: The guard in the checker

Spec 7.4 (`path_class` of a submission), 11.2 step 3. **Smaller than the first version:** the column
`verdicts.path_class` exists (migration `005b_verdict_path_class.sql`), the projection of
`verdict.recorded` writes it, and `status()` returns it as `pathClass`. This task adds no migration and no
column on `submissions`.

**Files:**
- Modify: `src/check/localChecker.ts`, `src/check/verdict.ts`
- Test: `test/checker.test.ts`, `test/intake.test.ts` (add tests)

**Interfaces:**
- Consumes: `staticGuard`, `PathClass`, `MAX_FILE_BYTES`, `RepositoryBackend.readFile`.
- Produces: `VerdictRecord.pathClass?: PathClass` (was `"native"`).

**Decisions:**
- In `checkSubmission`, after `diffPaths` and before `staticGuard`: read with `repo.readFile(built.commit,
  path)` the content of each changed path with status `A` or `M`, mode `100644`, `binary` false, and
  `size` not over `MAX_FILE_BYTES`. Pass the map as `opts.contents`. Still no project code runs before the
  guard.
- The verdict of a patch that passed the guard carries the `pathClass` of the guard (as now).
- Ruling: the class of a submission is the `path_class` of its newest `ACCEPTED` verdict. A new column on
  `submissions` would hold the same value twice. Task 11 reads it from `verdicts`.

- [ ] **Step 1: Write the failing test**

In `test/checker.test.ts` (with the plan 1 `req` and `beforeEach`):

```ts
it("refuses a text file with a hidden character, before any project code runs", async () => {
    const patch = await f.makePatch(async (dir) => {
        await writeFile(join(dir, "src/ops/mul.mjs"), "export default (a, b) => a * b; // \u202E\n");
    });
    expect(await ctx.checker.checkSubmission(req(patch)))
        .toMatchObject({ class: "REJECTED", reason: "guard", guardCode: "control_chars" });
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

Wrong builds. A checker that does not read the contents: the hidden character is `ACCEPTED`. A guard that
always returns `native`: the contained test fails. (The intake test passes on plan 1 code; it guards that
the wider type still reaches the status.)

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/checker.test.ts` — FAIL.
- [ ] **Step 3: Implement** the content map and the wider type.
- [ ] **Step 4: Run** — `npx vitest run test/checker.test.ts test/intake.test.ts && npm run typecheck` — all
  passed. Prove the first wrong build.
- [ ] **Step 5: Commit**

```bash
git add src/check/localChecker.ts src/check/verdict.ts test/checker.test.ts test/intake.test.ts
git commit -m "feat: hidden characters checked in the checker, all path classes in the verdict"
```

---

### Task 3: Check the check at posting time

Spec 11.3, 11.4 rule 1, 14.2 (the refusals of the desk). **Changed:** migration number; the existing
helper `pushCommitWith` replaces the first version's `commitToMain` here.

**Files:**
- Create: `migrations/009_base_checks.sql`
- Modify: `src/units.ts`, `src/events.ts` (`unit.posted` data; new event `bundle.base_checked`),
  `src/ledger.ts` (`base_checks` joins `PROJECTION_TABLES`), `src/errors.ts`, `test/units.test.ts` (the
  edit of the table above)
- Test: `test/units.test.ts` (add tests)

**Interfaces:**
- Consumes: `ctx.checker.checkCommit`, `RepositoryBackend.buildCommit`, `makeAddPatch`.
- Produces:

```ts
// src/units.ts
export interface BaseCheck { class: "ACCEPTED" | "REJECTED"; failedTests: string[] }
export function checkOnBase(ctx: Ctx, input: { unitId: string; expectOnBase: "fail" | "pass";
    check: CheckDefinition; base: string; bundle: Buffer | null; judgeRoot: string }):
    Promise<{ expectedTests: string[]; baseCheck: BaseCheck | null }>;   // throws DomainError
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
  (`Object.hasOwn(manifest.checks, spec.check)` is already true after validation). `dir` is
  `<judgeRoot>/units/<unit id>/`. "Under dir" means that a test id starts with `dir`. An exception of the
  checker gives `DomainError("base_check")`.

| `expect_on_base` | Bundle | Result of the run on the base | Outcome |
|---|---|---|---|
| `fail` | none | no run | `DomainError("bundle")`. Ruling: a unit that must fail on the base needs tests that fail; without a bundle the base is green by the gate |
| `pass` | none | no run | `expectedTests: []`, `baseCheck: null` |
| `fail` | yes | `ACCEPTED` | `DomainError("passes_on_base")` |
| `fail` | yes | `REJECTED` `test_failed` with 1 or more failed ids under `dir` | accepted |
| `fail` | yes | any other `REJECTED`, or `FAULT` | `DomainError("base_check")` |
| `pass` | yes | `ACCEPTED` | accepted |
| `pass` | yes | `REJECTED` `test_failed` | `DomainError("fails_on_base")` |
| `pass` | yes | any other `REJECTED`, or `FAULT` | `DomainError("base_check")` |

- `expectedTests` is the list of test ids under `dir` that the run reported, in report order. An empty list
  for a unit with a bundle gives `DomainError("bundle")`. Ruling: spec 11.4 says that "the same run records
  `expected_tests`" and does not say which tests; the tests of the bundle are the acceptance tests of the
  unit, and the regression gate covers the rest.
- Order in `postUnit`: the plan 1 checks (with the bundle name rule `^[A-Za-z0-9._-]{1,100}$`), `exists`,
  the bundle patch, then `checkOnBase`, then one transaction with `unit.posted` and (if a run happened)
  `bundle.base_checked`.
- `makeAddPatch` gives `DomainError("exists")` for a path that is in the base tree (it reads the tree with
  `git ls-tree`). `postUnit` turns it into `DomainError("bundle", "the bundle changes an existing file")`
  (spec 11.3).

- [ ] **Step 1: Write the failing test** (add to `test/units.test.ts`; also make the edit of the table "Edits
  to plan 1 tests")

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
- [ ] **Step 3: Implement** the migration, `checkOnBase`, the new order of `postUnit`, the event and its
  projection, the error codes.
- [ ] **Step 4: Run** — `npx vitest run test/units.test.ts test/desk.test.ts test/submit.test.ts && npm run typecheck`
  — all passed. (Each test that posts the fixture units now makes 2 runs on the base in `none` mode, about
  0.3 s each. Run: one run of the fixture check takes about 200 ms.) Prove the first two wrong builds.
- [ ] **Step 5: Commit**

```bash
git add migrations/009_base_checks.sql src/units.ts src/events.ts src/ledger.ts src/errors.ts test/units.test.ts
git commit -m "feat: check the check at posting time, expected tests"
```

---

### Task 4: Positive evidence

Spec 11.2 step 6. **Changed:** the tool chain of the `docker` mode is the image.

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
```

**Decisions:**

- **Judge files.** After `materialize` and before the run, `checkCommit` parses `swarm/project.toml` of the
  materialized tree with `parseManifest` (hub code, no project code). No valid manifest gives `FAULT`. The
  watched files are each regular file whose path matches a judge prefix or a forbidden prefix, or has a
  segment that is a forbidden name. Thus the harness (`swarm/check.mjs`) is watched. The checker computes
  the SHA-256 of each watched file of the work directory before and after the run. This is the same in both
  modes, because the `docker` mode mounts the work directory read-write at `/work`.
- **Tool chain, `docker` mode.** Before the run, the checker resolves the image with `docker image inspect
  --format {{.Id}} <image>` (the client environment of `dockerClientEnv`). A failure gives `FAULT`. It
  passes the id (`sha256:...`) to `docker run` in place of the tag (run: `docker run --rm --pull never
  --network none <id> node -e ...` runs). After the run it resolves the tag again. A different id gives
  `toolchain_changed` (run: a re-tag changes the id of the tag). Ruling: in the container the tool chain is
  the image; the root file system of the container is read-only, so only a change of the tag on the host
  can change it, and a run by id makes the check use the image that the hub resolved.
- **Tool chain, `none` mode.** The program of `check.command[0]`: a value with a `/` is resolved against the
  run directory; else the first executable file of that name in the `PATH` of the run. Then `realpath`. The
  checker compares `ino`, `size`, `mtimeMs`, and `ctimeMs` of `lstat` before and after the run. Ruling: a
  full hash of the `node` binary takes about 0.5 s (run: 129.5 MB in 483 ms); a write followed by `utimes`
  to the old time still changes `ctimeMs` (run). A program that does not resolve gives `FAULT`, as plan 1.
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

- [ ] **Step 1: Write the failing test**

In `test/checker.test.ts` (`none` mode):

```ts
const MUL = "tests/units/U-calc-0001/mul.test.mjs::mul 2 3";

it("rejects a run that does not report each expected test as passed", async () => {
    const v = await ctx.checker.checkSubmission(req(await f.makePatch(writeMul), {
        expectedTests: [MUL, "tests/units/U-calc-0001/mul.test.mjs::mul 0 7"] }));
    expect(v).toMatchObject({ class: "REJECTED", reason: "test_failed",
        failures: [{ name: "tests/units/U-calc-0001/mul.test.mjs::mul 0 7", expected: "passed", actual: "missing" }] });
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

it("rejects a run that changes the program of its check command, and accepts the same run without the change", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tool-"));
    const verdict = `printf '{"schema":"swarm-verdict/1","nonce":"%s","tests":[{"id":"t","outcome":"passed"}]}' "$SWARM_NONCE" > "$SWARM_VERDICT_FILE"`;
    const tool = join(dir, "tool.sh"), calm = join(dir, "calm.sh");
    await writeFile(tool, `#!/bin/sh\n${verdict}\necho "# ran" >> "$0"\n`, { mode: 0o755 });
    await writeFile(calm, `#!/bin/sh\n${verdict}\n`, { mode: 0o755 });
    const check = (command: string) => ({ id: "x", image: "node:24-slim", command: [command], timeoutS: 20 });
    expect(await ctx.checker.checkCommit({ commit: f.head, check: check(tool) }))
        .toMatchObject({ class: "REJECTED", failures: [{ name: "toolchain_changed", actual: await realpath(tool) }] });
    expect(await ctx.checker.checkCommit({ commit: f.head, check: check(calm) })).toMatchObject({ class: "ACCEPTED" });
});
```

In `test/checker.sandbox.test.ts` (`docker` mode; `beforeAll` builds the second image with `docker build
-t swarm-test-other:1 -` from the text `FROM node:24-slim\nLABEL swarm.test=1\n`, which needs no network
(run), and `docker tag node:24-slim swarm-test-tool:1`; `afterAll` removes both tags):

```ts
it("rejects a run when the tag of its image moves to another image during the run; twin: with no move, it accepts", async () => {
    const docker = new LocalProcessChecker(f.repo, { sandbox: "docker" });
    const slow = ["node", "-e", `setTimeout(() => require("fs").writeFileSync(process.env.SWARM_VERDICT_FILE, JSON.stringify(`
        + `{schema:"swarm-verdict/1",nonce:process.env.SWARM_NONCE,tests:[{id:"t",outcome:"passed"}]})), 2000)`];
    const check = { id: "x", image: "swarm-test-tool:1", command: slow, timeoutS: 30 };
    const moved = docker.checkCommit({ commit: f.head, check });
    await new Promise((r) => setTimeout(r, 700));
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

Wrong builds. No expected-test check: the first test is `ACCEPTED`. No hash compare: the judge-file and
harness tests are `ACCEPTED` (run: the fixture check exits 0 after the append, and the hashes differ). No
tool-chain check in `none` mode: `tool.sh` is `ACCEPTED`. A `docker` run by tag with no second resolve:
the moved-tag test is `ACCEPTED`. An intake that passes `[]`: the spy sees `[[]]`.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/checker.test.ts test/checker.sandbox.test.ts test/intake.test.ts` — FAIL.
- [ ] **Step 3: Implement** the request types, the watch list, the hashes, the two tool-chain checks, the
  evidence rule, the intake argument, `spyChecker`. Change the callers of `checkCommit` in `src/lander.ts`
  only if the type needs it (the new field is optional).
- [ ] **Step 4: Run** — the same command, then `npm run typecheck` — all passed. Prove the wrong builds of
  the list.
- [ ] **Step 5: Commit**

```bash
git add src/check/checker.ts src/check/localChecker.ts src/intake.ts test/helpers/faults.ts \
    test/checker.test.ts test/checker.sandbox.test.ts test/intake.test.ts
git commit -m "feat: positive evidence: expected tests, judge hashes, tool chain"
```

---

### Task 5: Stops and the switches

Spec 8.1 (stops and their effect), 8.2 (`withdrawn`), 10 rule 7, 14.2 (`owner_stop`, `owner_resume`,
`owner_update_unit`, `owner_withdraw`), 16 (runaway swarm). **Smaller in the intake:** `stillChecking`
already refuses a result when the state is not `checking` with the same `checking_seq`, so a verdict of a
check that ends after a stop is already dropped. This task adds only the test of it, and no new
`IntakeResult` kind.

**Files:**
- Create: `migrations/010_stops.sql`, `src/stops.ts`, `src/states.ts`, `src/limits.ts`
- Modify: `src/events.ts`, `src/desk.ts`, `src/submit.ts` (`SubmissionState`), `src/lander.ts` (its `stop`
  goes through `stopPart`), `src/units.ts` (`updateUnit`), `src/errors.ts`, `test/helpers/faults.ts`
  (`beforeRun`), `test/helpers/scenario.ts` (`unitRow`, `alertKinds`)
- Test: `test/stops.test.ts`

**Interfaces:**
- Consumes: `record`, `withTx`, `checkOnBase`, `takeInbox`.
- Produces:

```ts
// src/states.ts
export const LIVE_SUBMISSION_STATES = ["queued", "checking", "accepted", "waiting", "landing"] as const;
// src/stops.ts
export type BlockReason = "needs_decision" | "missing_dependency" | "obsolete" | "check_unstable" | "dependency_reverted";
export type Stop = { kind: "paused" } | { kind: "blocked"; reason: BlockReason } | { kind: "withdrawn" };
export type Part = "issue" | "intake" | "lander";
export function lockProject(tx: pg.PoolClient, project: string): Promise<void>;   // SELECT pg_advisory_xact_lock(hashtext($1))
export function stopUnitTx(ctx: Ctx, tx: pg.PoolClient, actor: string, unitId: string, stop: Stop): Promise<void>;  // the caller holds the project lock
export function stopUnit(ctx: Ctx, actor: string, unitId: string, stop: Stop): Promise<void>;
export function resumeUnit(ctx: Ctx, actor: string, unitId: string): Promise<void>;
export function stopPart(ctx: Ctx, tx: pg.PoolClient, actor: string, part: Part, cause: string,
    data?: Record<string, unknown>): Promise<void>;
export function resumePart(ctx: Ctx, actor: string, part: Part): Promise<void>;
export function partState(db: pg.Pool | pg.PoolClient, project: string, part: Part): Promise<{ stopped: boolean; cause: string | null }>;
// src/units.ts
export function updateUnit(ctx: Ctx, actor: string, unitId: string, changes: Partial<Omit<UnitSpec, "id" | "kind">>,
    bundleFiles?: { name: string; content: Buffer }[]): Promise<{ bundleSha256: string | null; expectedTests: string[] }>;
// src/submit.ts
export type SubmissionState = "queued" | "checking" | "accepted" | "waiting" | "landing" | "landed"
    | "rejected" | "cancelled" | "superseded" | "stale" | "unstable";
// src/desk.ts: NextReply "none" reason gains "stopped"
// src/errors.ts: DomainCode gains "stopped" | "state"
```

- Events: `unit.stopped` (data `{ stop: "paused" | "blocked" | "withdrawn"; reason: BlockReason | null;
  leases: string[]; submissions: string[] }`), `unit.resumed` (data `{}`), `unit.updated` (data: the fields
  of `UnitSpec` without `id` and `kind`, plus `bundleSha256`, `expectedTests`, `price`), `project.stopped`
  (data `{ part: "issue" | "intake"; cause: string }`), `project.resumed` (data `{ part: Part }`). The
  lander keeps its event `project.lander_stopped` (data `{ cause; commit }`).
- Tables: column `units.stop_reason TEXT`. Operational `hub_switches(project TEXT, part TEXT, stopped
  BOOLEAN NOT NULL, cause TEXT, PRIMARY KEY (project, part))` for `issue` and `intake`. Operational
  `alerts(id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, project TEXT NOT NULL, kind TEXT NOT NULL,
  data JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL)`.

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
  download, a submit, and `swarm_context` refuse with the code `stopped`.
- **The intake and a stop.** No change: the stop sets the submission to `cancelled`, so `stillChecking`
  is false and the intake records nothing and returns `idle`.
- **The switches.** `stopPart` with `issue` or `intake` writes `hub_switches` and records
  `project.stopped`; with `lander` it calls the existing `stop(ctx, tx, cause, commit)` of `src/lander.ts`
  (export it as `stopLander`), which records `project.lander_stopped` and sets `lander_state`. For `intake`
  and `lander` it also inserts an `alerts` row with kind `intake_stopped` or `lander_stopped` and data
  `{ cause, ...data }`. The lander's own stops (`foreign_commit`, `base_fails`) go through `stopPart`, so
  they alert too. `resumePart` clears the switch and records `project.resumed`. For the lander it also
  sets `known_head` to the head of `main`. Ruling: the human who resumes the lander after a foreign commit
  accepts that commit, else the next reconcile stops again.
- **`owner_stop` is the switch `issue`.** In `next`, after the session check: if `issue` is stopped, return
  `{ kind: "none", reason: "stopped", retryAfterS: STOP_RETRY_AFTER_S }`. Leases that exist continue.
- **`updateUnit`** needs the stop `paused` or `blocked`, else `DomainError("state")`. Ruling: then no lease
  and no submission is live, so no agent works under old terms. It merges the changes, runs the checks of
  `postUnit` (with `Object.hasOwn` for the check), makes a new bundle patch if `bundleFiles` is given (else
  it keeps the old one), runs `checkOnBase` at the head of `main`, and records `unit.updated` and
  `bundle.base_checked`.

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

it("keeps a withdrawn unit final, and refuses a stop on a landed unit", async () => {
    await stopUnit(ctx, owner.id, "U-calc-0002", { kind: "withdrawn" });
    await expect(resumeUnit(ctx, owner.id, "U-calc-0002")).rejects.toMatchObject({ code: "state" });
    await landUnit1(t, ann);
    await expect(stopUnit(ctx, owner.id, "U-calc-0001", { kind: "paused" })).rejects.toMatchObject({ code: "state" });
});

it("stops all new leases at once with the issue switch, and gives work again after a resume", async () => {
    const a = await takeUnit(t, ann);
    await withTx(ctx.db, (tx) => stopPart(ctx, tx, owner.id, "issue", "owner_stop"));
    const jb = await join(ctx, bob.id, joinInput);
    expect(await next(ctx, bob.id, jb.session, {})).toMatchObject({ kind: "none", reason: "stopped", retryAfterS: 300 });
    expect(await beat(ctx, a.lease.token)).toHaveProperty("expiresAt");
    await resumePart(ctx, owner.id, "issue");
    expect(await next(ctx, bob.id, jb.session, {})).toMatchObject({ kind: "unit" });
});

it("alerts the owner when the lander stops on a foreign commit", async () => {
    await landerState(ctx);
    await pushForeignCommit(f);
    expect(await landNext(ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    expect(await alertKinds(t)).toEqual(["lander_stopped"]);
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

it("rebuilds the stops from the ledger", async () => {
    await stopUnit(ctx, owner.id, "U-calc-0001", { kind: "blocked", reason: "missing_dependency" });
    const before = await projectionRows(t);
    await wipeProjections(t);
    await rebuildProjections(ctx.db);
    expect(await projectionRows(t)).toEqual(before);
});
```

Wrong builds. A stop that does not end the hold: bob gets no unit 3. A stop that does not withdraw the
lease: `beat` returns `expiresAt`. A `stillChecking` that reads only the state, not `checking_seq` (plan 1
wrong build M30) is not caught here; plan 1's test P18 keeps it. A `next` that ignores the switch: bob gets
a unit while the switch is on. A lander stop that does not use `stopPart`: no alert. A projection with no
`stop_reason`: the rebuild test differs.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/stops.test.ts` — FAIL, no module.
- [ ] **Step 3: Implement** the migration, `src/states.ts`, `src/limits.ts` (the five constants of the
  Global Constraints), `src/stops.ts`, the events and projections, the changes in `desk.ts`, `submit.ts`,
  `lander.ts`, `updateUnit`, the helpers. Replace the inline lists of live states in `src/events.ts` by
  `LIVE_SUBMISSION_STATES`.
- [ ] **Step 4: Run** — `npx vitest run test/stops.test.ts test/desk.test.ts test/submit.test.ts test/intake.test.ts test/lander.test.ts && npm run typecheck` — all passed. Prove the wrong builds of the list.
- [ ] **Step 5: Commit**

```bash
git add migrations/010_stops.sql src/stops.ts src/states.ts src/limits.ts src/events.ts src/desk.ts src/submit.ts \
    src/lander.ts src/units.ts src/errors.ts test/helpers/faults.ts test/helpers/scenario.ts test/stops.test.ts
git commit -m "feat: stops, the issue and intake switches, alerts, unit update"
```

---

### Task 6: The repair window and late submission

Spec 8.1 (the hold of a repair window), 8.3 (repair window), 10 rule 6. **Changed:** the window opens
inside `recordVerdict`, so the intake and the lander need no call of their own; the late path starts also
when `useLease` expires the lease in the same call.

**Files:**
- Create: `migrations/011_repair.sql`, `src/holds.ts`
- Modify: `src/events.ts`, `src/verdicts.ts`, `src/desk.ts`, `src/submit.ts`, `src/worker.ts`,
  `src/errors.ts`, `test/helpers/scenario.ts` (`rejectedSubmission`), `test/helpers/edits.ts` (`writeSub`,
  `EDITS`), and the plan 1 tests of the table "Edits to plan 1 tests"
- Test: `test/repair.test.ts`

**Interfaces:**
- Consumes: `lockProject`, `scopesOverlap`, `REPAIR_WINDOW_S`, `RepositoryBackend.buildCommit`.
- Produces:

```ts
// src/holds.ts
export function openRepair(ctx: Ctx, tx: pg.PoolClient, s: { id: string; unit: string; account: string }, now: Date): Promise<void>;
export function closeDueHolds(ctx: Ctx, tx: pg.PoolClient, now: Date): Promise<number>;   // the caller holds the project lock
export function sweepHolds(ctx: Ctx): Promise<number>;                                     // its own transaction, with the lock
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
  rejection of the intake and of the lander (`interaction`, `bundle_conflict`, `lander_input`, `resource`)
  all open the window, and no caller can forget it.
- **The window belongs to the author account, in each session.** Ruling: spec 8.3 gives the window to
  "the author", and spec 9.1 says "the repair lease of the session". A session handle is lost when an agent
  crashes; the account stays. Plan 1's end-to-end repair test also takes the repair with a new session.
- **`next`** gets two new steps. After step (1): `closeDueHolds(ctx, tx, now)`. After step (3), the lease
  limit: if a unit has `repair_account` = this account, `repair_until > now`, and the stop `none`, grant a
  lease on it (the oldest such unit) with `repair: true` and the head that step (4) reads as the base (read
  the head and the manifest one time, before step 3b). The projection of `lease.granted` clears
  `repair_account` and `repair_until`.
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
  3. In one transaction with the project lock, the unit row `FOR UPDATE`: a stop gives
     `DomainError("stopped")`; a lease of the unit with a higher `seq` gives `DomainError("superseded")`; a
     unit that is not `ready` gives `DomainError("superseded")`; a `held` unit of the project whose scope
     overlaps gives `DomainError("scope")`.
  4. Record `submission.created` with `late: true`, and `lease.submitted` (its projection changes only an
     `active` lease, so the lease stays `expired`). The projection of `submission.created` sets a `ready`
     unit to `held`.
- Ruling for step 3, last two checks: spec 8.1 says that two scope locks never overlap. While the lease was
  expired, the unit was `ready`, and another unit with an overlapping scope can have taken a lease.
  Without the check, the late submission makes two overlapping holds.

- [ ] **Step 1: Write the failing test** in `test/repair.test.ts` (`beforeEach` also calls
  `postFixtureUnits()`; make the plan 1 edits of the table)

```ts
const MUL = "tests/units/U-calc-0001/mul.test.mjs::mul 2 3";

it("keeps the unit for its author after a rejection, and gives the author a repair lease first", async () => {
    await rejectedSubmission(t, ann, writeMulAsAdd);
    expect(await unitStatus(t, "U-calc-0001")).toBe("held");
    expect((await takeUnit(t, bob)).unit.id).toBe("U-calc-0002");
    expect((await takeUnit(t, ann)).unit.id).toBe("U-calc-0001");         // a new session of the author
    expect(await unitRow(t, "U-calc-0001")).toMatchObject({ repair_account: null, repair_until: null });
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

Wrong builds. A rejection that frees the unit at once: bob gets unit 1 in the first test. A window with no
time limit: the sweep never closes it. A window for the session only: `takeUnit(t, ann)` makes a new
session, which does not get unit 1, so `takeUnit` throws. A window opened by the intake only and not in
`recordVerdict`: plan 1's bundle-conflict test sees `ready`. A late path with no scope check: the last
test gets a submission, and two overlapping units are `held`.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/repair.test.ts` — FAIL, no module.
- [ ] **Step 3: Implement** the migration, `src/holds.ts`, the events and projections, the call in
  `recordVerdict`, the steps of `next`, the late path, the worker call, the helpers.
- [ ] **Step 4: Run** — `npx vitest run test/repair.test.ts test/intake.test.ts test/submit.test.ts test/lander.test.ts test/desk.test.ts test/e2e.test.ts && npm run typecheck` — all passed. Prove the wrong builds of the list.
- [ ] **Step 5: Commit**

```bash
git add migrations/011_repair.sql src/holds.ts src/events.ts src/verdicts.ts src/desk.ts src/submit.ts \
    src/worker.ts src/errors.ts test/helpers/scenario.ts test/helpers/edits.ts test/repair.test.ts \
    test/intake.test.ts test/submit.test.ts test/lander.test.ts
git commit -m "feat: repair window after a rejection, late submission on an expired lease"
```

---

### Task 7: The intake: the run on the base at check time, and the fault rule

Spec 7.4 (`FAULT`), 8.3 (fault rule), 11.4 rule 2. **Changed:** it builds on `claimNext`, `runCheck`,
`stillChecking`, and `exceptionFault` of `src/intake.ts`.

**Files:**
- Modify: `src/intake.ts`, `src/events.ts`, `test/helpers/faults.ts` (`alwaysFaults`),
  `test/helpers/scenario.ts` (`latestVerdict`), `test/intake.test.ts` (delete the plan 1 fault test)
- Test: `test/intake.test.ts` (add tests)

**Interfaces:**
- Consumes: `base_checks`, `stopUnitTx`, `lockProject`, `stopPart`, `partState`, `recordVerdict`,
  `MAX_FAULTS`.
- Produces:

```ts
export type IntakeResult = { kind: "idle" }
    | { kind: "checked"; submission: string; verdict: "ACCEPTED" | "REJECTED" }
    | { kind: "fault"; submission: string }
    | { kind: "superseded"; submission: string }
    | { kind: "stopped"; cause: "checker_fault" };
export function processNextSubmission(ctx: Ctx): Promise<IntakeResult>;
```

- Event `submission.superseded` (data `{ cause: "obsolete" }`). `submission.requeued` gains the cause
  `checker_fault`; its projection sets `fault_count` to 0 for this cause.

**Decisions — `processNextSubmission`, in order:**

1. If the switch `intake` is stopped, return `{ kind: "stopped", cause: "checker_fault" }`.
2. `claimNext` (as now).
3. **The run on the base** (spec 11.4 rule 2), in `runCheck`, only for a unit with `expect_on_base =
   fail`: read `base_checks` for (`base_commit` of the submission, `bundle_sha256` of the unit). If no row
   exists: `buildCommit(base, [bundle])`, `checkCommit` with the check of the unit, and record
   `bundle.base_checked` (not for a `FAULT`). If the class is `ACCEPTED`: in one transaction with the
   project lock, and only if `stillChecking`, record `submission.superseded` and then `stopUnitTx(... {
   kind: "blocked", reason: "obsolete" })`; return `superseded`. A `FAULT` or an exception of this run
   counts as a fault of the submission (step 5).
4. `checkSubmission` with `expectedTests` of the unit (Task 4). An exception is `exceptionFault()` (as now).
5. **A `FAULT`:** record `submission.requeued` with cause `fault` (as now, under `stillChecking`). If
   `faultCount + 1` is now `MAX_FAULTS` (2): run the check of the unit on the `base_commit` of the
   submission alone, with no patch and no bundle (`checkCommit`; an exception counts as not `ACCEPTED`).
   If that run is `ACCEPTED`: in one transaction, take the submission back with `submission.checking` and
   record the verdict `REJECTED`, reason `resource`, failures `[{ name: "fault_twice" }]` with
   `recordVerdict` (which opens the repair window); return `checked` with `REJECTED`. Else: record
   `submission.requeued` with cause `checker_fault` and `stopPart(... "intake", "checker_fault", {
   submission })`; return `stopped`. Else return `fault`. The line on standard error of plan 1 goes away.
6. Else record the verdict (as now).

- Ruling for step 5: spec 8.3 says "the check on the base with no patch" and names two outcomes (the base
  passes, the base faults). The base alone, with no bundle, passes its regression gate on a healthy
  checker. Each class other than `ACCEPTED` thus points to the checker or to the base, and no patch is
  blamed.
- Ruling for step 3: spec 11.4 gives no rule for a `FAULT` of the run on the base. It is a machine failure,
  so the fault rule applies.
- Ruling for step 5, the new `submission.checking`: the verdict needs a submission in `checking`
  (`stillChecking`), and after the second `requeued` it is `queued`. A new claim event keeps the rule
  "a verdict follows a claim" true in the ledger.
- In stage 1 the intake makes one run for each input, so it never sees two runs of one input disagree.
  `INCONCLUSIVE` comes only from the lander (Task 9).

- [ ] **Step 1: Write the failing test** (add to `test/intake.test.ts`, which already posts the fixture
  units; delete the plan 1 test "puts a submission back after a fault, 2 times at most")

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

In the second test, the first `writeMulAsAdd` submission is rejected, so `submitPatch` for `ann` gets the
repair lease of unit 1 on the head of that time. Wrong builds. No run on the base at check time: the first
test checks the patch (and rejects it, because `mul.mjs` exists). No cache: the second test sees 2 runs. No
run on the base after 2 faults: the third test stays `queued` and the second call returns `fault`. A build
that blames the patch when the base faults: a verdict row exists. A build with no reset of `fault_count`:
the call after the resume returns `idle` (`claimNext` skips 2 faults).

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/intake.test.ts` — FAIL.
- [ ] **Step 3: Implement** the steps, the events, `alwaysFaults`, `latestVerdict`.
- [ ] **Step 4: Run** — `npx vitest run test/intake.test.ts test/stops.test.ts test/repair.test.ts && npm run typecheck` — all passed. Prove the wrong builds of the list.
- [ ] **Step 5: Commit**

```bash
git add src/intake.ts src/events.ts test/helpers/faults.ts test/helpers/scenario.ts test/intake.test.ts
git commit -m "feat: run on the base at check time, obsolete units, the fault rule, intake stop"
```

---

### Task 8: Chains of commits and revert patches in the repository backend

Spec 11.3 (the bundle and the patch in the same commit), 12.2 rules 3 and 9, 12.4. **Changed:** the
methods obey the rules of plan 1's repair 1 (`assertCommit`, `--end-of-options`, the queue, the private
`withWorktree`), and a failure reports the patch inside the item.

**Files:**
- Modify: `src/git/repository.ts`, `src/git/localRepo.ts`, `test/helpers/faults.ts` (`wrapRepo`)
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

### Task 9: The lander: batches and the ordered search

Spec 7.4 (`INCONCLUSIVE`), 8.3 (`unstable`), 12.2 rules 3 to 8. **Changed:** it extends `landPass` of
`src/lander.ts` and keeps the pass lock, the build on `known_head`, the strict reconcile, the
`lander_input` and `bundle_conflict` rejections, and the rule "a faulting run is judged by the head
alone". The first version's stop cause `checker_fault` is removed.

**Files:**
- Create: `migrations/012_lander.sql`, `test/helpers/ops.ts`
- Modify: `src/lander.ts`, `src/events.ts`, `src/ledger.ts` (`flakes` joins `PROJECTION_TABLES`),
  `src/verdicts.ts`, `src/check/verdict.ts`, `test/helpers/faults.ts` (`failsToApplyOnce`,
  `bundleFailsOnce`, `scriptCommitRuns`), `test/lander.test.ts` (the Task 9 edit of the table)
- Test: `test/lander.test.ts` (add tests)

**Interfaces:**
- Consumes: `buildChain`, `checkCommit`, `stopUnitTx`, `stopPart`, `recordVerdict`, `BATCH_MAX`.
- Produces:

```ts
export type LandResult = { kind: "idle" }
    | { kind: "landed"; submission: string; submissions: string[]; commit: string }   // submission = submissions[0], kept for plan 1 callers
    | { kind: "rejected"; submission: string }
    | { kind: "inconclusive"; submission: string }
    | { kind: "unstable"; submission: string }
    | { kind: "requeued"; submission: string }
    | { kind: "stopped"; cause: "foreign_commit" | "base_fails" };
export function landNext(ctx: Ctx): Promise<LandResult>;            // keeps its pass lock; the work is in landPass
// src/check/verdict.ts: VerdictRecord.class gains "INCONCLUSIVE"
// src/verdicts.ts
export function recordVerdict(ctx: Ctx, tx: pg.PoolClient, sub: { id: string; unit: string; account: string },
    verdict: VerdictRecord & { class: "ACCEPTED" | "REJECTED" | "INCONCLUSIVE" },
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
- Event `check.flaked`, subject the commit, data `{ tests: string[]; submissions: string[] }`. Its
  projection adds 1 to `flakes.count` for each test (`flakes(test_id TEXT PRIMARY KEY, count INTEGER NOT
  NULL, last_seq BIGINT NOT NULL)`). The data of `verdict.recorded` gains `countsAgainstAccount: boolean`
  (column `verdicts.counts_against_account BOOLEAN NOT NULL DEFAULT true`). A `verdict.recorded` with class
  `INCONCLUSIVE` sets the submission to `unstable`; `recordVerdict` opens no repair window for it.

**Decisions:**

- The lander holds no transaction while a check runs (Global Constraints).
- **The batch.** After `reconcile`, the stop check, and the abort of leftover `landing` rows (as now): the
  oldest `accepted` submissions, in `created_seq` order, whose unit has the stop `none`, `BATCH_MAX` (20) at
  most. For each one, the lander reads its patch, its bundle, and the check of its unit in the manifest at
  `known_head` (`Object.hasOwn`), as now. If one or more inputs are missing, the lander records `REJECTED`,
  reason `resource`, failure `lander_input` for each such submission and returns `rejected` for the first
  of them, with no build in this pass. Ruling: plan 1's test "rejects a submission when ... and lands the
  next one" expects exactly this result for the pass.
- Each item of the chain is the patch and then the bundle of one submission, with the message and the five
  trailers of plan 1. So each submission is one commit (spec 11.3 and 12.2 rule 9).
- The expected tests of a run on a prefix are the expected tests of the units in that prefix, in order.
- **A `FAULT` in a run of the batch.** The tip passed its run, so the checker works: a `FAULT` of a prefix
  run, of the repeat, of the extra run, or of the run alone counts as a failure of that run. A blamed patch
  whose repeat faulted gets reason `resource`, else `interaction`. Ruling: this extends plan 1's repair I4
  ("a `FAULT` with the patch gives `REJECTED` with reason `resource` when the head alone passes") to a
  batch, and it replaces the stop `checker_fault` of the first version of this plan.
- Each stop of the lander goes through `stopPart(... "lander", cause, { commit })` (Task 5).
- **The algorithm.** It is not determined by the signature, so here it is:

```ts
// In landPass, after reconcile, the stop check, the abort of leftover `landing` rows, and the lander_input rule.
const head = state.knownHead;                                   // as now: build on known_head
let batch = await oldestAccepted(BATCH_MAX);                   // records submission.landing for each
if (batch.length === 0) return { kind: "idle" };
let chain = await ctx.repo.buildChain(head, batch.map(item));
while (!chain.ok) {
    const bad = batch[chain.failedItem];
    if (chain.failedPatch === 1) await recordVerdict(/* bad: REJECTED interaction, failure bundle_conflict */);
    else await requeueBaseMoved(bad, head);                    // spec 12.2 rule 3: a new check on the new base
    batch = batch.filter((s) => s !== bad);
    if (batch.length === 0) return chain.failedPatch === 1 ? { kind: "rejected", submission: bad.id } : { kind: "requeued", submission: bad.id };
    chain = await ctx.repo.buildChain(head, batch.map(item));
}
const commits = chain.commits, n = batch.length;
await ctx.repo.pushStaging(commits[n - 1]);
const gate = await run(commits[n - 1], expected(batch));
if (gate.class === "ACCEPTED") return fastForwardAndLand(batch, commits);   // Task 11 adds the last read before the move
const tip = await run(head, []);
if (tip.class !== "ACCEPTED") return stopAndAbort("base_fails", head);       // rule 6, as now
let lo = 0, hi = n, failing = gate;                            // prefix k = patches 1..k; prefix 0 passes, prefix n fails
while (hi - lo > 1) {                                          // rule 7: the first i where 1..i fails and 1..i-1 passes
    const mid = Math.floor((lo + hi) / 2);
    const r = await run(commits[mid - 1], expected(batch.slice(0, mid)));
    if (r.class === "ACCEPTED") lo = mid; else { hi = mid; failing = r; }   // a FAULT counts as a failure
}
const i = hi, suspect = batch[i - 1];
const repeat = await run(commits[i - 1], expected(batch.slice(0, i)));
if (repeat.class === "ACCEPTED") {                             // the two runs disagree: INCONCLUSIVE
    await recordFlake(commits[i - 1], failedIds(failing), batch);
    const extra = await run(commits[i - 1], expected(batch.slice(0, i)));
    if (extra.class === "ACCEPTED") { await abortAll(batch); return { kind: "inconclusive", submission: suspect.id }; }
    await recordUnstable(suspect, extra);                      // verdict INCONCLUSIVE, then stop blocked check_unstable
    await abortAll(without(batch, suspect));
    return { kind: "unstable", submission: suspect.id };
}
const aloneChain = await ctx.repo.buildChain(head, [item(suspect)]);         // rule 8
const alone = aloneChain.ok ? await run(aloneChain.commits[0], expected([suspect])) : null;
await recordVerdict(/* suspect: { ...repeat, class: "REJECTED", reason: repeat.class === "FAULT" ? "resource" : "interaction" } */,
    { countsAgainstAccount: alone !== null && alone.class !== "ACCEPTED" });
await abortAll(without(batch, suspect));                       // the others form the next batch
return { kind: "rejected", submission: suspect.id };
```

- `run(commit, expectedTests)` is `ctx.checker.checkCommit` with the regression check of the manifest at
  that commit (`Object.hasOwn`, as the `regression` function of `landPass` today). An exception of a run
  counts as a `FAULT`. Cost of one failure in a batch of 20: 1 gate run, 1 run of the tip, 5 search runs at
  most (run: for each batch size from 1 to 20 and each failing position, the search finds the right
  position with 5 runs at most), 1 repeat, 1 run alone, and 1 extra run after a disagreement.
- `fastForwardAndLand`: `fastForwardMain(commits[n - 1])`; on `not_fast_forward` abort all and return
  `requeued` (as now); else in one transaction `recordLanded` for each submission with its own commit, and
  `known_head` = the last commit.
- Ruling: a patch that also fails alone keeps the reason `interaction` (or `resource`); spec 12.2 rule 7
  gives that reason, and the field `countsAgainstAccount` carries rule 8.
- Ruling for the extra run: spec 7.4 asks for "one more run" and gives no tie rule. A pass gives the patch
  the benefit ("the flake counts against the test, not the patch"), and the next pass of the lander tries
  the batch again. A fail means that the check "stayed `INCONCLUSIVE`" (spec 8.3): the submission is
  `unstable` and the unit gets the stop `blocked` with `check_unstable`.
- `reconcile` needs no change: each commit of a landed batch has the trailers of a submission in `landing`
  with its own `Swarm-Patch`.

- [ ] **Step 1: Write the failing test** (add to `test/lander.test.ts`; make the Task 9 edits of the table)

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

it("marks the patch unstable and blocks its unit when the extra run fails again", async () => {
    const s = await acceptedSubmission(t, ann, writeMul);
    const flaky = scriptCommitRuns(ctx.checker, { 1: "fail", 4: "fail" }, "tests/base/add.test.mjs::add 2 3");
    expect(await landNext({ ...ctx, checker: flaky })).toEqual({ kind: "unstable", submission: s });
    expect(await submissionState(t, s)).toBe("unstable");
    expect(await latestVerdict(t, s)).toMatchObject({ class: "INCONCLUSIVE" });
    expect(await unitRow(t, "U-calc-0001")).toMatchObject({ stop: "blocked", stop_reason: "check_unstable" });
});

it("rejects with reason resource when the repeat of the failing case faults", async () => {
    const s = await acceptedSubmission(t, ann, writeMul);
    const bad = scriptCommitRuns(ctx.checker, { 1: "fail", 3: "fault" }, "tests/base/add.test.mjs::add 2 3");
    expect(await landNext({ ...ctx, checker: bad })).toEqual({ kind: "rejected", submission: s });
    expect(await latestVerdict(t, s)).toMatchObject({ class: "REJECTED", reason: "resource", counts_against_account: false });
    expect(await ctx.repo.headOfMain()).toBe(f.head);
});
```

In the batch of one, the calls are: 1 the gate, 2 the tip, 3 the repeat, 4 the extra run or the run alone
(no search run, because `n = 1`). Plan 1's test "rejects with reason resource when the regression run
faults only with the patch" stays as it is: its gate and repeat fault, the tip passes, and the run alone
faults, so the result is `rejected` with reason `resource`. Wrong builds. A batch of 1: the first test
lands 1 submission. A linear search from the start: 7 runs in the second test. No run of the tip, or no
repeat: 5 runs. A build that blames patch `i` with no repeat: the `INCONCLUSIVE` test gets `rejected`. A
build with no run alone: the bomb test gets `counts_against_account: false`. A build that blames the last
patch of a failed batch: the second test rejects `s[4]`. A build that stops on a `FAULT` of the repeat:
the last test gets `stopped`.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/lander.test.ts` — FAIL.
- [ ] **Step 3: Implement** the migration, the algorithm in `landPass`, the events and projections, the
  `recordVerdict` options, the helpers.
- [ ] **Step 4: Run** — `npx vitest run test/lander.test.ts test/e2e.test.ts && npm run typecheck` — all
  passed. Prove the wrong builds of the list.
- [ ] **Step 5: Commit**

```bash
git add migrations/012_lander.sql src/lander.ts src/events.ts src/ledger.ts src/verdicts.ts src/check/verdict.ts \
    test/helpers/ops.ts test/helpers/faults.ts test/lander.test.ts
git commit -m "feat: lander batches, ordered search, run alone, flakes, unstable"
```

---

### Task 10: Owner changes and reverts

Spec 8.1 (`suspect`), 12.3, 12.4, 12.6 (private project), 15 (detection of a direct push). **Changed:**
`unit.landed` already carries `{ submission, commit }`; `reconcile` keeps its strict rule, and a revert
that arrives by another path is recorded and also stops the lander.

**Files:**
- Create: `migrations/013_changes.sql`, `src/changes.ts`
- Modify: `src/lander.ts`, `src/events.ts`, `src/ledger.ts` (`changes` joins `PROJECTION_TABLES`),
  `src/holds.ts`, `src/errors.ts`, `test/helpers/repo.ts` (`commitToMain`, `makePatchAt`),
  `test/helpers/scenario.ts` (`ownerPatch`, `landChange`, `setPublic`)
- Test: `test/changes.test.ts`

**Interfaces:**
- Consumes: `staticGuard` (owner mode), `buildChain`, `makeRevertPatch`, `stopUnitTx`, `loadManifestAt`,
  `SUSPECT_S`.
- Produces:

```ts
// src/changes.ts
export type RevertReason = "harm" | "defect" | "other";
export function ownerChange(ctx: Ctx, accountId: string, input: { patchSha256: string; baseCommit: string; title: string }):
    Promise<{ change: string; pathClass: PathClass }>;
export function ownerRevert(ctx: Ctx, accountId: string, input: { unit: string; reason: RevertReason }): Promise<{ change: string }>;
export function confirmUnit(ctx: Ctx, accountId: string, unitId: string): Promise<void>;
// src/lander.ts: LandResult gains { kind: "change"; change: string; result: "landed" | "rejected"; commit?: string }
// src/errors.ts: DomainCode gains "public" | "guard" ("role" exists)
```

- Table `changes` (a projection): `id TEXT PRIMARY KEY`, `kind TEXT` (`owner`, `revert`), `account`,
  `patch_sha256`, `base_commit`, `title`, `reverts_unit TEXT`, `reason TEXT`, `path_class TEXT`, `state
  TEXT` (`accepted`, `landing`, `landed`, `rejected`), `commit TEXT`, `created_seq BIGINT`. Columns
  `units.landed_commit TEXT` (the projection of `unit.landed` sets it from `data.commit`) and
  `units.suspect_until TIMESTAMPTZ`.
- Events: `change.created` (data `{ kind, account, patchSha256, baseCommit, title, revertsUnit: string |
  null, reason: RevertReason | null, pathClass }`), `change.landing`, `change.landing_aborted`,
  `change.landed` (data `{ commit }`), `change.rejected` (data `{ reason: "does_not_apply" | "test_failed" |
  "resource"; failures: Failure[] }`), `unit.reverted` (data `{ change: string | null; commit: string }`),
  `unit.suspect` (data `{ revertedUnit: string; until: string }`), `unit.confirmed` (data `{ cause: "owner"
  | "time" }`).

**Decisions:**

- **`ownerChange`** (spec 12.3, 12.6). The account must have the role `owner`, else
  `DomainError("role")`. The manifest at the head of `main` must have `public = false`, else
  `DomainError("public")` (spec 12.6: in a public project the human-only actions are on a web page, stage
  2). The patch is in the store (`patch`). The title has 1 to 100 characters and no line break (`title`).
  `buildCommit(baseCommit, [patch])` must apply (`does_not_apply`). The guard runs in owner mode with the
  contents, as Task 2; a refusal gives `DomainError("guard", <code>)`. Then record `change.created`.
- An owner change gets no intake check. It gets the guard here and the regression gate in the lander.
  Ruling: spec 12.3 names the gate as the only check of an owner change.
- **`ownerRevert`** (spec 12.4). Role `owner` and a private project, as above. The unit must be `landed`
  or `suspect`, else `DomainError("state")`. The patch is `makeRevertPatch(units.landed_commit)`, stored in
  the patch store. Then record `change.created` with kind `revert`. Ruling: the revert names a unit, not a
  submission, because a unit lands exactly one submission while `parallel = 1`.
- **The lander queue** (spec 12.2 rule 1): in `landPass`, after `reconcile` and the stop check, and before a
  swarm batch, the lander takes the oldest `accepted` change of kind `revert`, else the oldest of kind
  `owner`. **A change is a batch of its own.** Ruling: a failed gate then blames that change with no
  search, and its commit has its own trailers. The lander records `change.landing`, builds a chain of one
  item on `known_head` (message `Owner change: <title>` or `Revert <unit id>: <title of the unit>`, and the
  trailers of the Global Constraints), pushes to staging, and runs the gate. On a pass: fast-forward,
  record `change.landed`, set `known_head`, and for a revert apply the effects below; return `{ kind:
  "change", change, result: "landed", commit }`. On a gate failure or fault: run the tip; a tip that is not
  `ACCEPTED` stops the lander (`base_fails`); else record `change.rejected` with reason `test_failed` (or
  `resource` for a fault), insert an inbox row of kind `verdict` for the owner account, and return `result:
  "rejected"`. A chain that does not apply gives `change.rejected` with reason `does_not_apply`.
- **The effects of a revert**, in the same transaction, with the project lock: record `unit.reverted`
  (status `reverted`, final); for each `landed` unit whose `deps` contain the reverted unit, record
  `unit.suspect` with `until = now + SUSPECT_S`; for each unit that is not landed, not reverted, and not
  withdrawn, whose `deps` contain the reverted unit, `stopUnitTx(... { kind: "blocked", reason:
  "dependency_reverted" })`, which cancels its live submissions (spec 8.1). Ruling: only direct dependents,
  as spec 12.4 says "in its `deps`".
- A `suspect` unit does not satisfy a dependency in `next` (its query asks for `d.status = 'landed'`).
  Ruling: its work can go away, so new work must not build on it until a human or the time limit confirms
  it.
- **`confirmUnit`**: role `owner`; the unit must be `suspect` (`state`); record `unit.confirmed` with cause
  `owner` (status `landed`). `closeDueHolds` records `unit.confirmed` with cause `time` for each `suspect`
  unit with `suspect_until < now`. Ruling: spec 8.1 asks for 14 days "with a passing regression gate";
  `main` only moves to a commit that passed the gate (spec 12.2 rule 5), so the time alone is the rule.
- **Reconcile** keeps the rule of plan 1's repair I2 and adds two cases. A commit is ours when its
  `Swarm-Submission` trailer names a submission in `landing` or `accepted` with the same `Swarm-Patch`
  (as now), or when its `Swarm-Change` trailer names a change in `landing` or `accepted` with the same
  `Swarm-Patch` (then record `change.landed` and, for a revert, the effects). Each other commit is foreign
  and stops the lander. In addition, a foreign commit with a `Swarm-Reverts: <unit id>` trailer applies the
  effects of a revert with `change: null` when that unit is `landed` or `suspect`. Ruling: spec 12.4 rule 5
  asks the lander to record a revert that reaches `main` by another path, and spec 15 asks it to stop on a
  direct push; a commit with no matching change is a direct push, so the lander does both. This replaces the
  first version's rule "a revert trailer does not stop the lander", which would let any writer of `main`
  bypass plan 1's strict reconcile.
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

it("reverts a unit: its work goes, a landed dependent is suspect, an open dependent is blocked, an independent unit is not changed", async () => {
    const u = await testCtx();
    const mul = opUnit(11, "mul", "(a, b) => a * b", ["2", "3"], "6");
    const sub = opUnit(12, "sub", "(a, b) => a - b", ["5", "3"], "2", { deps: ["U-calc-0011"] });
    const div = opUnit(13, "div", "(a, b) => a / b", ["8", "2"], "4", { deps: ["U-calc-0011"] });
    const pow = opUnit(14, "pow", "(a, b) => a ** b", ["2", "5"], "32");
    for (const o of [mul, sub, div, pow]) await postOp(u, o);
    await acceptedSubmission(u, u.ann, mul.edit);
    expect(await landNext(u.ctx)).toMatchObject({ kind: "landed" });
    await acceptedSubmission(u, u.bob, sub.edit);                            // sub is ready now
    expect(await landNext(u.ctx)).toMatchObject({ kind: "landed" });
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

it("records a revert that reaches main by another path, and stops the lander for the direct push", async () => {
    const u = await mulAndSubLanded();
    await commitToMain(u.f, async (dir) => {
        await rm(join(dir, "src/ops/mul.mjs"));
        await rm(join(dir, "tests/units/U-calc-0011"), { recursive: true });
    }, "Revert U-calc-0011\n\nSwarm-Reverts: U-calc-0011");
    expect(await landNext(u.ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    expect(await unitRow(u, "U-calc-0011")).toMatchObject({ status: "reverted" });
    expect(await unitRow(u, "U-calc-0012")).toMatchObject({ status: "suspect" });
    await u.drop();
});
```

Wrong builds. No priority for changes: the first test lands `s` first. A revert that does not run before
the swarm batch: `div` lands. No `suspect`: unit 12 stays `landed`. No stop for an open dependent: `sDiv`
lands. A reconcile that does not read `Swarm-Reverts`: unit 11 stays `landed` in the last test. A
reconcile that takes a revert trailer as ours: the lander does not stop.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/changes.test.ts` — FAIL, no module.
- [ ] **Step 3: Implement** the migration, `src/changes.ts`, the queue and the reconcile cases in the lander,
  the events and projections, the suspect sweep, the helpers.
- [ ] **Step 4: Run** — `npx vitest run test/changes.test.ts test/lander.test.ts && npm run typecheck` — all
  passed. Prove the wrong builds of the list.
- [ ] **Step 5: Commit**

```bash
git add migrations/013_changes.sql src/changes.ts src/lander.ts src/events.ts src/ledger.ts src/holds.ts \
    src/errors.ts test/helpers/repo.ts test/helpers/scenario.ts test/changes.test.ts
git commit -m "feat: owner changes and reverts through the lander, suspect units"
```

---

### Task 11: The landing rule at landing time, the last read of the stops, and the wait for a human

Spec 8.1 (the hold of a wait for a human), 8.3 (`stale`), 11.6 rule 3, 12.1, 12.2 rule 5. **Changed:**
migration number; the class comes from `verdicts.path_class`.

**Files:**
- Create: `migrations/014_waiting.sql`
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
  each unit of the batch and applies `landingRule` again, in one transaction with the project lock. If one
  submission no longer qualifies, the lander removes it and goes back to the build of the chain, with a new
  gate run. A stopped unit's submission is already `cancelled` (Task 5). A submission that now gets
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
git add migrations/014_waiting.sql src/lander.ts src/events.ts src/holds.ts test/landingRule.test.ts
git commit -m "feat: landing rule at landing time, last read of stops, wait for a human"
```

---

### Task 12: The owner tools on MCP

Spec 9.3 (credentials), 12.6, 14.2, 14.3 (a planner never reads contributor notes), 14.6. **Changed:** the
names of the code (`createMcp`, `toToolError`, the role check of `createAccount`, the `--owner` flag of
the CLI).

**Files:**
- Create: `src/mcp/owner.ts`, `src/queue.ts`, `test/helpers/owner.ts`
- Modify: `src/mcp/handler.ts` (`createMcp`), `src/http/app.ts`, `src/accounts.ts` (`ROLES`),
  `src/events.ts` (the role type of `account.created`), `src/cli.ts`, `test/helpers/ctx.ts` (a `planner`
  account)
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

- Route `PUT /v1/owner/patches`: body the patch bytes, `Authorization: Bearer <account token>`. No token or
  a wrong token gives 401; a token of an account that is not `owner` gives 403; over `maxPatchBytes` gives
  413. Reply `{ "patch_sha256": "<hex>" }`.
- `test/helpers/ctx.ts` adds `planner` (role `planner`) to `TestCtx`. `runCli` `account:create` gains
  `--planner` next to `--owner`.

**Decisions:**

- **Tools by role.** The factory of `createMcp` builds a server for each request and has the account in
  `rc.authInfo.extra.account` (the route `/mcp` puts the whole account, with its role, there). The factory
  registers the seven swarm tools for `contributor`, `PLANNER_TOOLS` for `planner`, and `PLANNER_TOOLS` and
  `HUMAN_TOOLS` for `owner` (`registerOwnerTools`). Ruling: the roles do not mix. An owner who wants to
  contribute uses a contributor account, so the two-party rule (12.6) has two identities to compare. Each
  function of `src/changes.ts` also checks the role itself (Task 10), so a missing tool is not the only
  guard. **NOT TRACED:** a tool list that differs by request with `createMcpHandler`; plan 1 showed only
  that the factory runs for each request.
- The tools. Each reply is one text item with the JSON of the reply, and errors go through `toToolError`.

| Tool | Input (zod) | Calls, and reply |
|---|---|---|
| `owner_post_units` | `units`: 1 to 20 objects, each the `unit.toml` keys in snake_case plus `bundle`: 0 to 20 `{ name, content }` (`content` is UTF-8 text, 65536 characters maximum) | `postUnit` for each unit, in order. Reply `{ results: ({ id, ok: true, expectedTests } \| { id, ok: false, error: <code> })[] }`. One refusal does not stop the others |
| `owner_update_unit` | `unit`, `changes` (the optional snake_case keys), `bundle?` | `updateUnit`. Reply `{ id, expectedTests }` |
| `owner_withdraw` | `unit` | `stopUnit(... { kind: "withdrawn" })`. Reply `{ unit, stop: "withdrawn" }` |
| `owner_stop_unit` | `unit`, `stop: "paused" \| "blocked"`, `reason?: "needs_decision" \| "missing_dependency"` (required for `blocked`) | `stopUnit`. Reply `{ unit, stop, reason }` |
| `owner_resume` | exactly one of `unit` and `part: "issue" \| "intake" \| "lander"` | `resumeUnit` or `resumePart`. Reply `{ resumed: <unit or part> }` |
| `owner_stop` | none | `stopPart(... "issue", "owner_stop")`. Reply `{ issue: "stopped" }` |
| `owner_queue_status` | none | `queueStatus`. Counts and typed fields only, 20 newest alerts |
| `owner_change` | `patch_sha256`, `base_commit`, `title` | `ownerChange`. Reply `{ change, pathClass }` |
| `owner_revert` | `unit`, `reason: "harm" \| "defect" \| "other"` | `ownerRevert`. Reply `{ change }` |
| `owner_confirm` | `unit` | `confirmUnit`. Reply `{ unit, status: "landed" }` |
| `owner_human_queue` | none | The 50 newest rows of `owner_queue`: `{ notes: { unit, account: <handle>, reason, note, createdAt }[] }` |

- Ruling: `owner_stop_unit` is not in the list of spec 14.2. Stage 1 has no other way to start `paused`, or
  `blocked` with `needs_decision` or `missing_dependency`, and a stop that nothing can start cannot be
  tested or used.
- Ruling: bundle files go inline as text, because a bundle is a small set of test files that the planner
  wrote; the patch of an owner change goes by HTTPS (spec 6: "a model must not write a large patch as a
  tool argument").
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
    const r = await callRaw(await connect(server.url, planner.token), "owner_revert", { unit: "U-calc-0001", reason: "defect" });
    expect(r.isError).toBe(true);
    await expect(ownerRevert(ctx, planner.id, { unit: "U-calc-0001", reason: "defect" })).rejects.toMatchObject({ code: "role" });
});

it("gives the queue status with counts and typed fields only, and the notes only to an owner", async () => {
    await postFixtureUnits();
    const n = await takeUnit(t, bob);
    await release(ctx, n.lease.token, { reason: "other", note: "SECRET-NOTE" });
    const q = await call(await connect(server.url, planner.token), "owner_queue_status", {});
    expect(JSON.stringify(q)).not.toContain("SECRET-NOTE");
    expect(q).toMatchObject({ units: { ready: 3 }, parts: { issue: { stopped: false }, intake: { stopped: false }, lander: { stopped: false } } });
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

Wrong builds. One tool list for all roles: the first test fails. A queue status that returns rows of
`owner_queue`: the note appears. A route with no role check: the planner gets 200. A `ROLES` list with no
`planner`: `testCtx` cannot make the account.

- [ ] **Step 2: Run it and see it fail** — `npx vitest run test/owner.test.ts` — FAIL.
- [ ] **Step 3: Implement** the role, the tools, `queueStatus`, the route, the CLI flag, the helpers.
- [ ] **Step 4: Run** — `npx vitest run test/owner.test.ts test/mcp.test.ts test/accounts.test.ts && npm run typecheck` — all passed. Prove the first three wrong builds.
- [ ] **Step 5: Commit**

```bash
git add src/mcp/owner.ts src/queue.ts src/mcp/handler.ts src/http/app.ts src/accounts.ts src/events.ts src/cli.ts \
    test/helpers/owner.ts test/helpers/ctx.ts test/owner.test.ts
git commit -m "feat: planner and owner tools on MCP, owner patch upload"
```

---

### Task 13: Exit tests 1 to 6, end to end

Spec 17, stage 1, exit tests 1 to 6. **Changed:** the work tree of `followSteps` is `<dir>/<unit id>`, and
the lease file is the JSON of the `lease` of the `swarm_next` reply.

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
  `execFile` (cwd: the repository root, time limit 60 s) and parses the last line of standard output
  (run: a `tsx` child process with arguments prints its JSON). `agentProcess.ts` does `connect`,
  `swarm_join`, `swarm_next`, `followSteps(n, EDITS[edit])`, `swarm_submit`, and prints one JSON line.
  **NOT TRACED:** the MCP client inside the child process.
- `followSteps` writes `.swarm/lease.json` with `JSON.stringify(n.lease)`, so the file has `id` and `token`
  (read in `test/helpers/e2e.ts`). Its work tree is `<dir>/<unit id>` after the change of step line 1
  (`workTreeSteps` takes `unitId`). **NOT TRACED:** that change was not in the tree at commit `90dad10`
  (step line 1 still clones into `work`); the coordinator reports it as in progress. The test of exit 5
  uses `join(w.dir, n1.unit.id, ".swarm/lease.json")`.

**Decisions:**
- Each test starts its own hub (`startHub`) and closes it. `startHub` uses `testCtx`, so the checks run in
  `none` mode. The tests call `workerTick`, `drain`, or `landNext` by hand, as plan 1.
- Exit test 1 asks for "an agent on a second machine in quick mode". On the local backends, a second OS
  process on the same machine is sufficient: it talks to the hub only over HTTP and MCP, as a remote agent
  does, and it clones the repository from its URL. Plan 1's two live runs with real Claude CLI agents (one
  agent; then four agents on seven units) used the same path.
- A case that must prove that no project code ran submits bytes made by `makePatch` (`submitBytes`), not
  `workOn`, because `workOn` runs the local check of the agent (step line 6), which runs project code.
- Each test names its twin in its title.

- [ ] **Step 1: Write the tests** in `test/exit1to6.test.ts`

```ts
const joinArgs = { capabilities: joinInput.capabilities, client_name: "test-cli", model_name: "test-model" };
const MUL = "tests/units/U-calc-0001/mul.test.mjs::mul 2 3";
const unitRowOf = (html: string, id: string) => html.match(new RegExp(`<tr data-unit="${id}" data-status="([a-z]+)">`))?.[1];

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
    expect(await board()).toContain(`<tr data-submission="${agent.submission}" data-state="queued" data-verdict="none">`);
    expect(await workerTick(ctx)).toMatchObject({ intake: "checked", lander: "landed" });
    const head = await ctx.repo.headOfMain();
    expect((await ctx.repo.trailersSince(f.head)).map((c) => c.trailers["Swarm-Submission"])).toEqual([agent.submission]);
    expect((await ctx.repo.diffPaths(f.head, head)).map((p) => p.path).sort()).toEqual(["src/ops/mul.mjs", "tests/units/U-calc-0001/mul.test.mjs"]);
    expect(await board()).toContain(`<tr data-submission="${agent.submission}" data-state="landed" data-verdict="ACCEPTED">`);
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
    const file = JSON.parse(await readFile(join(w.dir, n1.unit.id, ".swarm/lease.json"), "utf8"));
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
| 1 | The lander lands the patch without its bundle, or lands the bundles of open units | the `diffPaths` line, or the `readFile` lines of the twin |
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

### Task 14: Exit tests 7 to 12, end to end

Spec 17, stage 1, exit tests 7 to 12. **Changed:** exit 11 expects `idle` from the intake (no `cancelled`
kind); exit 8(d) submits bytes; exit 12 also runs in the `docker` mode.

**Files:**
- Create: `test/exit7to12.test.ts`
- Modify: `test/checker.sandbox.test.ts` (one test for exit 12 in the `docker` mode)
- Test: `test/exit7to12.test.ts`, `test/checker.sandbox.test.ts`

**Decisions:**
- Exit test 8 needs several accepted submissions before the lander runs, so it calls `drain` and then
  `landNext`, not `workerTick`. The submissions still come through MCP (`workOn` or `submitBytes`).
- A test that needs a fault or a flake puts a wrapper on `hub.t.ctx.checker` for the time of the step and
  then puts the real checker back. The server uses the same `ctx` object, so the wrapper reaches it.
- Exit test 8(d) needs a short time limit of the check. An owner change sets `timeout_s = 5` in
  `swarm/project.toml`, and the check of the submission reads the manifest at its base (spec 12.3: the hub
  reads the manifest again). The hanging patch goes through `submitBytes`, because the local check of
  `workOn` would hang on the agent side.
- Exit test 8(f) "fails 10 minutes later": the checker uses the real clock of the machine, so the test uses
  a trigger file outside the tree in place of the clock (as Task 9).
- Exit test 12 uses the fixture form of the patch of evidence 3: the code detects the check (by the
  variable `SWARM_NONCE`, which the harness passes to its child processes) and changes what the check sees.
  It gives a wrong answer outside the check (run in `none` mode: under the check both tests pass and the
  hashes of the judge files stay equal; outside, `calc mul 2 3` prints `5`). The `docker` mode passes
  `SWARM_NONCE` into the container with `-e` (read in `runInDocker`), so the same patch passes there too;
  one test in `test/checker.sandbox.test.ts` shows it. **NOT TRACED:** that docker-mode run; the author
  did not run the forged patch in a container.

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
        hub.t.ctx.hooks = { beforeGrant: async () => { calls += 1; await new Promise((r) => setTimeout(r, 200)); } };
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
| 7 | No project lock, or only a row lock on the unit | two grants for `lib/` and `lib/net/` |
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
- [ ] **Step 3: Check that the tests can fail.** For exit tests 11 and 12, make the wrong build of the table
  for one run (remove the last read of the stops in the lander; make `landingRule` always return `land`),
  run the test, see it fail, and undo the change. Write the two outputs in the task report.
- [ ] **Step 4: Run all tests** — `npm test && npm run typecheck` — all passed.
- [ ] **Step 5: Commit**

```bash
git add test/exit7to12.test.ts test/checker.sandbox.test.ts
git commit -m "test: stage 1 exit tests 7 to 12 on the local backends"
```

---

## Rulings

Places where the design is silent or contradicts itself, with the decision of this plan. Each one is also
in the task that applies it. Rulings 20 to 25 are new in this revision.

1. The posting-time run is synchronous in `postUnit`, because the refusal is then the reply of the post
   (Task 3).
2. `expected_tests` are the tests that the posting run reports under the bundle directory of the unit
   (Task 3).
3. A unit with `expect_on_base = fail` needs a bundle (Task 3).
4. A blocked stop ends only by `owner_resume` in stage 1; a stopped unit has status `ready` (Task 5).
5. `owner_stop_unit` is an extra planner tool, because stage 1 has no automatic cause of `paused`
   (Tasks 5, 12).
6. The repair window belongs to the author account, in each session; spec 8.3 and 9.1 disagree here
   (Task 6).
7. A late submission is also refused when the unit is held or when another held unit overlaps its scope
   (Task 6).
8. The fault-rule run on the base is the base alone; each class other than `ACCEPTED` blames the checker
   (Task 7). A `FAULT` of the check-time base run counts as a fault of the submission (Task 7).
9. `INCONCLUSIVE` comes only from the lander in stage 1. The extra run decides: a pass is a flake, a fail
   is `unstable` (Task 9).
10. (Replaced by ruling 22.)
11. A rejection after the run alone keeps the reason `interaction` (or `resource`); `countsAgainstAccount`
    carries rule 8 (Task 9).
12. An owner change gets the guard in owner mode and the gate, no intake check, and lands alone (Task 10).
13. A revert names a unit; only direct dependents are suspect or blocked; a suspect unit does not satisfy a
    dependency; 14 days in `suspect` return the unit to `landed` (Task 10).
14. (Replaced by ruling 23.)
15. In a public project in stage 1, no swarm patch lands; a contained path counts as native until the
    escape check exists; an accepted patch waits for a human and becomes `stale` after 72 hours (Task 11).
16. The roles contributor, planner, and owner do not mix (Task 12).
17. Forbidden names match any segment of a path; file types are case-sensitive suffixes (Task 1).
18. In `none` mode the tool chain is compared by `lstat`, not by a hash (Task 4).
19. The lander resume sets `known_head` to the head of `main` (Task 5).
20. In `docker` mode the tool chain is the image: the checker runs the image by the id that it resolved,
    and compares the id of the tag after the run (Task 4).
21. The repair window opens inside `recordVerdict`, the only path for a verdict, so each rejection of the
    intake and of the lander opens it (Task 6).
22. A `FAULT` in a run of a lander batch (after the tip passed) counts as a failure of that run; a blamed
    patch whose repeat faulted gets reason `resource`. This extends plan 1's repair I4 and removes the stop
    cause `checker_fault` (Task 9).
23. A commit with a `Swarm-Reverts` trailer and no matching change is recorded as a revert and also stops
    the lander as a foreign commit, which keeps plan 1's strict reconcile (Task 10).
24. The class of a submission is the `path_class` of its newest `ACCEPTED` verdict; no column on
    `submissions` (Tasks 2, 11).
25. The verdict `REJECTED` `resource` of the fault rule follows a new `submission.checking`, so the ledger
    keeps the rule "a verdict follows a claim" (Task 7). A lander pass with a broken input rejects each
    broken submission and returns with no build, as plan 1's test expects (Task 9).

## What plan 3 starts from

- The checker of plan 1 runs each check in a Docker container on the hub machine. Plan 3 adds the GitHub
  Actions checker with the procedure of 11.2 (trusted start, inputs as data, no network, an unprivileged
  user) behind the same `CheckerBackend`, with the same evidence rule of Task 4.
- The posting-time run is synchronous. Plan 3 measures a GitHub run and moves `checkOnBase` to the worker
  if one tool call cannot wait for it.
- The exit tests of this plan run again on the GitHub backends, with a real second machine for exit test 1.
- The human-only actions of a public project (the passkey page), the review lane, the daily allowance, race
  units, and the automatic pause are stage 2.
