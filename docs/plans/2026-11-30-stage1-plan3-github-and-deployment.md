# Swarm Core, Stage 1, Plan 3: GitHub and Deployment — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The hub lands patches on a real GitHub repository, and it runs on one small cloud server with a
public HTTPS address. Contributors on other computers connect their agent CLI to it through MCP. At the
end, real Claude CLI agents on the operator's computer take units from the deployed hub and land them on
`26medias/swarm-core-fixture`. This plan also closes the open items of the final review of plan 2.

**Architecture:** The same hub process as plan 2. The repository backend `LocalGitRepository` gets a
remote mode: it clones, fetches, and pushes over SSH with a deploy key, with a time limit on each network
command. Contributors clone the public HTTPS address of the repository. The checker does not change: each
check runs in a Docker container on the hub server. On the server, systemd runs the hub as the system user
`swarm`. This user has no login, and its `docker` group gives it root rights on the server. The checks run
with the uid of this user, not as root. One `docker compose` file runs PostgreSQL 17 and Caddy. Caddy holds the TLS certificate and
forwards to the hub on `127.0.0.1:8787`. A separate 10 GB disk holds the data directory and the temporary
directory of the hub (the hard disk quota).

**Tech Stack:** The same as plan 2 (Node 24, TypeScript 7.0, vitest 5.1, PostgreSQL 17, `pg` 8.23, Hono
4.13, `@modelcontextprotocol/server` 2.4, zod 4.6, smol-toml 1.9, tsx 4.23, Git 2.43, Docker with
`node:24-slim`). New outside the repository: OpenSSH client, Caddy `2.10.2` (image), Google Compute Engine
(`e2-small`, Ubuntu 24.04 LTS), GitHub deploy keys. No new npm dependency.

**Spec:** `docs/specs/2026-11-29-swarm-core-design.md`. This plan implements: section 15 (the repository
backend on GitHub, and the rule "no direct push to the main branch" that the operator keeps), 12.2 rules 2
and 5 with a network push, section 17 stage 1 "Infrastructure" and exit test 1 on a second machine, and the
open items of the plan 2 review. Executors read the spec sections that a task names. The spec is the
authority. Each place where this plan does less than the spec is in "Not in this plan" or in "Decisions".

**Deviations from the spec (each needs the operator's agreement):**

1. The GitHub Actions checker of spec 15 and 17 moves to plan 4 (Decision 1). Stage 1 is not complete
   without it.
2. A deploy key in place of the GitHub App of spec 15 (Decision 2).
3. systemd runs the hub; the compose file runs only PostgreSQL and Caddy. Spec 18 says "One `docker
   compose` file runs a hub" (Decision 5).
4. **Branch protection on `main`.** Spec 15 says: "In stage 1 the repository is in the operator's own
   account **[operator]**, with no branch rule." Task 8 Step 0b adds a classic protection rule with
   `enforce_admins: true`, `allow_force_pushes: false`, and `allow_deletions: false`. Cost: the owner also
   cannot force-push `main` to recover it; the owner must first remove the rule (Decision 7). If the
   operator does not agree, skip Step 0b. The hub still detects a `main` that moves back (Task 6).

**Base:** branch `plan2-the-rules` at `99ab5b1` (578 tests in 28 files, type check clean, read in
`.superpowers/sdd/2026-11-29-stage1-plan2-the-rules/progress.md`). Create the branch
`plan3-github-and-deployment` from it. Each `path:line` in this plan is a line of `99ab5b1`.

**Gate 2:** a reviewer ran the claims of this plan against `99ab5b1` (`.superpowers/sdd/gate2-plan3.md`,
runs R1 to R18). This revision applies its 3 MAJOR repairs (M1 in Task 5, M2 in Task 6, M3 in Task 5) and
its 21 MINOR repairs. The one part of a MINOR repair that is not applied says why in its place (m3, the
stop after 3 push errors, Task 6). The recheck (`.superpowers/sdd/gate2-plan3-recheck.md`, runs Q1 to Q7)
found N1, N2 (MAJOR), and N3; this revision applies them in Tasks 4, 5, and 6.

**Runs for this plan (2026-11-30, on the operator's computer, read-only):**

- A fake `ssh` program over a local bare repository (scratch directory): Git 2.43 calls it with
  `... fake git-receive-pack '<path>'` as the last argument, and with `-o SendEnv=GIT_PROTOCOL` for
  `git-upload-pack` (the program name `ssh` selects the OpenSSH variant). A push that hangs AFTER
  `git-receive-pack` ends updates the remote branch, and the client waits for the `ssh` process. A Node
  `spawn(..., { detached: true })` and `process.kill(-pid, "SIGKILL")` after 2000 ms ends the push in 2018
  to 2029 ms and leaves no child process. With the hang BEFORE `git-receive-pack`, the remote branch does
  not change.
- `git merge-base --is-ancestor --end-of-options A B`: exit 0 (ancestor), 1 (not an ancestor), 128 (unknown
  commit). `git cat-file -e <c>^{commit}`: exit 128 for an unknown commit. `git update-ref
  refs/remotes/origin/main <c>` moves the remote-tracking reference.
- `git ls-remote` of the fixture repository: 0.23 to 0.27 s over HTTPS, 0.65 to 0.70 s over SSH (3 runs
  each).
- `gh api repos/26medias/swarm-core-fixture`: public, owner type `User`, default branch `main`, one commit
  (`f96d558`, "Initial commit", only `README.md`). `.../rulesets` → `[]`. `.../branches/main/protection` →
  HTTP 404 "Branch not protected" (not a plan error, so classic branch protection is available).
  `.../keys` → `[]`.
- `gh api meta`: the SSH host keys of GitHub (copied into `deploy/github_known_hosts`, Task 9). The
  Ed25519 fingerprint is `SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU`.
- `gcloud config list`: account authenticated, project `qs-trading`, region `us-east1`, zone `us-east1-b`.
  `gcloud compute firewall-rules list` in `qs-trading`: the tag `http-server` also opens tcp:3200, tcp:3300,
  and udp:5432. `gcloud compute images describe-from-family ubuntu-2404-lts-amd64 --project
  ubuntu-os-cloud` → `ubuntu-2404-noble-amd64-v20261125`. `gcloud compute machine-types describe e2-small`
  → 2 shared vCPU, 2048 MB.
- `node --import tsx src/cli.ts` (one process, no `tsx` parent) → `error: DATABASE_URL is required`.
- `docker manifest inspect caddy:2.10.2` and `postgres:17` → found. `curl -I` of
  `https://nodejs.org/dist/v24.10.0/node-v24.10.0-linux-x64.tar.xz` → HTTP 200 (this computer runs
  `v24.10.0`).
- `34-130-16-203.sslip.io` resolves to `34.130.16.203`. `sslip.io` is not in the Public Suffix List, and
  the nip.io page says that Let's Encrypt raised its limit for the domain to 250,000 certificates.

Documents read (✓): GitHub deploy keys ("grants access to a single repository", "don't have an expiry
date", "You can't reuse a deploy key for multiple repositories", write access is optional); `gh repo
deploy-key add --help` (a key that `gh` adds is removed when the `gh` token is de-authorized); Caddy
`reverse_proxy` (a response with `Content-Type: text/event-stream` is flushed at once); Cloudflare Quick
Tunnels ("do not support Server-Sent Events", "for testing and development", 200 in-flight requests);
Google Cloud free tier (one `e2-micro` in `us-west1`, `us-central1`, or `us-east1`, 30 GB standard disk);
gcloud-compute.com (e2-small `$0.0168`/hour, `$12.23`/month in `us-east1`, data of 2026-11-29); the Google
announcement of `$0.005`/hour for an in-use external IPv4 address of a standard VM.

## The four plans of stage 1

| Plan | Result |
|---|---|
| 1. Walking skeleton (built) | The full loop on one machine, with a local repository and a local checker in Docker |
| 2. The rules (built, reviewed, repaired) | Guard, path classes, rule 11.4, evidence, faults, repair, stops, owner changes, reverts, batches, owner tools, the 12 exit tests on the local backends |
| **3. GitHub and deployment (this plan)** | The repository backend on GitHub, the hub on a cloud server with HTTPS, the open items of the plan 2 review, a live test from a second machine |
| 4. The GitHub Actions checker | The checker backend of spec 15 and 11.2 on GitHub Actions, with a GitHub App. Stage 1 is not complete without it |

## Not in this plan

Each item below is out of this plan. The first two are required by the spec for stage 1. They go to plan 4.

1. **The GitHub Actions checker backend** (spec 15, 11.2 step 1, section 17 stage 1). REQUIRED for stage
   1. Plan 4. Until then, each check runs in a Docker container on the hub server
   (`src/check/localChecker.ts:364-371`: `--network none`, `--cap-drop ALL`, `--read-only`, no mount other
   than `/work` and `/verdict`). The deploy key is a file on the same server. It is not mounted into a check
   container, and a check has no network. A container escape can read it. This is an accepted risk of the
   private stage 1 with trusted contributors, until plan 4 moves the checks off the hub server.
2. **The GitHub App** (spec 15, "GitHub, through a GitHub App of the owner"). REQUIRED by the spec for the
   API operations. Plan 3 uses only Git operations (fetch, push), and a deploy key covers them (Decision 2).
   Plan 4 needs the API (`workflow_dispatch`), and adds the App then.
3. A status on the staging commit. Spec 15: "Stage 1 has no branch rule and does not need it."
4. The JSON API for the launcher. The launcher is stage 2 (section 17, stage 2 contents).
5. `swarm_context` by reference ("a related landed unit"). The tool reads each file of the repository by
   its path at the base commit of the lease (`src/mcp/handler.ts:147`). This covers `swarm/bible/` and
   `swarm/decisions/`. No exit test needs a lookup by unit.
6. The other exit tests on GitHub. They test the logic of the hub, which the backend does not change. The
   backend contract tests (Task 5) run on a local bare repository, on SSH to a local repository, and (opt-in)
   on GitHub. Exit test 1 runs on GitHub with a second machine in Task 10.
7. Swarm core as its own first project (spec 17). This comes after stage 1 passes, with plan 4.
8. Database backups, mail alerts, monitoring, and an automatic deployment. The spec says: "The hub is
   deployed by hand, never automatically from the main branch."
9. Rootless Docker or a gVisor runtime for the checks on the hub server.
10. A move of `checkOnBase` to the worker (plan 2, "What plan 3 starts from"). The posting-time run stays a
    local Docker run, as fast as in plan 2.
11. The move of the repository to an organization. The spec puts this decision before stage 2.
12. A custom domain and IPv6. The operator can add a domain later (Task 9 says how).

## What plan 3 starts from

Read at `99ab5b1`:

- `RepositoryBackend` (`src/git/repository.ts:14-26`) has one implementation, `LocalGitRepository`
  (`src/git/localRepo.ts:73`). All Git work of one instance goes through one queue (`enqueue`, `:84-88`).
  `headOfMain` (`:131-136`) and `trailersSince` (`:324-346`) fetch from the remote at each call.
  `cloneUrl` returns the bare path (`:127-129`). `pushStaging` force-pushes `refs/heads/swarm-staging`
  (`:303-309`). `fastForwardMain` pushes `<commit>:refs/heads/main` with `--porcelain` and returns
  `not_fast_forward` for `[rejected]` (`:311-322`). `runGit` uses `execFile` with no time limit (`:35-50`).
- The last read, the push, and the record of `landed` are one transaction with the project lock first
  (`src/lander.ts:527-554`, repair I1). A push that hangs holds the project lock, and each desk call waits
  (review recheck N1). `landChange` pushes outside a transaction (`src/lander.ts:716`).
- `reconcile` (`src/lander.ts:130-184`) reads `known_head..main`. A commit with no trailer of ours stops the
  lander with `foreign_commit` and alerts. A `main` that moves BACK (a force push to an older commit) gives
  an empty range, and the hub does not see it.
- `next` takes the project lock (`src/desk.ts:500-501`) and then calls `headOfMain` (`src/desk.ts:537`). With
  a remote, that is a network fetch under the project lock.
- The work-tree steps put `repositoryUrl` into a shell line with no quotes (`src/mcp/steps.ts:39`), and the
  desk takes it from `cloneUrl()` (`src/desk.ts:409`).
- `serve` binds `127.0.0.1` (`src/cli.ts:61`). The check directories are under `os.tmpdir()`
  (`src/check/localChecker.ts:493`). The README says that a hard quota is a decision of the deployment.
- `postUnit` (`src/units.ts:233`) and `updateUnit` (`src/units.ts:339`) do not read the role of the actor.
  Only the tool list guards them (`src/mcp/owner.ts:136`, `src/mcp/handler.ts:91-94`). The CLI posts with
  the actor `owner-cli` (`src/cli.ts:20`, `:120`), which is not an account id.
- `resumePart("lander")` does not take the lander lock (`src/stops.ts:176-205`).
- `watchedFileUnchanged` reads the file with no limit when its identity did not change
  (`src/check/localChecker.ts:651-659`, review recheck N3).
- 10 wrong builds of the plan 2 review are GREEN (no test fails): 33, 20, 21, 31, 41, 15, 12, 66, 43, 62
  (`review-final.md`, table "Wrong builds"). Exit tests 3, 8f, 9, and 11 do less than section 17 (review
  finding M7).

## Global Constraints

All Global Constraints of plan 2 stay binding (plan 2, section "Global Constraints"): 4 spaces, no tabs;
ESM and `strict`; the ledger is append-only and holds no secret; each state change through `record()`;
one time source; errors of the domain are `DomainError`; idempotent calls; each verdict through
`recordVerdict`; full 40-character commit ids with `assertCommit` and `--end-of-options`; `lockProject` as
the first statement of each transaction that can record a verdict, a stop, or a hold; no check inside an
open transaction; stage explicit paths, never `git add -A`; never force-push `main`; programs through
`execFile` or `spawn` with an argument list; a real PostgreSQL 17 for each test; each guarding test is
proven by a wrong build that the implementer runs one time and writes into the task report.

New in this plan:

- **No credential in the ledger, in a log line, in an error message, in a URL, in an MCP reply, or in a
  test snapshot.** The hub knows the deploy key only as a file path. A secret scan uses the secret lines
  of the key file: lines 3 to n-1 of an OpenSSH private key file. Line 2 is a constant header, the same
  for each ed25519 key without a passphrase (gate 2 run R8), so it is not a marker. The scan gives the
  lines to `grep -F -f <file>` and never puts a key line on a command line or into SQL (Tasks 8, 9, 10).
- **Each network Git command has a time limit.** It runs in its own process group, and the hub kills the
  group with SIGKILL when the time passes (run: no child process stays). The limits are in
  `src/limits.ts` (Task 4). A killed fetch or clone can leave a lock file or a partial clone (gate 2 runs
  R3, R4, R5), so the backend removes stale lock files before each fetch, and removes a partial clone
  before each clone. It never removes a clone while the hub runs, because a check can still use a commit
  that the hub built in it (Task 5, gate 2 recheck N2).
- **A Git task never waits for a database lock** (review N2). No file in `src/git/` imports a module that
  opens a transaction or a database client. A test enforces this (Task 6).
- **Under the project lock, the only Git calls are:** the push to `main` in `lastReadAndPush` (the call
  settles at `MAIN_PUSH_MS` at the latest, also when other tasks are in the queue, Task 5), and the fetch
  of `stopPart("lander")` and `resumePart("lander")` (only when the fetch cache is old). `next` reads the
  head of `main` and the manifest at that head before its transaction, and the manifest of a commit is
  cached (Task 6). A `next` that returns an own lease reads the manifest of the lease base under the lock;
  this is a Git call only when the cache is cold (after a restart).
- **The normal test suite never uses the network.** Each test that uses GitHub is in `test/github.test.ts`
  and runs only with `SWARM_GITHUB_TEST=1`. It uses a branch `swarm-test/<random>` as its main branch,
  never `main`, and deletes the branch at the end.
- **The opt-in tests and the live test never push to `main` of the fixture repository by hand.** Only the
  hub pushes to `main`, after the one-time setup commit of Task 8.
- **Each path that goes into `GIT_SSH_COMMAND` matches `^/[A-Za-z0-9/._-]+$`** (an absolute path, so it
  cannot start with `-`). Git runs that variable with a shell. The backend throws for another path (Task 4).
- **A command in this plan that creates a cloud resource, or that writes to GitHub, is run by the
  operator or with the operator's approval.** The task marks each one with **(operator)**.
- Migrations: this plan adds none.

## Review Focus

The five failure modes that are most probable to hurt a user of this plan. Each one has a test.

1. **A landing that is lost, doubled, or blamed on a patch when a push to GitHub hangs.** A push that
   succeeds on the server and times out on the client must end as `landed` in the next pass, and no patch
   gets a rejection. (Task 6, "a push to main that hangs after the server accepted it ends as landed in the
   next pass"; "a push that hangs before the server ... lands in the next pass".)
2. **A credential that leaks** into the ledger, a log line, an error, or the work-tree steps. (Task 4, the
   SSH options test; Task 7, the configuration tests; Task 8, the key marker test; Task 10, the journal and
   ledger scan.)
3. **The desk blocked by the network.** A `swarm_next` during a hanging push must return in less than
   `MAIN_PUSH_MS` plus 1500 ms. `next` must not hold the project lock while it reads the head or the
   manifest, and it must not wait for a busy Git queue. The push must settle at its deadline also when
   other tasks are in the queue. (Task 5, the deadline test; Task 6.)
4. **`main` moves without the hub, and the hub does not see it.** A commit with no trailer, and a `main`
   that moves back, must stop the lander with an alert. An own push with an old fetch cache must not stop
   it. (Task 6.)
5. **A deployment that exposes more than the hub.** Only ports 80 and 443 are open. The hub port 8787 and
   PostgreSQL listen on `127.0.0.1`. The checks run in Docker, never with `SWARM_CHECK_SANDBOX=none` on a
   public address. (Task 7, "refuses the sandbox mode none with a public hub address"; Task 9, the probes.)

## Test conventions and helpers

The conventions of plans 1 and 2 stay. New helpers:

| Helper | File | Task | Signature and behavior |
|---|---|---|---|
| `beforeCommitRun` | `test/helpers/faults.ts` | 2 | `(inner: CheckerBackend, n: number, fn: () => Promise<unknown>): CheckerBackend`. Before the `n`-th `checkCommit` call (from 1), it awaits `fn` one time. Then it delegates |
| `afterCommitRun` | `test/helpers/faults.ts` | 3 | `(inner, n, fn)`. After the `n`-th `checkCommit` call returns, it awaits `fn` one time, then returns the result |
| `commitBarrier` | `test/helpers/faults.ts` | 3 | `(inner, n): CheckerBackend`. The first `n` `checkCommit` calls wait until `n` calls arrived. Then all delegate |
| `projectLockHolders` | `test/helpers/scenario.ts` | 6 | `(t): Promise<number>`. As `projectLockWaiters`, with `granted` in place of `NOT granted` |
| `fakeSsh` | `test/helpers/fakeSsh.ts` | 4 | `(): Promise<FakeSsh>`. See Task 4 |
| `keySecretLines` | `test/helpers/fakeSsh.ts` | 8 | `(keyFile: string): Promise<string[]>`. Lines 3 to n-1 of an OpenSSH private key file (the lines between the constant header line 2 and the END line), each with 20 characters or more |
| `remoteOver` | `test/helpers/fakeSsh.ts` | 5 | `(t: TestCtx, fake: FakeSsh, options?: Partial<RemoteOptions>): LocalGitRepository`. A remote-mode backend for `ssh://fake<t.f.barePath>` with `publicUrl: "https://example.invalid/calc.git"`, `ssh` from the fake, a new scratch directory, and `fetchIntervalMs: 0`; `options` override these. It sets `t.ctx.repo` and `t.ctx.checker = new LocalProcessChecker(repo, { sandbox: "none" })`, and returns the backend |

## Edits to plan 2 tests

| # | Test file | Test | Task | Edit |
|---|---|---|---|---|
| 1 | `test/exit1to6.test.ts` | "exit 3: ..." | 3 | Add the `materialize` spy of Task 3. Keep the marker assertions |
| 2 | `test/exit7to12.test.ts` | "exit 8f: ..." | 3 | Replace the bomb file by the clock of Task 3 |
| 3 | `test/exit7to12.test.ts` | "exit 9: ..." | 3 | Post the two units with two concurrent `owner_post_units` calls behind `commitBarrier(real, 2)` |
| 4 | `test/exit7to12.test.ts` | "exit 11: ..." | 3 | Add the third window (after the gate run, before the push) of Task 3; the twin expects `U-calc-0013` |
| 5 | `test/helpers/faults.ts` | `wrapRepo` | 5 | Add the line `isOnMain: (commit) => repo.isOnMain(commit),` |

No other plan 1 or plan 2 test changes. If a task breaks another test, stop and report it.

---

### Task 1: Three small repairs from the plan 2 review

Review notes: "`postUnit` and `updateUnit` do not check the role" (review-final.md, open notes), N3
(review-final-recheck.md), and "`resumePart("lander")` does not take the lander lock" (progress.md, open
for plan 3).

**Files:**
- Modify: `src/units.ts`, `src/cli.ts`, `src/check/localChecker.ts`, `src/stops.ts`, `src/lander.ts`
  (export the lock key), `src/errors.ts`
- Test: `test/units.test.ts`, `test/checker.test.ts`, `test/stops.test.ts` (add tests)

**Interfaces:**

```ts
// src/units.ts
/** The actor of the hub CLI. The CLI runs on the hub machine with the database URL, so it acts as the owner. */
export const OWNER_CLI_ACTOR = "owner-cli";
// postUnit and updateUnit: the FIRST statement is `await requirePlanner(ctx, actor)`.
// requirePlanner: OWNER_CLI_ACTOR passes. Else SELECT role FROM accounts WHERE id = $1;
// a role other than "planner" or "owner", or no row, gives DomainError("role").

// src/check/localChecker.ts
export interface FileSnapshot { hash: string; size: bigint; ino: bigint; ctimeNs: bigint }  // now exported (:608-613)
/** `maxBytes`: when the file has more bytes than this, it returns null (a changed file) and stops the read. */
export async function snapshotFile(file: string, maxBytes?: bigint): Promise<FileSnapshot | null>;
/** Now exported. `snapshot` is a parameter for tests only; the product calls it with the default. */
export async function watchedFileUnchanged(
    file: string,
    before: FileSnapshot,
    snapshot: typeof snapshotFile = snapshotFile,
): Promise<boolean>;

// src/lander.ts
export const LANDER_LOCK: string; // the SQL expression of :218, now exported

// src/errors.ts: add the code "busy".
```

**Decisions:**
- `src/cli.ts` imports `OWNER_CLI_ACTOR` and deletes its own constant `OWNER_ACTOR` (`:20`).
- `watchedFileUnchanged` (`src/check/localChecker.ts:651-659`) calls `snapshotFile(file, before.size)`. The
  snapshot of the open file must have the same `size`, `ino`, and `ctimeNs` as `before`, and the same hash.
  A file that grew after the `lstat` has more than `before.size` bytes: the read stops at
  `before.size + 1` bytes and the file counts as changed. The identity from the open handle closes the
  swap between the `lstat` and the `open`.
- `resumePart` with `part === "lander"`: after the role check, `SELECT pg_try_advisory_xact_lock(<LANDER_LOCK>)
  AS ok` with the project id. When `ok` is false, a lander pass runs now: `DomainError("busy", "a lander
  pass runs now; call owner_resume again")`. The lock order holds: the project lock first, and the lander
  lock is only tried, never waited for. A session lock of a pass and a transaction lock of the resume on
  one key block each other (gate 2 run R11: `pg_try_advisory_xact_lock` gives `f` while another session
  holds `pg_advisory_lock` on the key, and `t` after that session ends). The lock ends with the transaction.

- [ ] **Step 1: Write the failing tests**

```ts
// test/units.test.ts
it("refuses a unit post and a unit update by a contributor; twin: the CLI actor and the owner pass", async () => {
    const u = await testCtx();
    await expect(postUnit(u.ctx, u.ann.id, u.unit1, [{ name: "mul.test.mjs", content: u.mulTest }]))
        .rejects.toMatchObject({ code: "role" });
    await expect(postUnit(u.ctx, "A-not-an-account", u.unit1, [{ name: "mul.test.mjs", content: u.mulTest }]))
        .rejects.toMatchObject({ code: "role" });
    await postUnit(u.ctx, OWNER_CLI_ACTOR, u.unit1, [{ name: "mul.test.mjs", content: u.mulTest }]);   // twin
    await expect(updateUnit(u.ctx, u.ann.id, "U-calc-0001", { title: "Another title" }))
        .rejects.toMatchObject({ code: "role" });
    await expect(updateUnit(u.ctx, u.owner.id, "U-calc-0001", { title: "Another title" })).resolves.toBeDefined();
    await u.drop();
});

// test/checker.test.ts
it("stops the read of a file at the size limit, and a sparse file of 20 GB takes less than 1 s", async () => {
    const dir = await mkdtemp(join(tmpdir(), "snap-"));
    try {
        const file = join(dir, "big");
        await writeFile(file, "");
        await truncate(file, 20e9);
        const started = Date.now();
        expect(await snapshotFile(file, 10n)).toBeNull();
        expect(Date.now() - started).toBeLessThan(1000);
        await writeFile(file, "abc");
        expect(await snapshotFile(file, 10n)).toMatchObject({ size: 3n });                // twin
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}, 5000);

it("compares a watched file with a read limit of its size before the run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "snap-"));
    try {
        const file = join(dir, "judge.mjs");
        await writeFile(file, "export const x = 1;\n");
        const before = (await snapshotFile(file))!;
        const limits: (bigint | undefined)[] = [];
        const spy: typeof snapshotFile = (f, max) => { limits.push(max); return snapshotFile(f, max); };
        expect(await watchedFileUnchanged(file, before, spy)).toBe(true);
        expect(limits).toEqual([before.size]);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

// test/stops.test.ts
it("refuses to resume the lander while a pass holds the lander lock; twin: it resumes after the pass", async () => {
    const u = await testCtx();
    await pushForeignCommit(u.f);
    expect(await landNext(u.ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    const pass = await u.ctx.db.connect();
    try {
        await pass.query(`SELECT pg_advisory_lock(${LANDER_LOCK})`, [u.ctx.config.projectId]);
        await expect(resumePart(u.ctx, u.owner.id, "lander")).rejects.toMatchObject({ code: "busy" });
        expect((await landerState(u.ctx)).stopped).toBe(true);
        await pass.query(`SELECT pg_advisory_unlock(${LANDER_LOCK})`, [u.ctx.config.projectId]);
    } finally {
        pass.release();
    }
    await resumePart(u.ctx, u.owner.id, "lander");                                       // twin
    expect((await landerState(u.ctx)).stopped).toBe(false);
    await u.drop();
});
```

Wrong builds. No `requirePlanner` in `postUnit`: the first assertion resolves. No `requirePlanner` in
`updateUnit`: the fourth assertion resolves. `snapshotFile` that ignores `maxBytes`: the read takes about
15 s (review probe E1) and the test times out at 5000 ms. `watchedFileUnchanged` that calls
`snapshot(file)` with no limit: `limits` is `[undefined]`. No try-lock in `resumePart`: the resume resolves
while the lock is held.

- [ ] **Step 2: Run them and see them fail**: `npx vitest run test/units.test.ts test/checker.test.ts
  test/stops.test.ts`. Result: FAIL (`snapshotFile` and `OWNER_CLI_ACTOR` are not exported; the resume resolves).
- [ ] **Step 3: Implement** the three repairs.
- [ ] **Step 4: Run**: the three files and `npm run typecheck` pass. Run the full suite one time
  (`npx vitest run`): 582 tests pass. Prove the five wrong builds.
- [ ] **Step 5: Commit**

```bash
git add src/units.ts src/cli.ts src/check/localChecker.ts src/stops.ts src/lander.ts src/errors.ts \
    test/units.test.ts test/checker.test.ts test/stops.test.ts
git commit -m "fix: role check in postUnit and updateUnit, read limit for a watched file, lander lock for the resume"
```

---

### Task 2: Tests for the 10 GREEN wrong builds of the plan 2 review

Test-only. Each test below fails on its wrong build. The line numbers of the review were at `cb36548`. The
lines here are at `99ab5b1`.

**Files:**
- Create: `test/wrongBuilds.test.ts`
- Modify: `test/helpers/faults.ts` (`beforeCommitRun`)

| Build | Code at `99ab5b1` | Wrong build | Test |
|---|---|---|---|
| 33 | `src/lander.ts:551` | `recordLanded(..., tip)` for each member | A |
| 21 | `src/submit.ts:155-156` | no check of a newer lease | B |
| 20 | `src/submit.ts:157` | no check of `status === 'ready'` | C |
| 31 | `src/lander.ts:399-400` | `submission.landing` with no `stillIn` | D |
| 41 | `src/lander.ts:502` | INCONCLUSIVE verdict with no `stillIn` | E |
| 15 | `src/desk.ts:541` | `repair_until >= $3` | F |
| 12 | `src/units.ts:410` | `updateUnit` with no `lockProject` | G |
| 66 | `src/mcp/owner.ts:240` | `owner_stop` with no `lockProject` | H |
| 43 | `src/lander.ts:317` | `ORDER BY created_seq` only | I |
| 62 | `src/mcp/owner.ts:136` and `src/mcp/handler.ts:91` | no role guard | J |

- [ ] **Step 1: Write the tests.** Each `it` makes its own `u = await testCtx()` (or `startHub()` for J) and
  drops it at the end.

**A (33). Each member of a batch records its own commit.** Post units 1 and 2. Accept `writeMul` (ann) and
`writeSub` (bob). `landNext` → `{ kind: "landed", submissions: [s1, s2] }`. Read
`trailersSince(u.f.head)`: two entries. For each submission `s`, the `submission.landed` event of `s` has
`data.commit` equal to the commit whose trailer `Swarm-Submission` is `s`. Assertion:
`expect(landedCommit(s1)).not.toBe(landedCommit(s2))` and each equals its trailer commit. Wrong build: both
get the tip, so `s1` has the commit of `s2`.

**B (21). A late submit is refused when a newer lease exists and the unit is ready.** Post the fixture
units. Ann takes unit 1 (`takeUnit`). `u.advance(901)`; `expireLeases`. Bob takes unit 1 (lease seq 2),
then releases it with `too_hard`. The unit is `ready` again. Ann submits a patch on her expired lease:
`expect(submit(...)).rejects.toMatchObject({ code: "superseded" })`. Wrong build: no newer-lease check; the
unit is `ready`, so the submit is accepted.

**C (20). A late submit is refused when the unit is not ready and no newer lease exists.** Ann takes unit
1. `u.advance(901)`; `expireLeases`. The implementer first looks for a reachable state where unit 1 is not
`ready`, has the stop `none`, and has no lease with a higher `seq` (for example a hold of an owner action).
If one exists, the test uses it. If none exists, the test sets the state with `UPDATE units SET status =
'held' WHERE id = 'U-calc-0001'` and says in a comment that the check is defensive and that no path reaches
it at `99ab5b1`. NOT TRACED: whether such a state is reachable. Assertion: `rejects.toMatchObject({ code:
"superseded" })`. Wrong build: no status check; the submit is accepted.

**D (31). A stop between the read of the queue and the record of `landing` keeps the submission
cancelled.** Accept `writeMul`. Replace `u.ctx.store.get` one time: the first call runs `stopUnit(u.ctx,
u.owner.id, "U-calc-0001", { kind: "withdrawn" })`, then delegates. `landNext`. Assertions: the state of
the submission is `cancelled`; the ledger has no `submission.landing` event for it; `headOfMain()` is
`u.f.head`. Wrong build: the event `submission.landing` is recorded over `cancelled`, and the later abort
moves the submission to `accepted`.

**E (41). A stop during the last run of an INCONCLUSIVE search records no verdict.** Use the scenario of the
plan 2 test "the unstable test" of `test/lander.test.ts` (scripted commit runs that disagree until
`MAX_INCONCLUSIVE`). Wrap the checker with `beforeCommitRun(scripted, <number of the last run>, () =>
stopUnit(..., { kind: "withdrawn" }))`. Assertions: no `verdicts` row with class `INCONCLUSIVE` for the
submission; its state is `cancelled`; the unit has the stop `withdrawn`, not `blocked`. Wrong build: the
verdict and the stop `check_unstable` are recorded over `cancelled`.

**F (15). The repair window ends at its exact end.** Two contexts with the same scenario: post the fixture
units, and ann gets a `REJECTED` verdict on unit 1 (`rejectedSubmission` with `writeMulAsAdd`). The repair
window ends `REPAIR_WINDOW_S` (1800) seconds after the verdict. In the first context, `u.advance(1799)`,
then `next` for a new session of ann gives `{ kind: "unit", unit: { id: "U-calc-0001" } }` (twin). In the
second context, `u.advance(1800)` and no `sweepHolds`, then `next` for a new session of ann does not give
`U-calc-0001`. Wrong build `>=`: the second context gets `U-calc-0001`.

**G (12) and H (66). The update of a unit and `owner_stop` wait for the project lock.** For each: open a
client, `BEGIN`, `lockProject(client, project)`. Start the call without `await` (`updateUnit(u.ctx,
u.owner.id, "U-calc-0001", { title: "Wait" })`; for H, the tool `owner_stop` through `connect` and `call`).
Poll `projectLockWaiters(u)` until it is 1 (at most 5 s). Assert that the call is not settled. `COMMIT`.
Await the call: it resolves. Wrong build: no `lockProject`; the call settles while the lock is held, and
the waiter count stays 0.

**I (43). A revert lands before an older owner change.** Land unit 1 (`landUnit1`). Then, in this order:
`ownerChange` (owner) with a patch that adds `docs/note.md`, then `ownerRevert(u.ctx, u.owner.id, { unit:
"U-calc-0001", reason: "defect" })`. `landNext` → `{ kind: "change", change: <the revert id>, result:
"landed" }`. Wrong build: the owner change lands first.

**J (62). A contributor sees no owner tool.** (1) Through MCP: `connect(hub.url, hub.t.ann.token)`,
`client.listTools()`; no tool name starts with `owner_`, and the names are exactly the seven contributor
tools. (2) Directly: a fake server object that records `registerTool` names; `registerOwnerTools(fake,
ctx, { id: ann.id, role: "contributor" })` records no name. Wrong builds: the guard of `handler.ts:91`
removed (all roles get the owner tools): (1) fails. The guard of `owner.ts:136` removed: (2) fails.

- [ ] **Step 2: Run**: `npx vitest run test/wrongBuilds.test.ts`. Result: all pass on the product code.
- [ ] **Step 3: Prove each wrong build.** Apply each of the 10 wrong builds one time, alone, run only
  `test/wrongBuilds.test.ts`, see its test fail, and restore the code. Write the failing line of each in the
  task report. For C, write whether the state was reachable.
- [ ] **Step 4: Commit**

```bash
git add test/wrongBuilds.test.ts test/helpers/faults.ts
git commit -m "test: a test for each wrong build that the plan 2 review found green"
```

---

### Task 3: Exit tests 3, 8f, 9, and 11 to the letter of section 17

Review finding M7. Test-only, plus three helpers.

**Files:**
- Modify: `test/exit1to6.test.ts`, `test/exit7to12.test.ts`, `test/helpers/faults.ts` (`afterCommitRun`,
  `commitBarrier`)

**Exit 3, "before any code runs".** The checker runs project code only after `materialize`
(`src/check/localChecker.ts:501`), and the guard runs before it (`:471`). Posting fills `base_checks` for
the pair (head, bundle) (`src/events.ts:213`), so a submission on that head runs no base check. Thus no
`materialize` call happens for a refused patch. Add before the loop:

```ts
const runs: string[] = [];
const repo = hub.t.ctx.repo as LocalGitRepository;
const realMaterialize = repo.materialize.bind(repo);
repo.materialize = async (commit, dir) => { runs.push(commit); return realMaterialize(commit, dir); };
```

In the loop, before each case: `runs.length = 0`. After the `workerTick`: `expect(runs, name).toEqual([])`.
After the twin: `expect(runs.length).toBeGreaterThan(0)`. Wrong build: the guard after the run (move
`staticGuard` after `checkCommit` in `checkSubmission`): `runs` is not empty for each case, also for the
rename and the symbolic link.

**Exit 8f, "fails 10 minutes later".** The patch reads the real clock, because the check runs in a child
process:

```ts
const LATER_S = Number(process.env.SWARM_EXIT8F_LATER_S ?? "30");
it(`exit 8f: a patch that passes its own check and fails ${LATER_S} s later ...`, async () => {
    const deadline = Date.now() + LATER_S * 1000;
    const w = await workOn(hub, ann, async (d) => {
        await writeFile(join(d, "src/ops/mul.mjs"), `export default (a, b) => Date.now() < ${deadline} ? a * b : a + b;\n`);
    });
    await drain(hub.t);                                    // the check runs before the deadline: ACCEPTED
    expect(await submissionState(hub.t, w.submission)).toBe("accepted");
    await sleep(Math.max(0, deadline - Date.now()) + 500);
    expect(await landNext(hub.t.ctx)).toEqual({ kind: "rejected", submission: w.submission });
    expect(await latestVerdict(hub.t, w.submission)).toMatchObject({ reason: "interaction", counts_against_account: true });
}, (LATER_S + 90) * 1000);
```

The default suite uses 30 s (gate 2 m18: 15 s is a small margin for `workOn` and `drain` on a slow machine). The implementer runs it one time with `SWARM_EXIT8F_LATER_S=600` and writes
the result in the report (Decision 13). Wrong build: rule 8 off (the alone run not used, so
`countsAgainstAccount: false`): `counts_against_account` is false.

**Exit 9, "posted at the same time".** Replace the one `owner_post_units` call with two calls on two
connections of the owner, started together, while `hub.t.ctx.checker = commitBarrier(real, 2)`:

```ts
const [r1, r2] = await Promise.all([
    call(ownerA, "owner_post_units", { units: [unitArg(hub.t.unit1, [{ name: "mul.test.mjs", content: hub.t.mulTest }])] }),
    call(ownerB, "owner_post_units", { units: [unitArg(hub.t.unit2, [{ name: "sub.test.mjs", content: hub.t.subTest }])] }),
]);
expect(r1.results).toMatchObject([{ id: "U-calc-0001", ok: true }]);
expect(r2.results).toMatchObject([{ id: "U-calc-0002", ok: true }]);
hub.t.ctx.checker = real;
```

(The shape of an item of `results` is `{ id, ok: true, expectedTests }`, `src/mcp/owner.ts:151`.) The barrier proves that both base runs
are in flight at the same time. Wrong build: `postUnit` holds a transaction with `lockProject` around
`checkOnBase`: the second post waits for the lock, the barrier never opens, and the test times out.

**Exit 11, "during the lander run of its batch".** Keep the two windows of the test. Add a third, after
the gate run and before the push, after the second window and before `owner_stop`. Unit 3 ("Tidy the ops
directory", scope `src/ops/`, `expect_on_base = "pass"`, no bundle) is the next ready unit. Cat takes it
with `workOn` and an edit that adds the line `// tidy` at the end of `src/ops/add.mjs`; `drain` accepts
it. Then:

```ts
hub.t.ctx.checker = afterCommitRun(real, 1, () => call(owner, "owner_withdraw", { unit: "U-calc-0003" }));
expect(await landNext(hub.t.ctx)).toEqual({ kind: "idle" });
hub.t.ctx.checker = real;
expect(await submissionState(hub.t, s3.submission)).toBe("cancelled");
expect(await hub.t.ctx.repo.headOfMain()).toBe(hub.t.f.head);
```

The withdraw commits before `lastReadAndPush` takes the project lock. The last read sees the stop, drops the
member, and pushes nothing. Wrong build: `lastReadAndPush` skips the stop (`row.stop === "none"` replaced by
`true`): the patch lands and the state is `landed`.

Unit 3 is now withdrawn, so the twin changes: before `owner_stop`, post `opUnit(13, "div", "(a, b) => a /
b", ["8", "2"], "4")` with `postOp`, and the twin expects `{ kind: "unit", unit: { id: "U-calc-0013" } }`
in place of `U-calc-0003`.

- [ ] **Step 1: Write the edits and the helpers.**
- [ ] **Step 2: Run**: `npx vitest run test/exit1to6.test.ts test/exit7to12.test.ts`. Result: all pass.
- [ ] **Step 3: Prove the four wrong builds** and the 600 s run of 8f. Write each result in the report.
- [ ] **Step 4: Commit**

```bash
git add test/exit1to6.test.ts test/exit7to12.test.ts test/helpers/faults.ts
git commit -m "test: exit tests 3, 8f, 9, and 11 as section 17 says"
```

---

### Task 4: Time limits and SSH for the network Git commands

Spec 12.2 rule 2 (a push that times out on the client), review N1 and N2.

**Files:**
- Modify: `src/git/localRepo.ts` (`runGit`, `GitTimeout`, `sshCommand`, `networkEnv`), `src/limits.ts`
- Create: `test/helpers/fakeSsh.ts`, `test/gitNetwork.test.ts`

**Interfaces:**

```ts
// src/limits.ts
export const GIT_CLONE_MS = 120000;      // a clone of the remote
export const GIT_FETCH_MS = 30000;       // a fetch
export const GIT_STAGING_PUSH_MS = 30000; // the push of the staging branch
export const MAIN_PUSH_MS = 8000;        // the push to main, with the wait in the queue (Decision 8)
export const REMOTE_FETCH_INTERVAL_MS = 5000; // a fetch younger than this is used again (Decision 9)

// src/git/localRepo.ts
export class GitTimeout extends Error {
    constructor(readonly operation: string, readonly limitMs: number);   // message: `git ${operation}: no result in ${limitMs} ms`
}
export interface SshOptions {
    keyPath: string;          // the private key file
    knownHostsPath: string;   // the pinned host keys
    program?: string;         // default "ssh"; a test gives the fake program
}
/** The variable GIT_SSH_COMMAND for these options. Each path must match ^/[A-Za-z0-9/._-]+$, else it throws. */
export function sshCommand(ssh: SshOptions): string;
/** The environment of a network command: GIT_SSH_COMMAND (when `ssh` is set), GIT_CONFIG_GLOBAL=/dev/null, GIT_CONFIG_NOSYSTEM=1. */
export function networkEnv(ssh?: SshOptions): Record<string, string>;
// runGit(args, opts) gets two more options:
//   env?: Record<string, string>   added to gitEnv()
//   timeoutMs?: number             see below
```

**Decisions:**
- `sshCommand` returns `<program> -F /dev/null -i <key> -o IdentitiesOnly=yes -o IdentityAgent=none -o
  BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=<known hosts> -o
  GlobalKnownHostsFile=/dev/null -o ConnectTimeout=10`. `-F /dev/null`: the user's SSH configuration must
  not change a result. `IdentityAgent=none`: no key of an SSH agent. `GlobalKnownHostsFile=/dev/null`:
  `-F /dev/null` does not turn off `/etc/ssh/ssh_known_hosts` (gate 2 run R9), and only the pinned file
  counts. `BatchMode=yes`: no prompt. No path is quoted, because each path matches the safe pattern.
- `networkEnv`: a global or system Git setting (for example `url.<base>.insteadOf`) must not change the
  URL of a network command. Each network command of the backend uses this environment.
- `runGit` with `timeoutMs`: `spawn("git", [...GIT_OPTIONS, ...args], { cwd, env, detached: true, stdio:
  [input ? "pipe" : "ignore", "pipe", "pipe"] })`. A timer of `timeoutMs` calls `process.kill(-child.pid,
  "SIGKILL")` (the process group: `git`, `ssh`, and their children; run: no process stays). Then the
  promise rejects with `GitTimeout`. The `close` event of the child clears the timer. The kill is in
  `try/catch`: when the group is already gone, `process.kill` throws `ESRCH`, and an exception in a timer
  would stop the hub process. Without `timeoutMs`, `runGit` stays as it is (`execFile`). `git()` passes the
  options through.
- `GitTimeout` carries no URL, no path, and no output.

`test/helpers/fakeSsh.ts`:

```ts
export interface FakeSsh {
    dir: string;              // a new temporary directory
    program: string;          // `${dir}/ssh`, an executable POSIX shell script
    keyPath: string;          // `${dir}/key`, mode 600: a BEGIN line, a constant line, `marker` two times, an END line
    knownHostsPath: string;   // `${dir}/known_hosts`
    marker: string;           // `FAKE-KEY-${randomBytes(8).toString("hex")}`
    /**
     * The mode of the next calls. "hang-before" and "hang-after": a `git-receive-pack` call sleeps 60 s before
     * or after the command. "fetch-slow": a `git-upload-pack` call sleeps 60 s before the command (Task 5).
     * "fetch-fail": a `git-upload-pack` call prints nothing and exits 255, as a network drop (Task 5).
     */
    setMode(mode: "normal" | "hang-before" | "hang-after" | "fetch-slow" | "fetch-fail"): Promise<void>;
    /** Each call, one line: all arguments joined with a space. */
    log(): Promise<string[]>;
    cleanup(): Promise<void>;
}
```

The script (the absolute `dir` is written into it, so it needs no variable of the environment):

```sh
#!/bin/sh
dir='<dir>'
for a; do last=$a; done
printf '%s\n' "$*" >> "$dir/log"
mode=$(cat "$dir/mode" 2>/dev/null || echo normal)
case "$last" in git-receive-pack*) [ "$mode" = hang-before ] && sleep 60;; esac
case "$last" in git-upload-pack*) [ "$mode" = fetch-slow ] && sleep 60;; esac
case "$last" in git-upload-pack*) [ "$mode" = fetch-fail ] && exit 255;; esac
sh -c "$last"
code=$?
case "$last" in git-receive-pack*) [ "$mode" = hang-after ] && sleep 60;; esac
exit $code
```

With the URL `ssh://fake/<absolute path of a bare repository>`, Git calls it with the last argument
`git-receive-pack '<path>'` or `git-upload-pack '<path>'`, and the script runs that command on this machine
(run). The file name `ssh` makes Git use the OpenSSH variant (run).

- [ ] **Step 1: Write the failing tests** in `test/gitNetwork.test.ts`. Each test makes a bare repository
  with one commit (`git init`, a commit with `--allow-empty`, `git clone --bare`), and a clone of it over
  the fake.

```ts
it("passes the key, the pinned host keys, and batch mode to ssh", async () => {
    const env = networkEnv({ keyPath: fake.keyPath, knownHostsPath: fake.knownHostsPath, program: fake.program });
    expect(env).toMatchObject({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
    await git(["clone", "--quiet", `ssh://fake${bare}`, join(fake.dir, "c1")], { env, timeoutMs: 10000 });
    const line = (await fake.log())[0];
    for (const part of [`-F /dev/null`, `-i ${fake.keyPath}`, "IdentitiesOnly=yes", "IdentityAgent=none", "BatchMode=yes",
        "StrictHostKeyChecking=yes", `UserKnownHostsFile=${fake.knownHostsPath}`, "GlobalKnownHostsFile=/dev/null"]) {
        expect(line).toContain(part);
    }
    expect(line).not.toContain(fake.marker);
});

it.each(["/tmp/a b", "/tmp/a;b", "/tmp/$(x)", "-oProxyCommand=x", "relative/key"])("refuses the path %j for ssh", (bad) => {
    expect(() => sshCommand({ keyPath: bad, knownHostsPath: fake.knownHostsPath })).toThrow(/path/);
});

it("kills a push that hangs before the server, in the time limit, and the remote does not move", async () => {
    await fake.setMode("hang-before");
    const started = Date.now();
    await expect(git(["push", "--porcelain", `ssh://fake${bare}`, `${next}:refs/heads/main`], { cwd: clone, env, timeoutMs: 2000 }))
        .rejects.toBeInstanceOf(GitTimeout);
    expect(Date.now() - started).toBeLessThan(3500);
    expect(await revParse(bare, "main")).toBe(first);
    expect(await sleepersLeft(fake.dir)).toBe(0);
});

it("kills a push that hangs after the server accepted it, and the remote moved", async () => {
    await fake.setMode("hang-after");
    await expect(git(["push", "--porcelain", `ssh://fake${bare}`, `${next}:refs/heads/main`], { cwd: clone, env, timeoutMs: 2000 }))
        .rejects.toBeInstanceOf(GitTimeout);
    expect(await revParse(bare, "main")).toBe(next);
    expect(await sleepersLeft(fake.dir)).toBe(0);
});
```

`sleepersLeft(dir)` counts the processes whose command line contains `sleep 60` and whose parent chain
started in this test: read `/proc/*/cmdline` for `sleep\x0060`, and keep only the processes whose
`/proc/<pid>/environ` or working directory is under `fake.dir`. If that is not reliable, record the process
group id of the `git` child (expose it through a test hook `onSpawn?: (pid: number) => void` of `runGit`)
and assert that `process.kill(-pgid, 0)` throws `ESRCH`.

A fifth test: `runGit` with `timeoutMs: 2000` on a command that ends at once (`git --version`) resolves,
and 3000 ms later the process is still alive (the timer was cleared; a late kill of a gone group does not
throw an uncaught exception).

Wrong builds. `ssh` without `StrictHostKeyChecking=yes` or without `GlobalKnownHostsFile=/dev/null`: the
first test fails. No path check, or a pattern that accepts a relative path: the second test does not throw. A kill of the `git` process only (`child.kill`): `sleepersLeft` is 1 (the `ssh` script
stays). No time limit: the two hang tests hang to the vitest limit. No `close` handler that clears the timer, and no `try/catch` around the kill: vitest reports an unhandled error `ESRCH` in the fifth test.

- [ ] **Step 2: Run**: `npx vitest run test/gitNetwork.test.ts`. Result: FAIL.
- [ ] **Step 3: Implement** `GitTimeout`, `sshCommand`, the two options of `runGit`, and the limits.
- [ ] **Step 4: Run**: `npx vitest run test/gitNetwork.test.ts test/localRepo.test.ts && npm run typecheck`
  Result: all pass. Prove the five wrong builds.
- [ ] **Step 5: Commit**

```bash
git add src/git/localRepo.ts src/limits.ts test/helpers/fakeSsh.ts test/gitNetwork.test.ts
git commit -m "feat: time limits and ssh options for the network commands of git"
```

---

### Task 5: The remote mode of the repository backend

Spec 15 (the repository interface: read the main branch, push a staging reference, move the main branch
forward, read a commit). Review N1.

**Files:**
- Modify: `src/git/repository.ts`, `src/git/localRepo.ts`, `test/helpers/faults.ts` (`wrapRepo`, row 5)
- Create: `test/remoteRepo.test.ts`
- Modify: `test/helpers/fakeSsh.ts` (`remoteOver`)

**Interfaces:**

```ts
// src/git/repository.ts
export interface RepositoryBackend {
    // the plan 2 methods, and:
    /** True when `commit` is the head of main or an ancestor of it. False for a commit that the clone does not have. */
    isOnMain(commit: string): Promise<boolean>;
}

// src/git/localRepo.ts
export interface RemoteOptions {
    /** The URL that contributors clone. Default: the remote itself. */
    publicUrl?: string;
    /** For an SSH remote. */
    ssh?: SshOptions;
    /** Default "main". The opt-in GitHub tests use a branch of their own. */
    mainBranch?: string;
    /** Default "swarm-staging". */
    stagingBranch?: string;
    /** A fetch younger than this many ms is used again. Default 0: each read fetches (a local repository). */
    fetchIntervalMs?: number;
    limits?: Partial<{ cloneMs: number; fetchMs: number; stagingPushMs: number; mainPushMs: number }>;
    /** Tests only: awaited at the start of each queue task, with the name of the method. */
    beforeTask?: (name: string) => Promise<void>;
    /** Tests only: called with the arguments of each git process that the backend spawns. */
    onSpawn?: (args: string[]) => void;
}
export class LocalGitRepository implements RepositoryBackend {
    constructor(remote: string, scratchDir: string, options?: RemoteOptions);
    /** Sets `fetchedAt = 0`: the next read fetches. For tests and for an operator tool. */
    forgetFetch(): void;
}
```

The class keeps its name and its first two arguments. Each plan 1 and plan 2 call stays valid. A local bare
path with no options behaves as at `99ab5b1`, with one change: the network commands get the default
limits.

**Decisions:**
- **Network commands.** `clone` (limit `cloneMs`, default `GIT_CLONE_MS`), `fetch` (`fetchMs`),
  `pushStaging` (`stagingPushMs`), and `fastForwardMain` (`mainPushMs`) run with `timeoutMs` and with
  `env: networkEnv(ssh)` (Task 4). All other commands are local to the clone and stay as they are.
- **A killed command does not leave a broken clone** (gate 2 M3). A fetch that is killed during its ref
  update leaves a `*.lock` file, and each later fetch then fails with `cannot lock ref` (gate 2 runs R3,
  R4: 28 of 40 killed fetches left a lock). A killed clone leaves a partial directory, and each later
  `git clone` to that path fails with `already exists and is not an empty directory` (run R5). `clone()`
  (`src/git/localRepo.ts:90-101`) clones to one fixed path, so without a repair only a restart of the hub
  helps (`src/cli.ts:146-148` removes the scratch directory). The repair (gate 2 recheck N2):
  - `clone()` runs `rm -rf <scratchDir>/clone` before each `git clone`. (No clone exists yet, so no built
    commit is lost.)
  - Before each `git fetch`, the same queue task removes each stale lock file of the clone: each regular
    file whose name ends with `.lock` below `<clone>/.git`, found with `readdir` (recursive) and removed
    with `rm`, not with a shell. This is safe because `enqueue` runs one task at a time, and only this
    instance runs Git in this clone: no other Git process can hold a lock there. A fetch that is killed
    leaves only lock files and unused temporary packs (gate 2 runs R3, R4; recheck Q2: after the delete,
    the fetch works, and a local-only commit stays). A fetch that fails without a kill leaves no lock
    (recheck Q3: 7 network drops, exit 128, no lock).
  - The clone is never removed while the hub runs. Thus a commit that the hub built and did not push stays
    until the task that uses it ends. Reason: one check is several queue tasks (`buildCommit`, then
    `diffPaths` and `readFile`, then `materialize`, `src/check/localChecker.ts:456-470,501`; the bundle run
    of the intake, `src/intake.ts:134-136`). A removal between them loses the commit (recheck Q4: `not a
    tree object`), the run is a FAULT, and two FAULTs give `REJECTED` `resource` `fault_twice` against the
    account (`src/intake.ts:303-325`, `src/verdicts.ts:29`), which blames a patch for a fault of the hub.
  - A push to a URL writes nothing in the clone, so a killed push needs no clean-up (run R1: no lock after
    a killed push).
- **The fetch cache.** The instance keeps `fetchedAt` (ms) and `head` (the commit of
  `refs/remotes/origin/<mainBranch>` after the last fetch). `fetch()` does nothing when `fetchIntervalMs >
  0` and `Date.now() - fetchedAt < fetchIntervalMs`. `headOfMain()` returns `head` WITHOUT the queue when
  the cache is fresh. Else it enters the queue as today. `trailersSince` and `isOnMain` use `fetch()`.
- **After a push to main that succeeds:** in the same queue task, `git update-ref
  refs/remotes/origin/<mainBranch> <commit>`, `head = commit`, and `fetchedAt = Date.now()`. Reason: with
  an old cache, `isOnMain(known_head)` would read the old `origin/main`, and the lander would stop on its
  own push (Task 6 has the test). When `update-ref` fails, the push still succeeded: `fastForwardMain`
  returns `{ ok: true }` and sets `fetchedAt = 0` (it does not throw).
- **After a push to main that fails** (`not_fast_forward`, `GitTimeout`, or another error): `fetchedAt =
  0`. The next read fetches.
- **The deadline of `fastForwardMain`** (gate 2 M1) starts at the call: `deadline = Date.now() +
  mainPushMs`. The call returns a promise that settles at the deadline at the latest. A timer of
  `mainPushMs` rejects it with `GitTimeout("push main", mainPushMs)` and sets `abandoned = true` on the
  queued task. The queued task checks `abandoned || Date.now() >= deadline` immediately before it spawns
  the push (after `clone()`). When the check is true, the task spawns nothing and sets no cache value (it
  only sets `fetchedAt = 0`). Else it pushes with `timeoutMs = deadline - Date.now()`, and the
  process-group timer kills it at the deadline. (Without the check, a late task computes a negative limit;
  Node changes it to 1 ms, so the push dies at once and `main` does not move, gate 2 recheck Q1. The
  process must not start at all.) Thus the project lock of `lastReadAndPush` (`src/lander.ts:529`) waits at most
  `mainPushMs` plus the time of `update-ref`, also when other tasks are in the queue. Reason: `enqueue`
  (`src/git/localRepo.ts:84-88`) chains each task after all earlier tasks, and other callers enqueue
  fetches, clones, and `materialize` (`src/units.ts:239`, `src/mcp/handler.ts:147`, `src/desk.ts:537`).
- **Names.** `fastForwardMain` pushes `<commit>:refs/heads/<mainBranch>`. `pushStaging` force-pushes
  `<commit>:refs/heads/<stagingBranch>` (spec 12.2 rule 4; a force push to the staging branch only).
  `headOfMain` and `trailersSince` read `origin/<mainBranch>`. A branch name must match
  `^[A-Za-z0-9._/-]{1,100}$` and must not start with `-` (the constructor throws).
- **`cloneUrl()`** returns `publicUrl ?? remote`. The value goes into a shell line
  (`src/mcp/steps.ts:39`), so the constructor throws for a `publicUrl` that does not match
  `^https://[A-Za-z0-9.-]+/[A-Za-z0-9._/-]+$`.
- **`isOnMain(c)`:** `assertCommit(c)`; in the queue: `fetch()`; `git cat-file -e <c>^{commit}` (not 0 →
  false); `git merge-base --is-ancestor --end-of-options <c> origin/<mainBranch>`: 0 → true, 1 → false,
  other → throw (run: 0, 1, 128).
- **The queue never touches the database.** Each queue task runs only `git`, `tar`, and file system calls
  (N2).

- [ ] **Step 1: Write the failing tests** in `test/remoteRepo.test.ts`. A contract runs on two
  backends: the plain local backend (`f.repo`) and a remote-mode backend over the fake (`ssh://fake<bare>`,
  `fetchIntervalMs: 0`). A third block runs the cache tests on the fake with `fetchIntervalMs: 600000`.

```ts
describe.each(["local", "ssh"])("the repository contract (%s)", (kind) => {
    it("reads the head and a file, pushes staging, moves main forward, and reads the trailers", async () => {
        const head = await repo.headOfMain();
        expect(head).toBe(f.head);
        expect((await repo.readFile(head, "swarm/project.toml"))?.toString()).toContain('id = "calc"');
        const chain = await repo.buildChain(head, [{ patches: [await f.makePatch(writeMul)], message: "m\n\nSwarm-Submission: S-1" }]);
        if (!chain.ok) throw new Error("the chain must build");
        await repo.pushStaging(chain.commits[0]);
        expect(await revParse(f.barePath, "swarm-staging")).toBe(chain.commits[0]);
        expect(await repo.fastForwardMain(chain.commits[0])).toEqual({ ok: true });
        expect(await repo.headOfMain()).toBe(chain.commits[0]);
        expect(await repo.trailersSince(head)).toEqual([{ commit: chain.commits[0], trailers: { "Swarm-Submission": "S-1" } }]);
        expect(await repo.isOnMain(head)).toBe(true);
        expect(await repo.isOnMain(chain.commits[0])).toBe(true);
    });

    it("gives not_fast_forward when main moved, and isOnMain is false for a commit off main", async () => {
        const chain = await repo.buildChain(f.head, [{ patches: [await f.makePatch(writeMul)], message: "m" }]);
        if (!chain.ok) throw new Error("the chain must build");
        await pushForeignCommit(f);
        expect(await repo.fastForwardMain(chain.commits[0])).toEqual({ ok: false, reason: "not_fast_forward" });
        expect(await repo.isOnMain(chain.commits[0])).toBe(false);
        expect(await repo.isOnMain("1".repeat(40))).toBe(false);
    });

    it("gives the public URL to contributors", () => {
        expect(repo.cloneUrl()).toBe(kind === "ssh" ? "https://example.invalid/calc.git" : f.barePath);
    });
});

describe("the fetch cache of a remote", () => {
    it("reads the head with no network call while the cache is fresh, and after its own push", async () => {
        const repo = remoteOver(u, fake, { fetchIntervalMs: 600000 });
        await repo.headOfMain();
        const calls = (await fake.log()).length;
        expect(await repo.headOfMain()).toBe(u.f.head);
        expect((await fake.log()).length).toBe(calls);
        const chain = await repo.buildChain(u.f.head, [{ patches: [await u.f.makePatch(writeMul)], message: "m" }]);
        if (!chain.ok) throw new Error("the chain must build");
        expect(await repo.fastForwardMain(chain.commits[0])).toEqual({ ok: true });
        expect(await repo.headOfMain()).toBe(chain.commits[0]);       // no fetch: update-ref after the push
        expect(await repo.isOnMain(chain.commits[0])).toBe(true);
    });

    it("fetches again after a push to main that fails", async () => {
        const repo = remoteOver(u, fake, { fetchIntervalMs: 600000 });
        await repo.headOfMain();
        const foreign = await pushForeignCommit(u.f);
        const chain = await repo.buildChain(u.f.head, [{ patches: [await u.f.makePatch(writeMul)], message: "m" }]);
        if (!chain.ok) throw new Error("the chain must build");
        expect(await repo.fastForwardMain(chain.commits[0])).toEqual({ ok: false, reason: "not_fast_forward" });
        expect(await repo.headOfMain()).toBe(foreign);
    });

    it("settles the push at its deadline and pushes nothing when the queue is busy", async () => {
        const mainPushes: string[][] = [];
        const repo = remoteOver(u, fake, { fetchIntervalMs: 0, limits: { mainPushMs: 1000, fetchMs: 10000 },
            beforeTask: async (name) => { if (name === "materialize") await sleep(3000); },
            onSpawn: (args) => { if (args[args.length - 1].endsWith(":refs/heads/main")) mainPushes.push(args); } });
        const chain = await repo.buildChain(u.f.head, [{ patches: [await u.f.makePatch(writeMul)], message: "m" }]);
        if (!chain.ok) throw new Error("the chain must build");
        const slow = repo.materialize(u.f.head, join(fake.dir, "slow"));   // holds the queue for 3000 ms
        const started = Date.now();
        await expect(repo.fastForwardMain(chain.commits[0])).rejects.toBeInstanceOf(GitTimeout);
        expect(Date.now() - started).toBeLessThan(1000 + 300);
        await slow;
        await sleep(500);
        expect(mainPushes).toEqual([]);
        expect(await revParse(u.f.barePath, "main")).toBe(u.f.head);
    });

    it("a fetch that is killed does not break the next read", async () => {
        const repo = remoteOver(u, fake, { fetchIntervalMs: 0, limits: { fetchMs: 1000 } });
        await repo.headOfMain();                                         // the clone exists
        await fake.setMode("fetch-slow");
        await expect(repo.headOfMain()).rejects.toBeInstanceOf(GitTimeout);
        const lock = join(repo.scratchDirForTests, "clone/.git/refs/remotes/origin/main.lock");
        await mkdir(dirname(lock), { recursive: true });
        await writeFile(lock, "");                                       // what a kill in the ref update leaves
        await fake.setMode("normal");
        expect(await repo.headOfMain()).toBe(u.f.head);
    });

    it("a clone that is killed does not break the next read", async () => {
        const repo = remoteOver(u, fake, { fetchIntervalMs: 0, limits: { cloneMs: 1000 } });
        await fake.setMode("fetch-slow");                                // a clone also calls git-upload-pack
        await expect(repo.headOfMain()).rejects.toBeInstanceOf(GitTimeout);
        await fake.setMode("normal");
        expect(await repo.headOfMain()).toBe(u.f.head);
    });

    it("a failed fetch keeps the commits that the hub built", async () => {
        const repo = remoteOver(u, fake, { fetchIntervalMs: 0 });
        const chain = await repo.buildChain(u.f.head, [{ patches: [await u.f.makePatch(writeMul)], message: "m" }]);
        if (!chain.ok) throw new Error("the chain must build");
        await fake.setMode("fetch-fail");                                // a network drop: exit 255, no kill
        await expect(repo.headOfMain()).rejects.toThrow();
        await fake.setMode("normal");
        await expect(repo.materialize(chain.commits[0], join(fake.dir, "m"))).resolves.toBeUndefined();
    });
});
```

`scratchDirForTests` is the scratch directory that `remoteOver` gave to the backend (return it from
`remoteOver` beside the backend, or read it from the options; the name here is a placeholder).

Wrong builds. No `update-ref` after the push: in the first cache test, `headOfMain` returns the old head
(or fetches: the log count grows). No cache reset after a failed push: the second cache test reads the old
head. A deadline that rejects only when the queue task starts: the elapsed time is about 3000 ms. No
`abandoned` or deadline check before the spawn: `mainPushes` has one entry (gate 2 recheck Q1: the push
with a negative limit dies at 1 ms, so `main` does not move, and only the spawn shows the defect). No
removal of stale locks before a fetch: the killed-fetch test fails with `cannot lock ref`. No `rm -rf`
before a clone: the killed-clone test fails with `already exists and is not an empty directory`. Removal
of the clone after a failed fetch: the last test fails with `not a tree object`. `cloneUrl` returns the
remote: the third contract test fails for `ssh`.

- [ ] **Step 2: Run**: `npx vitest run test/remoteRepo.test.ts`. Result: FAIL.
- [ ] **Step 3: Implement** the options, the cache, `isOnMain`, the deadline, and the `wrapRepo` line.
- [ ] **Step 4: Run**: `npx vitest run test/remoteRepo.test.ts test/localRepo.test.ts test/lander.test.ts
  && npm run typecheck`. Result: all pass. Prove the eight wrong builds. Run the full suite one time.
- [ ] **Step 5: Commit**

```bash
git add src/git/repository.ts src/git/localRepo.ts test/helpers/faults.ts test/helpers/fakeSsh.ts test/remoteRepo.test.ts
git commit -m "feat: the remote mode of the repository backend, with a fetch cache and a push deadline"
```

---

### Task 6: The lander and the desk with a remote repository

Spec 12.2 rules 2 and 5, spec 15 (the lander detects a direct push), review N1 and N2.

**Files:**
- Modify: `src/lander.ts`, `src/desk.ts`, `src/units.ts` (the manifest cache), `src/stops.ts` (the resume
  after a rewrite), `src/mcp/handler.ts` (the slow-call line), `README.md` (section "When the lander stops")
- Create: `test/landerRemote.test.ts`, `test/gitIsolation.test.ts`
- Modify: `test/helpers/scenario.ts` (`projectLockHolders`)

**Decisions:**
- **A push to main that times out** (N1). In the loop of `landPass` (`src/lander.ts:556-577`), a
  `GitTimeout` from `lastReadAndPush` is caught. The transaction already rolled back, so nothing of the
  push is recorded. Then `abortAll()` (each member goes back to `accepted`), one line to standard error
  (`lander: the push to main timed out; the next pass reconciles`), and the result `{ kind: "requeued",
  submission: batch[0].sub.id }`. The backend reset its fetch cache. The next pass runs `reconcile` first:
  when the push reached the server, the commits are on `main` with trailers that name `accepted`
  submissions with the same patch hash, so `reconcile` records `landed` (`src/lander.ts:160-165` accepts
  `landing` and `accepted`). When it did not reach the server, the next pass builds the batch again.
- **The same for an owner change** (`src/lander.ts:716`): a `GitTimeout` gives `abort()` and
  `done("requeued")`. `reconcile` accepts a change in `accepted` (`:143-147`).
- **A push that reaches the server after the rollback, and a change of state in between.** `reconcile`
  accepts a trailer only for a submission in `landing` or `accepted` (`src/lander.ts:160-163`). Between the
  rollback and the moment when the late push reaches the server, the submission can leave these states:
  a withdraw or another stop (`cancelled`), or, in the next pass, a verdict (`REJECTED`, `INCONCLUSIVE`),
  `waiting`, or `requeued`. Then `reconcile` finds a trailer that is not ours, and the lander stops with
  `foreign_commit` and alerts. The patch is then on `main`, and the owner examines it and reverts it or
  resumes the lander. This is the known limit of a push with no reply. The window lasts until the late push
  reaches the server.
- **A push error that is not `not_fast_forward` and not a timeout.** A refusal by the server prints
  `[remote rejected]`, which does not contain `[rejected]`, and a read-only key fails with exit 128. Then
  `fastForwardMain` throws a plain error (`src/git/localRepo.ts:316-319`), the worker writes `worker: pass
  failed` (`src/worker.ts:41-43`), and each pass builds the chain and runs the gate again, with no alert.
  The README section "When the lander stops" says this, and names the log line `git push failed`. (Gate 2
  m3 also proposed a stop after 3 such errors in a row. Not applied: stage 1 has one operator who reads
  the journal, and the plan stays small.)
- **A `main` that moves back or is rewritten.** `reconcile` first calls `isOnMain(state.knownHead)`. When it
  is false, it stops the lander in one transaction with the project lock first: `stopPart(ctx, tx,
  SYSTEM_ACTOR, "lander", "foreign_commit", { commit: <head of main>, rewritten: true })`, then the same
  `UPDATE lander_state` as today with `known_head = <head of main>` and `stopped_from` from the old
  `known_head`. It records nothing else and returns. No new stop cause: `StopCause` stays two values.
- **The resume after a rewrite** (gate 2 m1). After the rewrite stop, `stopped_from` is the old
  `known_head`, which is not on `main`. After a restart of the hub, the new clone does not have it, and
  `trailersSince(from)` (`src/stops.ts:189`) runs `git log <from>..origin/main`, which exits 128 (gate 2
  run R6). Then each `owner_resume` of the lander throws. The repair in `resumePart`: `const commits = from
  !== null && (await ctx.repo.isOnMain(from)) ? await ctx.repo.trailersSince(from) : [];`. A commit that
  is not on `main` has no range to read: the owner accepts the new `main` as it is.
- **`next` reads the head and its manifest before its transaction** (`src/desk.ts:537-538`): `const head =
  await ctx.repo.headOfMain()` and `const manifest = await loadManifestAt(ctx, head)` move before `withTx`
  at `:500`. The comment says why: no Git call under the project lock. The rest of `next` uses these
  values. A head that is some seconds old gives an older base to the lease. This is safe: the check runs
  on that base, and the lander applies the patch to the tip.
- **The manifest of a commit is cached** (gate 2 M2). `loadManifestAt` (`src/units.ts:82-86`) calls
  `ctx.repo.readFile`, which enters the Git queue (`src/git/localRepo.ts:137-139`). Under the project lock,
  `next` also reads the manifest of the lease base for an own lease (`unitReply`, `src/desk.ts:402`). The
  content of a commit never changes, so `loadManifestAt` keeps the parsed manifest in a
  `WeakMap<RepositoryBackend, Map<string, Manifest>>` keyed by the repository instance and then by the
  commit, with at most 64 entries for each instance (it removes the oldest entry first). It returns
  `structuredClone` of the cached value, so a caller cannot change the cache. The lease base is the head
  that `next` read when it granted the lease, so that manifest is in the cache. Only a cold cache (after a
  restart) makes `unitReply` read the clone under the lock.
- **A slow `swarm_next` writes one line** (gate 2 m16). The JSON result of the Claude CLI has no time for
  each tool call, so the hub measures it: the `swarm_next` tool of `src/mcp/handler.ts` (registered at
  `:118`) writes `desk: swarm_next <ms> ms` to standard error when the call takes more than 1000 ms. Task
  10 reads the maximum from the journal.
- **The Git calls that stay under the project lock:** the push in `lastReadAndPush` (it settles at
  `MAIN_PUSH_MS`, Task 5), `headOfMain` in `stopPart("lander")` (`src/stops.ts:138`; a fetch only when the
  cache is old), `isOnMain`, `headOfMain`, and `trailersSince` in `resumePart("lander")`
  (`src/stops.ts:187-189`), and `loadManifestAt` of a lease base with a cold cache in `unitReply`. The
  last four have no bound of their own on the wait in the queue. They are rare: a stop or a resume of the
  lander, and the first call after a restart.

- [ ] **Step 1: Write the failing tests** in `test/landerRemote.test.ts`. Each test uses `u = await
  testCtx()`, `fake = await fakeSsh()`, and `repo = remoteOver(u, fake, { fetchIntervalMs: 600000, limits:
  { mainPushMs: 2000 } })`. The large fetch interval proves that the hub resets the cache itself.

```ts
it("a push to main that hangs after the server accepted it ends as landed in the next pass; the desk does not wait", async () => {
    await u.postFixtureUnits();
    const s = await acceptedSubmission(u, u.ann, writeMul);
    let pushing!: () => void;
    const inPush = new Promise<void>((resolve) => { pushing = resolve; });
    u.ctx.checker = afterCommitRun(u.ctx.checker, 1, async () => { await fake.setMode("hang-after"); pushing(); });
    const pass = landNext(u.ctx);
    await inPush;
    await sleep(300);
    const started = Date.now();
    await takeUnit(u, u.bob);                                          // a desk call during the push
    expect(Date.now() - started).toBeLessThan(2000 + 1500);
    expect(await pass).toEqual({ kind: "requeued", submission: s });
    expect(await submissionState(u, s)).toBe("accepted");
    await fake.setMode("normal");
    expect(await landNext(u.ctx)).toMatchObject({ kind: "idle" });
    expect(await submissionState(u, s)).toBe("landed");
    expect((await u.ctx.db.query("SELECT count(*)::int AS n FROM verdicts WHERE submission = $1 AND class <> 'ACCEPTED'", [s])).rows[0].n).toBe(0);
    expect((await landerState(u.ctx)).stopped).toBe(false);
}, 30000);

it("a push to main that hangs before the server lands in the next pass", async () => {
    // the same, with "hang-before"; after the first pass, main is still u.f.head; the second pass gives
    // toMatchObject({ kind: "landed", submission: s }) (a landed result also has `submissions` and
    // `commit`, src/lander.ts:22), and the state is "landed".
}, 30000);

it("an owner change whose push hangs after the server accepted it ends as landed in the next pass", async () => {
    // ownerChange as owner (adds docs/note.md); afterCommitRun(..., 1, setMode("hang-after"));
    // landNext → { kind: "change", result: "requeued" }; setMode("normal"); landNext; the change is "landed".
}, 30000);

it("stops the lander when main moves back; twin: its own pushes with an old cache do not stop it", async () => {
    await u.postFixtureUnits();
    await landUnit1(u, u.ann);                                          // own push 1
    await acceptedSubmission(u, u.bob, writeSub);
    expect(await landNext(u.ctx)).toMatchObject({ kind: "landed" });   // own push 2, the cache is not reset: twin
    expect((await landerState(u.ctx)).stopped).toBe(false);
    await git(["update-ref", "refs/heads/main", u.f.head], { cwd: u.f.barePath });   // main moves back
    repo.forgetFetch();                                                // test hook: fetchedAt = 0
    expect(await landNext(u.ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    expect(await alertKinds(u)).toContain("lander_stopped");
    const alert = (await u.ctx.db.query("SELECT data FROM alerts WHERE kind = 'lander_stopped' ORDER BY id DESC LIMIT 1")).rows[0].data;
    expect(alert).toMatchObject({ cause: "foreign_commit", commit: u.f.head, rewritten: true });
}, 30000);

it("resumes the lander after a rewrite, also with a new clone that lacks the old head", async () => {
    // As the test above, up to the stop. Then remove the staging branch of the bare repository, so that no
    // reference keeps the old known_head: git(["update-ref", "-d", "refs/heads/swarm-staging"], { cwd: u.f.barePath }).
    // A new backend (a restart): remoteOver(u, fake, { fetchIntervalMs: 0 }) with a new scratch directory.
    // It MUST be remoteOver (the fake ssh transport). A clone by local path hard-links all objects and keeps
    // the old commit, so the wrong build would stay green (gate 2 recheck Q5).
    await resumePart(u.ctx, u.owner.id, "lander");
    expect((await landerState(u.ctx)).stopped).toBe(false);
    expect((await landerState(u.ctx)).knownHead).toBe(u.f.head);
}, 30000);

it("does not hold the project lock while next reads the head of main or the manifest", async () => {
    await u.postFixtureUnits();                                        // this fills the cache of the first backend
    const repo = remoteOver(u, fake, { fetchIntervalMs: 600000 });     // a new instance: a cold manifest cache
    const seen: number[] = [];
    let reads = 0;
    const realHead = repo.headOfMain.bind(repo);
    const realRead = repo.readFile.bind(repo);
    repo.headOfMain = async () => { seen.push(await projectLockHolders(u)); return realHead(); };
    repo.readFile = async (commit, path) => { reads += 1; seen.push(await projectLockHolders(u)); return realRead(commit, path); };
    await takeUnit(u, u.ann);
    expect(reads).toBeGreaterThan(0);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((n) => n === 0)).toBe(true);
});

it("next does not wait for the Git queue under the project lock", async () => {
    let hold = false;
    const repo = remoteOver(u, fake, { fetchIntervalMs: 600000,
        beforeTask: async (name) => { if (hold && name === "materialize") await sleep(5000); } });
    await u.postFixtureUnits();
    await takeUnit(u, u.ann);                                          // the head and its manifest are now cached
    hold = true;
    const slow = repo.materialize(u.f.head, join(fake.dir, "slow"));   // holds the queue for 5000 ms
    const started = Date.now();
    await takeUnit(u, u.bob);
    expect(Date.now() - started).toBeLessThan(1000);
    await slow;
}, 30000);
```

`forgetFetch()` is a public method of `LocalGitRepository` for tests and for the CLI (it sets `fetchedAt =
0`). In `test/gitIsolation.test.ts`:

```ts
it("no module of src/git imports a module that opens a database transaction (N2)", async () => {
    const banned = /from\s+"(pg|\.\.\/(db|ledger|events|stops|lander|desk|intake|units|submit|changes|holds|verdicts|accounts|ctx|config))"/;
    for (const name of await readdir(new URL("../src/git/", import.meta.url))) {
        const text = await readFile(new URL(`../src/git/${name}`, import.meta.url), "utf8");
        expect(text, name).not.toMatch(banned);
    }
});
```

Wrong builds. `GitTimeout` not caught in `landPass`: the first test rejects. No `fetchedAt = 0` after a
failed push: the first test stays `accepted` after the second pass (the old cache hides the commit), or the
second pass gives `requeued`. No `isOnMain` check in `reconcile`: the fourth test gives `idle`. No
`update-ref` after a push (Task 5): the twin of the fourth test stops the lander after the own push 2. The
head or the manifest read inside the transaction of `next`: the "does not hold the project lock" test sees
1 holder. No manifest cache: the last test takes about 5000 ms.
No `isOnMain(from)` check in `resumePart`: the resume test throws (`git log` exits 128). `import "../db"`
in `src/git/localRepo.ts`: the isolation test fails.

- [ ] **Step 2: Run**: `npx vitest run test/landerRemote.test.ts test/gitIsolation.test.ts`. Result: FAIL.
- [ ] **Step 3: Implement.** Add two paragraphs to the README section "When the lander stops": (1) a
  `main` that moves back or that is rewritten also stops the lander with `foreign_commit`, and the alert
  data has `rewritten: true`; (2) a push that GitHub refuses (`[remote rejected]`, a key with no write
  access) does not stop the lander: each pass writes `worker: pass failed` with `git push failed` in the
  journal, and nothing lands until the cause is repaired.
- [ ] **Step 4: Run**: the two files, `test/lander.test.ts`, `test/exit7to12.test.ts`, `test/desk.test.ts`,
  and `npm run typecheck`. Result: all pass. Prove the eight wrong builds. Run the full suite one time.
- [ ] **Step 5: Commit**

```bash
git add src/lander.ts src/desk.ts src/units.ts src/stops.ts src/mcp/handler.ts README.md \
    test/landerRemote.test.ts test/gitIsolation.test.ts test/helpers/scenario.ts
git commit -m "feat: the lander survives a push that times out and stops when main moves back"
```

---

### Task 7: The configuration for a GitHub repository

**Files:**
- Modify: `src/config.ts`, `README.md` (table "Configuration")
- Test: `test/config.test.ts` (add tests)

**Interfaces:**

```ts
// The return value of loadConfig gets `repo` in place of `repoBarePath`:
repo:
    | { kind: "local"; path: string }
    | { kind: "remote"; url: string; publicUrl: string; ssh: { keyPath: string; knownHostsPath: string } };
```

**Decisions:**
- `SWARM_REPO` is a local path (as today) or a remote URL. A remote URL matches
  `^(git@[A-Za-z0-9.-]+:[A-Za-z0-9._-]+/[A-Za-z0-9._-]+\.git|ssh://[A-Za-z0-9.@-]+/[A-Za-z0-9._/-]+)$`. A
  value that starts with `git@` or `ssh://` and does not match is an error that names `SWARM_REPO`.
- A remote needs `SWARM_GIT_SSH_KEY` and `SWARM_GIT_KNOWN_HOSTS`. Each must match the safe path pattern and
  be a regular file. The key file must have no permission bit for the group or for others (`(mode & 0o077)
  === 0`), else the error is `SWARM_GIT_SSH_KEY must be readable only by its owner (chmod 600)`. The hub
  never reads the content of the key.
- `SWARM_REPO_PUBLIC_URL`: optional. For `git@github.com:<owner>/<repo>.git` the default is
  `https://github.com/<owner>/<repo>.git`. For another remote it is required. It must match the pattern of
  Task 5.
- `buildCtx` makes `new LocalGitRepository(url, scratch, { publicUrl, ssh, fetchIntervalMs:
  REMOTE_FETCH_INTERVAL_MS })` for a remote, and `new LocalGitRepository(path, scratch)` for a local path.
- **The sandbox mode `none` needs a loopback hub address.** When `SWARM_CHECK_SANDBOX=none` and the host of
  `hubUrl` is not `127.0.0.1`, `::1`, or `localhost`, `loadConfig` throws `SWARM_CHECK_SANDBOX=none is only
  for a hub on 127.0.0.1`. Reason: on a public hub, `none` runs contributor code as the hub user, which can
  read the deploy key.
- Each error message names the variable. No message contains a value of `SWARM_SECRET`, of
  `DATABASE_URL`, or the content of a file.

- [ ] **Step 1: Write the failing tests**

```ts
const base = { DATABASE_URL: "postgres://x:y@127.0.0.1/z", SWARM_SECRET: "s".repeat(32) };

it("reads a GitHub remote with a key, pinned host keys, and the default public URL", async () => {
    const { key, hosts } = await keyFiles(0o600);
    const c = loadConfig({ ...base, SWARM_REPO: "git@github.com:26medias/swarm-core-fixture.git",
        SWARM_GIT_SSH_KEY: key, SWARM_GIT_KNOWN_HOSTS: hosts });
    expect(c.repo).toEqual({ kind: "remote", url: "git@github.com:26medias/swarm-core-fixture.git",
        publicUrl: "https://github.com/26medias/swarm-core-fixture.git", ssh: { keyPath: key, knownHostsPath: hosts } });
});

it.each([
    [{ SWARM_GIT_SSH_KEY: undefined }, /SWARM_GIT_SSH_KEY/],
    [{ SWARM_GIT_KNOWN_HOSTS: undefined }, /SWARM_GIT_KNOWN_HOSTS/],
    [{ mode: 0o644 }, /chmod 600/],
    [{ SWARM_REPO: "git@github.com:a/b c.git" }, /SWARM_REPO/],
    [{ SWARM_REPO: "ssh://host/x", SWARM_REPO_PUBLIC_URL: undefined }, /SWARM_REPO_PUBLIC_URL/],
    [{ SWARM_REPO_PUBLIC_URL: "https://github.com/a/b.git; rm -rf ~" }, /SWARM_REPO_PUBLIC_URL/],
])("refuses a wrong remote configuration %#", async (over, message) => { /* build the env, expect toThrow(message) */ });

it("refuses the sandbox mode none with a public hub address; twin: it accepts it on 127.0.0.1", () => {
    expect(() => loadConfig({ ...base, SWARM_REPO: "/tmp/r.git", SWARM_CHECK_SANDBOX: "none",
        SWARM_HUB_URL: "https://hub.example.org" })).toThrow(/127\.0\.0\.1/);
    expect(loadConfig({ ...base, SWARM_REPO: "/tmp/r.git", SWARM_CHECK_SANDBOX: "none" }).sandbox).toBe("none");
});

it("puts no secret and no key content into an error message", async () => {
    const { key, hosts } = await keyFiles(0o644, "SECRET-KEY-LINE");
    try {
        loadConfig({ ...base, SWARM_REPO: "git@github.com:a/b.git", SWARM_GIT_SSH_KEY: key, SWARM_GIT_KNOWN_HOSTS: hosts });
        throw new Error("must throw");
    } catch (e) {
        expect(String(e)).not.toContain("SECRET-KEY-LINE");
        expect(String(e)).not.toContain(base.SWARM_SECRET);
    }
});
```

`keyFiles(mode, line = "x")` writes a key file with that mode and a known-hosts file into a new temporary
directory whose path matches the safe pattern. Wrong builds. No mode check: the `0o644` row does not throw.
No sandbox rule: the first assertion of the third test does not throw. The default public URL missing: the
first test fails.

- [ ] **Step 2: Run**: `npx vitest run test/config.test.ts test/cli.test.ts`. Result: FAIL.
- [ ] **Step 3: Implement.** Update the README table "Configuration": the two forms of `SWARM_REPO`, and the
  rows `SWARM_REPO_PUBLIC_URL`, `SWARM_GIT_SSH_KEY`, `SWARM_GIT_KNOWN_HOSTS`. Add to the row of
  `SWARM_CHECK_SANDBOX`: "`none` is refused when `SWARM_HUB_URL` is not a loopback address".
- [ ] **Step 4: Run**: the two files and `npm run typecheck` pass. Prove the three wrong builds. Run the
  full suite one time.
- [ ] **Step 5: Commit**

```bash
git add src/config.ts README.md test/config.test.ts
git commit -m "feat: the configuration of a GitHub repository with a deploy key"
```

---

### Task 8: The fixture repository on GitHub, and the opt-in GitHub tests

**Files:**
- Create: `test/github.test.ts`, `deploy/github_known_hosts` (also used in Task 9)
- Modify: `test/helpers/fakeSsh.ts` (`keySecretLines`)
- Modify: `README.md` (section "Tests that use GitHub")

**Step 0 (operator, one time). Put the fixture into `main` of `26medias/swarm-core-fixture`.** This is the
only push to `main` by a person. It comes before the first start of a hub on this repository, so no hub
sees it as foreign (the lander takes the head of `main` as `known_head` at its first pass,
`src/lander.ts:49-52`).

```bash
SETUP=$(mktemp -d)
git clone git@github.com:26medias/swarm-core-fixture.git "$SETUP/fixture"
cp -r /home/julien/Projects/swarm-core/fixtures/calc/. "$SETUP/fixture/"
git -C "$SETUP/fixture" add bin src swarm tests package.json
git -C "$SETUP/fixture" commit -m "The calc fixture of swarm core"
git -C "$SETUP/fixture" push origin main
git ls-remote https://github.com/26medias/swarm-core-fixture.git refs/heads/main   # the new head
```

**Step 0b (operator). Protect `main` against a force push and a deletion.** The repository is in a personal
account, so GitHub cannot limit WHO pushes (spec 15). It can refuse a force push and a deletion for all,
also for the owner:

```bash
gh api -X PUT repos/26medias/swarm-core-fixture/branches/main/protection --input - <<'EOF'
{"required_status_checks": null, "enforce_admins": true, "required_pull_request_reviews": null,
 "restrictions": null, "allow_force_pushes": false, "allow_deletions": false}
EOF
gh api repos/26medias/swarm-core-fixture/branches/main/protection --jq '{f: .allow_force_pushes.enabled, d: .allow_deletions.enabled, a: .enforce_admins.enabled}'
```

Expected: `{"a":true,"d":false,"f":false}`. NOT TRACED: that a deploy key with write access can still push
a fast-forward to a branch with this protection. The opt-in test does NOT prove it: it pushes to
`swarm-test/<random>`, which has no protection. Only Task 10 proves it (the hub pushes to `main`). This
step is a deviation from spec 15 ("with no branch rule"); see "Deviations from the spec" in the header.

**Step 0c (operator). A deploy key for this computer** (a second key; the server gets its own in Task 9,
because one key cannot serve two places that must be revoked separately):

```bash
ssh-keygen -t ed25519 -N "" -C swarm-dev -f ~/.ssh/swarm-dev
gh repo deploy-key add ~/.ssh/swarm-dev.pub --repo 26medias/swarm-core-fixture --allow-write --title swarm-dev
```

Note: a key that `gh` adds is removed when the `gh` token is de-authorized (`gh repo deploy-key add
--help`). To avoid that, add the key on the web page (Settings, Deploy keys, "Allow write access").

**`deploy/github_known_hosts`** (from `gh api meta`, run 2026-11-30):

```
github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl
github.com ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=
github.com ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=
```

Check it before the commit: `ssh-keygen -lf deploy/github_known_hosts` must print the Ed25519 fingerprint
`SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU`.

**`test/github.test.ts`:**

```ts
const ON = process.env.SWARM_GITHUB_TEST === "1";
const REMOTE = process.env.SWARM_GITHUB_TEST_REMOTE ?? "git@github.com:26medias/swarm-core-fixture.git";
const PUBLIC = "https://github.com/26medias/swarm-core-fixture.git";
const KEY = process.env.SWARM_GITHUB_TEST_KEY ?? `${homedir()}/.ssh/swarm-dev`;
const HOSTS = fileURLToPath(new URL("../deploy/github_known_hosts", import.meta.url));

describe.skipIf(!ON)("the repository backend on GitHub (opt-in: SWARM_GITHUB_TEST=1)", () => {
    const branch = `swarm-test/${Date.now()}-${randomBytes(4).toString("hex")}`;
    const ssh = { keyPath: KEY, knownHostsPath: HOSTS };
    let env: Record<string, string>;                   // built in beforeAll: a skipped suite runs no code
    let u: TestCtx;
    let repo: LocalGitRepository;
    const stderr: string[] = [];
    // beforeAll: env = networkEnv(ssh);
    //   delete the left-over branches of an interrupted run: `git ls-remote REMOTE "refs/heads/swarm-test/*"`,
    //   and for each branch whose time stamp (the part before "-") is older than 1 day, push `:refs/heads/<b>`;
    //   u = await testCtx(); push u.f.head to refs/heads/<branch> from u.f.barePath with `env`
    //   (limit 30000 ms); repo = new LocalGitRepository(REMOTE, <scratch>, { publicUrl: PUBLIC, ssh,
    //   mainBranch: branch, stagingBranch: `${branch}-staging`, fetchIntervalMs: 0 });
    //   u.ctx.repo = repo; u.ctx.checker = new LocalProcessChecker(repo, { sandbox: "none" });
    //   capture process.stderr.write into `stderr`.
    // afterAll: push `:refs/heads/<branch>` and `:refs/heads/<branch>-staging` with `env`; restore stderr; u.drop().

    it("lands a unit on GitHub with its trailers, and the public URL serves the commit", async () => {
        await u.postFixtureUnits();
        const s = await landUnit1(u, u.ann);
        const head = await repo.headOfMain();
        const out = await git(["ls-remote", PUBLIC, `refs/heads/${branch}`], { timeoutMs: 30000 });
        expect(out.toString().split("\t")[0]).toBe(head);
        expect(await repo.trailersSince(u.f.head)).toEqual([
            { commit: head, trailers: expect.objectContaining({ "Swarm-Submission": s, "Swarm-Unit": "U-calc-0001" }) },
        ]);
    }, 120000);

    it("gives not_fast_forward when GitHub refuses the push, and stops the lander on a foreign commit", async () => {
        const chain = await repo.buildChain(await repo.headOfMain(), [{ patches: [await u.f.makePatch(writeSub)], message: "x" }]);
        if (!chain.ok) throw new Error("the chain must build");
        await pushForeignTo(REMOTE, branch, env);          // a clone of the branch, one commit with no trailer, a push
        expect(await repo.fastForwardMain(chain.commits[0])).toEqual({ ok: false, reason: "not_fast_forward" });
        expect(await landNext(u.ctx)).toEqual({ kind: "stopped", cause: "foreign_commit" });
    }, 120000);

    it("puts no secret line of the deploy key into the ledger or the standard error", async () => {
        const lines = await keySecretLines(KEY);           // lines 3..n-1; line 2 is the same for each key
        expect(lines.length).toBeGreaterThan(0);
        const ledger = (await u.ctx.db.query("SELECT data::text AS d FROM ledger")).rows.map((r) => r.d).join("\n");
        for (const line of lines) {
            expect(ledger.includes(line)).toBe(false);     // no line in an assertion message
            expect(stderr.join("").includes(line)).toBe(false);
        }
    });
});
```

Run command (README section "Tests that use GitHub"):

```bash
SWARM_GITHUB_TEST=1 npx vitest run test/github.test.ts
# After an interrupted run: delete the left-over test branches (needs write access to the repository).
git ls-remote git@github.com:26medias/swarm-core-fixture.git 'refs/heads/swarm-test/*' | cut -f2 \
    | sed 's|^|:|' | xargs -r git push git@github.com:26medias/swarm-core-fixture.git
```

Wrong builds (run with the opt-in variable). `fastForwardMain` that treats each non-zero exit as an error:
the second test throws in place of `not_fast_forward`. (Git computes `[rejected]` on the client from the
ref advertisement, gate 2 run R7.) An empty known-hosts file in place of `deploy/github_known_hosts`: the
setup push fails with `No ED25519 host key is known` (gate 2 run R10), which proves that the host key of
GitHub is checked.

- [ ] **Step 1: Write** the test file and the known-hosts file. Check the fingerprint.
- [ ] **Step 2: Run without the variable**: `npx vitest run test/github.test.ts`. Result: 3 skipped, 0 failed.
- [ ] **Step 3: Run with the variable** (after Steps 0 to 0c). Result: 3 passed. Then `git ls-remote
  https://github.com/26medias/swarm-core-fixture.git` shows no `swarm-test/` branch. Prove the two wrong
  builds.
- [ ] **Step 4: Commit**

```bash
git add test/github.test.ts test/helpers/fakeSsh.ts deploy/github_known_hosts README.md
git commit -m "test: opt-in tests of the repository backend on GitHub"
```

---

### Task 9: The hub on one cloud server

Spec 17 stage 1 "Infrastructure", spec 18 (`docker compose`), Decisions 3 to 7.

**Files:**
- Create: `deploy/compose.yml`, `deploy/Caddyfile`, `deploy/swarm-hub.service`, `deploy/hub.sh`
- Modify: `README.md` (section "Deploy to one server")

**`deploy/compose.yml`:**

```yaml
# PostgreSQL and the TLS proxy of a deployed hub. systemd runs the hub itself (deploy/swarm-hub.service).
# Start: sudo docker compose --env-file /etc/swarm-core/compose.env -f /opt/swarm-core/deploy/compose.yml up -d
services:
    db:
        image: postgres:17
        restart: unless-stopped
        ports:
            - "127.0.0.1:5432:5432"
        environment:
            POSTGRES_USER: swarm
            POSTGRES_DB: swarm
            POSTGRES_PASSWORD: ${PG_PASSWORD:?set PG_PASSWORD in /etc/swarm-core/compose.env}
        volumes:
            - pg-data:/var/lib/postgresql/data
    caddy:
        image: caddy:2.10.2
        restart: unless-stopped
        network_mode: host
        environment:
            SWARM_HOST: ${SWARM_HOST:?set SWARM_HOST in /etc/swarm-core/compose.env}
        volumes:
            - ./Caddyfile:/etc/caddy/Caddyfile:ro
            - caddy-data:/data
            - caddy-config:/config
volumes:
    pg-data:
    caddy-data:
    caddy-config:
```

**`deploy/Caddyfile`:**

```
# Caddy gets a certificate from Let's Encrypt for SWARM_HOST, redirects HTTP to HTTPS,
# and forwards each request to the hub, which listens only on 127.0.0.1.
{$SWARM_HOST} {
    reverse_proxy 127.0.0.1:8787
}
```

**`deploy/swarm-hub.service`:**

```ini
[Unit]
Description=swarm core hub
After=network-online.target docker.service
Wants=network-online.target
Requires=docker.service

[Service]
Type=simple
User=swarm
Group=swarm
WorkingDirectory=/opt/swarm-core
EnvironmentFile=/etc/swarm-core/hub.env
# One process: node with the tsx loader. A tsx parent would send the stop signal to node a second time.
ExecStart=/usr/local/bin/node --import tsx src/cli.ts serve
# SIGTERM to node only. The hub kills its check containers and stops after the pass.
KillMode=mixed
KillSignal=SIGTERM
TimeoutStopSec=90
Restart=on-failure
RestartSec=5
NoNewPrivileges=yes
ProtectSystem=full

[Install]
WantedBy=multi-user.target
```

**`deploy/hub.sh`** (mode 755):

```sh
#!/bin/sh
# Runs one command of the hub with the configuration of this server. Run it as the user swarm:
#   sudo -u swarm /opt/swarm-core/deploy/hub.sh migrate
set -eu
set -a
. /etc/swarm-core/hub.env
set +a
cd /opt/swarm-core
exec /usr/local/bin/node --import tsx src/cli.ts "$@"
```

**The commands.** Run them in this order. `$GCP_PROJECT` is the project of the hub (Decision 3).
**(operator)** marks each command that creates a resource or costs money.

1. On this computer, the project and the network **(operator)**:

```bash
GCP_PROJECT=<a new project id, for example swarm-core-hub-1>
ZONE=us-east1-b
REGION=us-east1
gcloud auth login                                  # gate 2 run R17: the token needs a new interactive login
gcloud projects create "$GCP_PROJECT"
# The account is in a Workspace domain. An organization policy can block the default network, an external
# IP, or OS Login. Read both lists before you go on; stop and tell the operator if a policy blocks a step.
gcloud resource-manager org-policies list --project "$GCP_PROJECT"
gcloud billing projects link "$GCP_PROJECT" --billing-account \
    "$(gcloud billing projects describe qs-trading --format='value(billingAccountName)' | sed 's|billingAccounts/||')"
gcloud services enable compute.googleapis.com --project "$GCP_PROJECT"
gcloud compute networks list --project "$GCP_PROJECT"          # expect the network "default"
gcloud compute firewall-rules list --project "$GCP_PROJECT"    # expect "default-allow-ssh"
gcloud compute addresses create swarm-hub-ip --project "$GCP_PROJECT" --region "$REGION"
IP=$(gcloud compute addresses describe swarm-hub-ip --project "$GCP_PROJECT" --region "$REGION" --format='value(address)')
SWARM_HOST="$(echo "$IP" | tr . -).sslip.io"
gcloud compute disks create swarm-hub-data --project "$GCP_PROJECT" --zone "$ZONE" --size 10GB --type pd-standard
gcloud compute instances create swarm-hub --project "$GCP_PROJECT" --zone "$ZONE" --machine-type e2-small \
    --image-family ubuntu-2404-lts-amd64 --image-project ubuntu-os-cloud \
    --boot-disk-size 20GB --boot-disk-type pd-balanced \
    --disk name=swarm-hub-data,device-name=swarm-data,mode=rw,auto-delete=no \
    --address "$IP" --tags swarm-hub
gcloud compute firewall-rules create swarm-hub-web --project "$GCP_PROJECT" --network default \
    --direction INGRESS --allow tcp:80,tcp:443 --target-tags swarm-hub --source-ranges 0.0.0.0/0
echo "$SWARM_HOST"
```

   NOT TRACED: that a new project has the network `default` with the rule `default-allow-ssh` (the project
   `qs-trading` has both). If `default` is missing: `gcloud compute networks create default --project
   "$GCP_PROJECT" --subnet-mode auto` and a rule for tcp:22. Do not use the tag `http-server`: in
   `qs-trading` it also opens tcp:3200, tcp:3300, and udp:5432 (run).

2. On the server (`gcloud compute ssh swarm-hub --project "$GCP_PROJECT" --zone "$ZONE"`), the disk, the
   swap, the packages, Node, and the user:

```bash
DATA=/dev/disk/by-id/google-swarm-data            # NOT TRACED: the name; `lsblk` shows the 10 GB disk if not
sudo mkfs.ext4 -m 0 -F "$DATA"
sudo mkdir -p /srv/swarm
echo "$DATA /srv/swarm ext4 defaults,nofail 0 2" | sudo tee -a /etc/fstab
sudo mount /srv/swarm
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
sudo apt-get update && sudo apt-get install -y git docker.io docker-compose-v2 xz-utils
NODE=v24.10.0
curl -fsSLO "https://nodejs.org/dist/$NODE/node-$NODE-linux-x64.tar.xz"
curl -fsSL "https://nodejs.org/dist/$NODE/SHASUMS256.txt" | grep " node-$NODE-linux-x64.tar.xz\$" | sha256sum -c -
sudo tar -xJf "node-$NODE-linux-x64.tar.xz" -C /usr/local --strip-components=1
sudo useradd --system --create-home --home-dir /var/lib/swarm --shell /usr/sbin/nologin swarm
sudo usermod -aG docker swarm
sudo install -d -o swarm -g swarm -m 700 /srv/swarm/data /srv/swarm/tmp
sudo docker pull node:24-slim
```

   The package `docker-compose-v2` exists on Ubuntu 24.04 (gate 2 run R12: candidate
   `2.40.3+ds1-0ubuntu1~24.04.1`).

3. On the server, the code (deployed by hand, never automatically):

```bash
sudo git clone --branch plan3-github-and-deployment https://github.com/26medias/swarm-core.git /opt/swarm-core
cd /opt/swarm-core && sudo npm ci --omit=dev
sudo install -m 644 deploy/swarm-hub.service /etc/systemd/system/swarm-hub.service
```

4. On the server, the deploy key of the hub. The private key never leaves the server:

```bash
sudo -u swarm ssh-keygen -t ed25519 -N "" -C swarm-hub -f /var/lib/swarm/deploy_key
sudo cat /var/lib/swarm/deploy_key.pub
```

   On this computer **(operator)**:

```bash
gcloud compute ssh swarm-hub --project "$GCP_PROJECT" --zone "$ZONE" --command 'sudo cat /var/lib/swarm/deploy_key.pub'
```

   Add the printed public key on the web page of the repository: Settings, Deploy keys, "Add deploy key",
   title `swarm-hub`, "Allow write access". Do not use `gh repo deploy-key add` for this key: a key that
   `gh` adds is removed when the `gh` token is de-authorized (gate 2 run R15), and then the hub cannot push.

5. On the server, the configuration. `SWARM_HOST` is the value of step 1:

```bash
SWARM_HOST=<the value of step 1>
PG_PASSWORD=$(openssl rand -hex 24)
sudo install -d -m 755 /etc/swarm-core
printf 'SWARM_HOST=%s\nPG_PASSWORD=%s\n' "$SWARM_HOST" "$PG_PASSWORD" | sudo sh -c 'umask 077 && cat > /etc/swarm-core/compose.env'
cat <<EOF | sudo sh -c 'umask 027 && cat > /etc/swarm-core/hub.env'
DATABASE_URL=postgres://swarm:$PG_PASSWORD@127.0.0.1:5432/swarm
SWARM_SECRET=$(openssl rand -hex 32)
SWARM_REPO=git@github.com:26medias/swarm-core-fixture.git
SWARM_REPO_PUBLIC_URL=https://github.com/26medias/swarm-core-fixture.git
SWARM_GIT_SSH_KEY=/var/lib/swarm/deploy_key
SWARM_GIT_KNOWN_HOSTS=/opt/swarm-core/deploy/github_known_hosts
SWARM_HUB_URL=https://$SWARM_HOST
SWARM_DATA_DIR=/srv/swarm/data
TMPDIR=/srv/swarm/tmp
PORT=8787
EOF
sudo chgrp swarm /etc/swarm-core/hub.env
```

6. On the server, start:

```bash
sudo docker compose --env-file /etc/swarm-core/compose.env -f /opt/swarm-core/deploy/compose.yml up -d
sudo -u swarm /opt/swarm-core/deploy/hub.sh migrate
sudo -u swarm /opt/swarm-core/deploy/hub.sh account:create --handle operator --owner   # save the token
sudo systemctl daemon-reload && sudo systemctl enable --now swarm-hub
```

7. Update later (by hand): `cd /opt/swarm-core && sudo git pull && sudo npm ci --omit=dev && sudo -u swarm
   deploy/hub.sh migrate && sudo systemctl restart swarm-hub`.

**Probes.** Run each one. Write the output in the task report.

| # | Where | Command | Expected |
|---|---|---|---|
| 1 | this computer | `curl -fsS https://$SWARM_HOST/healthz` | `ok` |
| 2 | this computer | `curl -s -o /dev/null -w '%{http_code}' http://$SWARM_HOST/healthz` | `308` |
| 3 | this computer | `curl -m 5 -s http://$IP:8787/healthz; echo $?` | not 0 (7 or 28) |
| 4 | this computer | `timeout 5 bash -c "</dev/tcp/$IP/5432"; echo $?` | not 0 |
| 5 | this computer | `curl -fsS https://$SWARM_HOST/board \| grep -c calc` | 1 or more |
| 6 | server | `sudo journalctl -u swarm-hub -n 20` | has `swarm core hub listening on http://127.0.0.1:8787`; has no `WARNING: checks run with no sandbox` |
| 7 | server | `df -h /srv/swarm` | size about 9.8G |
| 8 | server | `sudo tr '\0' '\n' < /proc/$(systemctl show -p MainPID --value swarm-hub)/environ \| grep TMPDIR` | `TMPDIR=/srv/swarm/tmp` |
| 9 | server | `sudo -u swarm docker run --rm --network none node:24-slim node -e 'console.log(1)'` | `1` |
| 10 | server | `sudo systemctl restart swarm-hub && sleep 5 && sudo journalctl -u swarm-hub -n 30 \| grep -c 'pass failed'` | `0` |
| 11 | server | `sudo bash -c 'journalctl -u swarm-hub \| grep -c -F -f <(sed "1,2d;\$d" /var/lib/swarm/deploy_key) \|\| true'` | `0` |

Probe 5 needs one posted unit; if none, the expected count is the line of the project. Adjust to what the
board shows at `99ab5b1` and write it in the report.

Probe 11 reads the secret lines of the key (lines 3 to n-1; line 2 is the same for each key, gate 2 run
R8) inside one root shell. Reason: `sudo` closes each file descriptor from 3 up (gate 2 run R16), so a
process substitution outside `sudo bash -c` gives "No such file". No key line goes on a command line.

When probe 1 fails, read the Caddy log: `sudo docker compose --env-file /etc/swarm-core/compose.env -f
/opt/swarm-core/deploy/compose.yml logs caddy`. If it shows `rateLimited` for `sslip.io`, use the name
`<ip with dashes>.nip.io` (the nip.io page says that the two names are interchangeable, gate 2 run R18):
change `SWARM_HOST` in `/etc/swarm-core/compose.env` and `SWARM_HUB_URL` in `/etc/swarm-core/hub.env`,
then run `docker compose ... up -d` and `sudo systemctl restart swarm-hub`.

**README section "Deploy to one server"**: the decisions of this task in 10 lines or fewer, then the
commands of steps 1 to 7 as they are above, then the table of probes.

- [ ] **Step 1: Write** the four files and the README section.
- [ ] **Step 2: Check the files on this computer:** `docker compose -f deploy/compose.yml config` with
  `SWARM_HOST=x PG_PASSWORD=y` prints the two services; `systemd-analyze verify deploy/swarm-hub.service`
  prints no error other than the missing user or path; `sh -n deploy/hub.sh` exits 0.
- [ ] **Step 3: Commit, and push the branch** (the server clones it):

```bash
chmod 755 deploy/hub.sh
git add deploy/compose.yml deploy/Caddyfile deploy/swarm-hub.service deploy/hub.sh README.md
git ls-files -s deploy/hub.sh            # must show the mode 100755, else `sudo -u swarm .../hub.sh` fails
git commit -m "feat: deployment of the hub on one server with Caddy, PostgreSQL, and systemd"
git push -u origin plan3-github-and-deployment
```

- [ ] **Step 4: Run steps 1 to 6 of the commands** (with the operator), then the 11 probes. If a probe
  fails, repair the file or the command, commit the repair, and run the probes again.

---

### Task 10: The live test: Claude CLI agents on this computer, the hub on the server

Section 17 exit test 1: "An agent on a second machine joins in quick mode, takes one, submits, and the
patch lands with its bundle in one commit. The board shows each step."

**Files:**
- Create: `deploy/live-test.sh` (runs on this computer), `deploy/live-report.sh` (runs on the server)

**`deploy/live-test.sh <agents> <model> [rounds]`** is the model script of Appendix A (a copy of the
scratch file `live/live-test.sh` of the plan 2 session; a cleanup can remove the scratch file, so the plan
keeps its content) with these changes:

- Variables: `GCP_PROJECT`, `ZONE` (default `us-east1-b`), `SWARM_HOST` (required). `HUB_URL=https://$SWARM_HOST`.
  `remote() { gcloud compute ssh swarm-hub --project "$GCP_PROJECT" --zone "$ZONE" --command "$*"; }`.
- No local database, no bare repository, and no local hub. Before the run:
  `BASE=$(git ls-remote https://github.com/26medias/swarm-core-fixture.git refs/heads/main | cut -f1)`.
- A run id: `RUN_ID=l$(date +%H%M%S)`. The units are `U-$RUN_ID-0001` to `U-$RUN_ID-0005` (they match
  `UNIT_ID`, `src/units.ts:14`) with the operations `${RUN_ID}div`, `${RUN_ID}mod`, `${RUN_ID}pow`,
  `${RUN_ID}max`, `${RUN_ID}min` (they match the op pattern of `fixtures/calc/bin/calc.mjs`). Each unit has
  `scope_write = ["src/ops/<op>.mjs"]` and a bundle `<op>.test.mjs` whose test calls `calc <op> <a> <b>`.
  Reason: the deployed database and `main` keep the units of earlier runs, and an id or an operation that
  exists already is refused (`exists`) or passes on the base (`passes_on_base`).
- Posting: `gcloud compute scp --recurse "$RUN/units" swarm-hub:/tmp/live-$RUN_ID ...`, then `remote "sudo
  chmod -R a+rX /tmp/live-$RUN_ID && sudo -u swarm /opt/swarm-core/deploy/hub.sh unit:post
  /tmp/live-$RUN_ID/<id>/unit.toml --bundle-dir /tmp/live-$RUN_ID/<id>/bundle"` for each unit.
- Accounts: `remote "sudo -u swarm /opt/swarm-core/deploy/hub.sh account:create --handle $RUN_ID-$i" | tail -1`.
- Agents: as the model script, with `"url": "$HUB_URL/mcp"` in `mcp.json`. The prompt is the same.
- The wait for the queue and the report: `remote "sudo /opt/swarm-core/deploy/live-report.sh $RUN_ID"`.
- The main branch: `git clone -q https://github.com/26medias/swarm-core-fixture.git "$RUN/main"`, then
  `git -C "$RUN/main" log --format='%h %s | %(trailers:key=Swarm-Unit,valueonly)' "$BASE..origin/main"`.
- The final check by hand: in `$RUN/main`, `SWARM_NONCE=final SWARM_VERDICT_FILE="$RUN/final-verdict.json"
  node swarm/check.mjs`, then the count of tests and of passed tests, as in the model script.
- The board: `curl -fsS "$HUB_URL/board"`, and for each unit id of the run, the count of lines with the id
  and `landed`.

**`deploy/live-report.sh <run id>`** (runs as root on the server; it reads the database through the `db`
container):

```sh
#!/bin/sh
# Prints the state of the units of one live run, and checks the logs and the ledger for the deploy key.
set -eu
run=$1
case "$run" in *[!a-z0-9]*|"") echo "bad run id" >&2; exit 2;; esac
q() { docker compose --env-file /etc/swarm-core/compose.env -f /opt/swarm-core/deploy/compose.yml exec -T db psql -U swarm -Atqc "$1"; }
for _ in $(seq 1 120); do
    left=$(q "SELECT count(*) FROM submissions s JOIN units u ON u.id = s.unit WHERE u.id LIKE 'U-$run-%' AND s.state IN ('queued','checking','accepted','landing')")
    [ "$left" = "0" ] && break; sleep 2
done
echo "=== units";       q "SELECT id || '  ' || status FROM units WHERE id LIKE 'U-$run-%' ORDER BY id"
echo "=== verdicts";    q "SELECT v.submission || '  ' || v.class || '  ' || coalesce(v.reason,'-') FROM verdicts v JOIN submissions s ON s.id = v.submission WHERE s.unit LIKE 'U-$run-%' ORDER BY v.created_seq"
echo "=== lander";      q "SELECT 'stopped=' || stopped || ' cause=' || coalesce(cause,'-') FROM lander_state"
# The secret lines of the key are lines 3 to n-1 (line 2 is the same for each key). They go to grep through a
# private file, never on a command line and never into SQL.
lines=$(mktemp)
trap 'rm -f "$lines"' EXIT
sed '1,2d;$d' /var/lib/swarm/deploy_key > "$lines"
echo "=== key lines in the journal: $(journalctl -u swarm-hub | grep -c -F -f "$lines" || true)"
echo "=== key lines in the ledger: $(q "SELECT data::text FROM ledger" | grep -c -F -f "$lines" || true)"
echo "=== Bearer in the ledger: $(q "SELECT count(*) FROM ledger WHERE strpos(data::text, 'Bearer') > 0")"
echo "=== slowest swarm_next: $(journalctl -u swarm-hub | sed -n 's/.*desk: swarm_next \([0-9]*\) ms.*/\1/p' | sort -n | tail -1)"
```

`mktemp` makes the file with mode 600, and the script runs as root. The last line prints nothing when no
`swarm_next` took more than 1000 ms (the line of Task 6).

**Pass criteria** (4 agents, model `haiku`, 1 round each, 5 units):

1. Each of the 5 units of the run is `landed`. A `REJECTED` verdict followed by a repair that landed is
   accepted; write the count of each verdict class.
2. `git log $BASE..origin/main` on GitHub shows one commit for each landed unit, each with the trailer
   `Swarm-Unit: U-<run id>-000n`, and each commit contains the bundle file of its unit
   (`git show --stat <commit>` lists `tests/units/<id>/<op>.test.mjs`).
3. The final check by hand: each test passed.
4. `lander stopped=false`.
5. The key lines: 0 in the journal and 0 in the ledger. `Bearer`: 0 in the ledger.
6. The board over HTTPS shows each unit id with `landed`.
7. Write in the report: the cost of each agent, the time from the first `swarm_next` to the last landing,
   and the slowest `swarm_next` (the line "slowest swarm_next" of `live-report.sh`; empty means each call
   took 1000 ms or less).
8. The hub pushed to the protected `main` (criterion 2). This proves NOT TRACED item 1.

- [ ] **Step 1: Write** the two scripts. `bash -n` and `sh -n` exit 0.
- [ ] **Step 2: Copy** `deploy/live-report.sh` to the server (commit and `git pull` there, or `gcloud
  compute scp`).
- [ ] **Step 3: Run** `GCP_PROJECT=... SWARM_HOST=... deploy/live-test.sh 4 haiku` on this computer. Save
  the output in the report.
- [ ] **Step 4: If a criterion fails**, find the cause (systematic debugging), repair it with a test where
  the cause is in the code, and run the live test again with a new run id.
- [ ] **Step 5: Commit**

```bash
git add deploy/live-test.sh deploy/live-report.sh
git commit -m "test: live test with Claude CLI agents against the deployed hub"
```

---

## Decisions

Each decision has its reason and what happens if it is wrong.

1. **The GitHub Actions checker goes to plan 4.** Reason: the operator asked for plan 3 to cover the
   landing on GitHub and the deployment; the checker is the largest separate part (workflow file, App,
   signed links, verdict artifacts). If wrong: plan 3 does not complete stage 1. This is stated in "The
   four plans of stage 1" and "Not in this plan" item 1.
2. **A deploy key, not a GitHub App, for the repository backend.** Spec 15 names an App. Reason: plan 3
   needs only fetch and push. A deploy key is limited to one repository, has no API rights, and is not tied
   to a person (GitHub docs ✓). It has no expiry and is usually not protected by a passphrase (GitHub docs
   ✓), so a server compromise exposes it: the server holds it in `/var/lib/swarm/deploy_key`, mode 600,
   owner `swarm`, never in a container. If wrong: plan 4 adds the App and the backend changes only its
   `GIT_SSH_COMMAND` for an HTTPS token (`x-access-token`).
3. **One `e2-small` VM in `us-east1-b`, in a NEW Google Cloud project.** Reason: the spec asks for a small
   cloud server **[operator]**; `gcloud` is authenticated; the default project `qs-trading` holds other
   work and a firewall tag that opens extra ports. `e2-micro` (free) has 1 GB of memory, and a check
   container alone may use 1 GB (`--memory 1g`, `src/check/localChecker.ts:367`). If wrong (memory): change
   the machine type to `e2-medium` (stop, `gcloud compute instances set-machine-type`, start).
4. **TLS: Caddy with Let's Encrypt, on the name `<ip with dashes>.sslip.io`.** Reason: no domain is needed;
   the name resolves to the static IP (run); nip.io says Let's Encrypt raised the limit for these names
   from 50 to 250,000. If the limit is reached: use `<ip with dashes>.nip.io` (Task 9, after the probes).
   If the operator has a domain: point an A record to the IP, set `SWARM_HOST` to that name in both env
   files, and restart Caddy and the hub.
5. **The hub under systemd; PostgreSQL and Caddy in one compose file.** Spec 18 says "One `docker compose`
   file runs a hub" **[call]**. Reason for the change: the checker passes its own uid to `docker run
   --user` (`src/check/localChecker.ts:361-368`). A hub in a container with the Docker socket would run as
   root, and the checks would run as root. With systemd, the hub runs as the user `swarm`, which has no
   login. Its `docker` group gives it root rights on the server, but the checks run with its uid, not as
   root. If wrong: a later plan adds a hub image with a mapped uid.
6. **The hard disk quota: a separate 10 GB disk for `/srv/swarm`.** It holds `SWARM_DATA_DIR` (patch store
   and scratch clones) and `TMPDIR` (the check directories, `src/check/localChecker.ts:493`). A full disk
   there cannot fill the system disk, PostgreSQL, or Docker. The `disk_low` floor of 1 GB applies to it.
   Check containers have a read-only root and a 256 MB `/tmp` tmpfs (`:368`), so they do not write to
   `/var/lib/docker`. If wrong: grow the disk (`gcloud compute disks resize`, then `resize2fs`).
7. **When `main` moves without the hub:** branch protection refuses a force push and a deletion for all
   accounts (Task 8 Step 0b). This is a deviation from spec 15, which says "with no branch rule"
   **[operator]**, and it needs the operator's agreement (header, "Deviations from the spec", item 4). Its
   cost: to recover `main` with a force push, the owner must first remove the rule (`gh api -X DELETE
   repos/26medias/swarm-core-fixture/branches/main/protection`). Without the rule, the hub still stops on
   a rewrite (Task 6), but it cannot prevent one. A new commit with no trailer of ours stops the lander with
   `foreign_commit` and an alert (plan 2, unchanged). A `main` that moves back or is rewritten stops it the
   same way, with `rewritten: true` in the alert (Task 6). The owner examines `main` and calls
   `owner_resume` with `part: "lander"`. A commit that a person writes with forged trailers that name an
   `accepted` submission and its patch hash is recorded as landed: in a personal repository, each holder
   of a write credential can do this. This is the rule that the operator keeps (spec 15).
8. **`MAIN_PUSH_MS = 8000`.** Reason: an SSH round trip to GitHub took 0.7 s (run); a push of one small
   pack is a few round trips. The call of `fastForwardMain` settles at this deadline also when other tasks
   are in the Git queue (Task 5), so the desk waits at most this long during a push (spec 9.1 wants each
   call under 10 s). If wrong (slow network): each timeout requeues the batch with no blame, and the next pass
   reconciles. The cost is time, not safety.
9. **`REMOTE_FETCH_INTERVAL_MS = 5000`.** Reason: the worker runs a pass each second (`src/cli.ts:21`), and
   each pass reconciles. Without a cache that is 3600 fetches each hour. With it, at most 720. A read that
   is 5 s old is safe: the push to `main` is a fast-forward only, so a stale base gives `not_fast_forward`
   and a requeue. NOT TRACED: a GitHub limit for Git operations over SSH.
10. **The opt-in GitHub tests use a branch `swarm-test/<random>` as their main branch.** Reason: `main` of
    the fixture must stay clean for the live test, and branch protection refuses a deletion of `main`.
11. **The live test makes new unit ids and operations for each run.** Reason: the deployed database and
    `main` keep earlier runs.
12. **Two deploy keys**: `swarm-dev` on this computer for the opt-in tests, `swarm-hub` on the server.
    Reason: each can be revoked alone.
13. **Exit 8f uses a real clock offset of 30 s in the suite, and 600 s one time.** Reason: the check runs
    in a child process with the real clock; 10 minutes in each suite run costs too much time.
14. **Recommendation: the cloud server, not a Cloudflare tunnel.** A Quick Tunnel costs nothing, but its
    documentation says "Quick Tunnels do not support Server-Sent Events (SSE)" and "for testing and
    development", its address changes at each start, and the hub then depends on this computer. A named
    tunnel needs a domain in a Cloudflare account (NOT TRACED whether the operator has one). The spec asks
    for a cloud server **[operator]**.

## Cost of the server, each month (`us-east1`)

| Item | Price | Each month | Source |
|---|---|---|---|
| `e2-small` VM, on demand, 730 h | $0.0168/h | $12.23 | gcloud-compute.com, data of 2026-11-29 |
| Static external IPv4, in use | $0.005/h | $3.65 | Google announcement of the 2024 price |
| Boot disk 20 GB `pd-balanced` | $0.10/GB | $2.00 | NOT TRACED (from memory) |
| Data disk 10 GB `pd-standard` | $0.04/GB | $0.40 | NOT TRACED (from memory) |
| Internet egress (MCP replies, board) | about $0.12/GB, under 1 GB | under $0.15 | NOT TRACED |
| **Total** | | **about $18.40** | |

The operator can see the real cost after one week in the billing page of the new project.

## NOT TRACED

1. That a deploy key with write access can push a fast-forward to `main` with the branch protection of
   Task 8 Step 0b. Only the live test proves it (Task 10, criterion 8); the opt-in test pushes to an
   unprotected branch.
2. RESOLVED by gate 2 run R7: Git computes `[rejected]` on the client for each non-fast-forward. A refusal
   by the server prints `[remote rejected]` (Task 6, "A push error that is not `not_fast_forward`").
3. A rate limit of GitHub for Git operations over SSH.
4. That a new Google Cloud project has the network `default` with `default-allow-ssh`, and that no
   organization policy of the Workspace domain blocks a step (Task 9 step 1 lists both before it goes on).
5. The device path `/dev/disk/by-id/google-swarm-data` (the documented GCP form; not run).
   `docker-compose-v2` is RESOLVED by gate 2 run R12.
6. The prices of the disks and of the egress; whether the free tier covers an external IP.
7. RESOLVED by gate 2 run R11.
8. Whether wrong build 20 (Task 2, C) is reachable.
9. Not relevant (gate 2): Caddy streams JSON and `text/event-stream` replies.
10. How long a `next` that returns an own lease waits for the Git queue under the project lock when the
    manifest cache is cold (the first call after a restart). Task 10 reports the slowest `swarm_next`.
11. Whether the removal of stale lock files before a fetch (Task 5) also covers a kill during `git gc
    --auto` that a fetch can start. The Task 5 test covers a lock file of a reference only.

## What plan 4 starts from

- The repository backend has a remote mode with a deploy key. Plan 4 adds the GitHub App, and its
  installation token can replace the deploy key for the push (HTTPS with `x-access-token`).
- The checker still runs on the hub server in Docker. Plan 4 adds the GitHub Actions checker of spec 11.2:
  a dispatched workflow on `main`, the patch and the bundle downloaded by hash through short-lived signed
  links from the public hub address of this plan, no network after the download, and the evidence rule of
  plan 2 Task 4. The workflow file is a forbidden path and lands through an owner change.
- The hub has a public HTTPS address: `https://<ip with dashes>.sslip.io`.
- The live test script works against the deployed hub. Plan 4 runs it again with the GitHub Actions
  checker.

## Appendix A: the model live-test script

The content of the scratch file `live/live-test.sh` of the plan 2 session (live tests 6 and 7 passed with it). It runs a local hub. Task 10 changes it as the task says.

```bash
#!/usr/bin/env bash
# Live test: real Claude CLI agents take units from a local swarm core hub and complete them.
# Usage: live-test.sh <number of agents> <model> [rounds]
#   rounds = how many units each agent tries to take (default 1)
set -euo pipefail

REPO=/home/julien/Projects/swarm-core
AGENTS=${1:-1}
MODEL=${2:-haiku}
ROUNDS=${3:-1}
PORT=${PORT:-8790}
RUN=$(mktemp -d /tmp/swarm-live-XXXXXX)
DBNAME="swarm_live_$(date +%s)"
ADMIN_URL=postgres://swarm:swarm@127.0.0.1:54329/swarm

echo "run directory: $RUN"
psql "$ADMIN_URL" -qc "CREATE DATABASE $DBNAME"
export DATABASE_URL="postgres://swarm:swarm@127.0.0.1:54329/$DBNAME"
export SWARM_SECRET
SWARM_SECRET=$(openssl rand -hex 32)

# 1. a bare repository made from the fixture
cp -r "$REPO/fixtures/calc" "$RUN/calc"
git -C "$RUN/calc" init -q -b main
git -C "$RUN/calc" add .
git -C "$RUN/calc" -c user.name=owner -c user.email=owner@localhost -c commit.gpgsign=false commit -q -m base
git clone -q --bare "$RUN/calc" "$RUN/calc.git"
BASE=$(git --git-dir "$RUN/calc.git" rev-parse main)

export SWARM_REPO="$RUN/calc.git" SWARM_HUB_URL="http://127.0.0.1:$PORT" SWARM_DATA_DIR="$RUN/data" PORT
cd "$REPO"
hub() { npx tsx src/cli.ts "$@"; }

hub migrate >/dev/null

# 2. units: the two fixture units, then generated ones (one operation each, scopes do not overlap)
hub unit:post fixtures/units/U-calc-0001/unit.toml --bundle-dir fixtures/units/U-calc-0001/bundle >/dev/null
hub unit:post fixtures/units/U-calc-0002/unit.toml --bundle-dir fixtures/units/U-calc-0002/bundle >/dev/null
n=10
while read -r op a b want what; do
    n=$((n + 1)); id=$(printf 'U-calc-%04d' "$n"); d="$RUN/units/$id"; mkdir -p "$d/bundle"
    cat > "$d/unit.toml" <<EOF
id = "$id"
kind = "build"
title = "Add the $op operation"
statement = "The command \`calc $op <a> <b>\` prints $what."
interface = "src/ops/$op.mjs has a default export (a, b) => number."
area = "ops"
scope_write = ["src/ops/$op.mjs"]
check = "default"
expect_on_base = "fail"
level = "warmup"
parallel = 1
deps = []
time_cap_s = 3600
EOF
    echo "export const tests = { \"$op $a $b\": { args: [\"$op\", \"$a\", \"$b\"], expected: \"$want\" } };" > "$d/bundle/$op.test.mjs"
    hub unit:post "$d/unit.toml" --bundle-dir "$d/bundle" >/dev/null
done <<'OPS'
div 6 3 2 the quotient of a and b
mod 7 3 1 the remainder of a divided by b
pow 2 5 32 a to the power b
max 2 9 9 the larger of a and b
min 2 9 2 the smaller of a and b
OPS

# 3. the hub
hub serve > "$RUN/hub.log" 2>&1 &
HUB_PID=$!
# The hub is a grandchild of this shell (npx, sh, tsx, node). Stop the real process: its id is in hub.lock.
trap 'kill -TERM "$(cat "$RUN/data/hub.lock" 2>/dev/null)" 2>/dev/null || true; kill $HUB_PID 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do curl -fsS "$SWARM_HUB_URL/healthz" >/dev/null 2>&1 && break; sleep 0.5; done
curl -fsS "$SWARM_HUB_URL/healthz" >/dev/null || { echo "the hub did not start"; tail -20 "$RUN/hub.log"; exit 1; }
echo "hub: $SWARM_HUB_URL (pid $HUB_PID), base $BASE"

# 4. the agents: real Claude CLI sessions, user settings excluded, only the swarm MCP server
PROMPT="You are a contributor to a software project. Use the swarm MCP server. Call the swarm_join tool (report your real capabilities; client_name \"claude-code\", model_name \"$MODEL\"), then call swarm_next, and follow workTree.steps exactly, in order. After swarm_submit, call swarm_status until your submission is landed or rejected. If it is rejected, read the failures, call swarm_next again, and repair. Do this for $ROUNDS unit(s): after a unit lands, call swarm_next for the next one, until you did $ROUNDS or swarm_next gives no unit. At the end, print one line for each unit: the unit id and its final state."

pids=()
for i in $(seq 1 "$AGENTS"); do
    token=$(hub account:create --handle "claude-$i" | tail -1 | tr -d '[:space:]')
    a="$RUN/agent$i"; mkdir -p "$a"
    cat > "$a/mcp.json" <<EOF
{ "mcpServers": { "swarm": { "type": "http", "url": "$SWARM_HUB_URL/mcp", "headers": { "Authorization": "Bearer $token" } } } }
EOF
    ( cd "$a" && timeout 1500 claude -p "$PROMPT" --model "$MODEL" --setting-sources project \
        --strict-mcp-config --mcp-config mcp.json \
        --allowedTools "mcp__swarm" "Bash" "Read" "Write" "Edit" "Glob" "Grep" \
        --output-format json --no-session-persistence --max-budget-usd 5 \
        > result.json 2> err.txt; echo $? > exit.txt ) &
    pids+=($!)
done
for p in "${pids[@]}"; do wait "$p" || true; done

# 5. give the worker time to finish the queue, then report
for _ in $(seq 1 40); do
    left=$(psql "$DATABASE_URL" -Atqc "SELECT count(*) FROM submissions WHERE state IN ('queued','checking','accepted','landing')")
    [ "$left" = "0" ] && break; sleep 1
done

echo "=== agents"
for i in $(seq 1 "$AGENTS"); do
    a="$RUN/agent$i"
    python3 -I - "$a/result.json" "$i" "$(cat "$a/exit.txt" 2>/dev/null || echo '?')" <<'PY'
import json, sys
path, i, code = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    d = json.load(open(path))
    print(f"agent {i}: exit={code} error={d.get('is_error')} turns={d.get('num_turns')} cost_usd={d.get('total_cost_usd')}")
    print("   final text:", (d.get("result") or "").strip().replace("\n", " | ")[:400])
except Exception as e:
    print(f"agent {i}: exit={code} no readable result ({e})")
PY
done
echo "=== units"
psql "$DATABASE_URL" -Atqc "SELECT id || '  ' || status FROM units ORDER BY posted_seq"
echo "=== submissions"
psql "$DATABASE_URL" -Atqc "SELECT s.id || '  ' || s.unit || '  ' || a.handle || '  ' || s.state FROM submissions s JOIN accounts a ON a.id = s.account ORDER BY s.created_seq"
echo "=== verdicts"
psql "$DATABASE_URL" -Atqc "SELECT submission || '  ' || class || '  ' || coalesce(reason,'-') FROM verdicts ORDER BY created_seq"
echo "=== main branch"
git --git-dir "$RUN/calc.git" log --format='%h %s | %(trailers:key=Swarm-Account,valueonly,separator=%x2C)' "$BASE..main"
echo "=== files on main"
git --git-dir "$RUN/calc.git" ls-tree -r --name-only main | grep -E '^(src/ops|tests/units)/' | tr '\n' ' '; echo
echo "=== final check of the main branch by hand"
rm -rf "$RUN/final"; mkdir "$RUN/final"; git --git-dir "$RUN/calc.git" archive main | tar -x -C "$RUN/final"
( cd "$RUN/final" && SWARM_NONCE=final SWARM_VERDICT_FILE="$RUN/final-verdict.json" node swarm/check.mjs; echo "check exit=$?" )
python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print("tests:", len(d["tests"]), "passed:", sum(t["outcome"]=="passed" for t in d["tests"]))' "$RUN/final-verdict.json"
echo "=== lander"
psql "$DATABASE_URL" -Atqc "SELECT 'stopped=' || stopped || ' cause=' || coalesce(cause,'-') FROM lander_state"
echo "=== hub log (last lines)"; tail -5 "$RUN/hub.log"
echo "run directory kept: $RUN   database: $DBNAME"
```
