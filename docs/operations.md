# Operations guide

This guide has the details of the hub for an operator: the check sandbox, the configuration, the commands,
the patch store, and what to do when the lander stops. For a first start, read the [README](../README.md).

## Quick start

You need Node (tested with 24), `git`, `curl`, `openssl`, and Docker.
Docker has two jobs. It runs PostgreSQL 17. It also runs the checks of the hub, each one in a new container.
The hub starts the container with `docker run --pull never`. It does not download an image.
Thus the image of the check must be on your machine before the first check. The fixture uses `node:24-slim`:

```bash
docker pull node:24-slim
```

A check in a container writes to two host directories: the work tree (`/work`) and the verdict directory
(`/verdict`). The hub must see the work tree after the run, so these are bind mounts and have no quota of
their own. While the container runs, the hub measures the disk use of the two directories with GNU `du`
(`du -sxP`, so it does not follow a symbolic link). The first measure starts with the container, and the
next one starts 250 ms after the end of the last one. The hub never changes a mode during the run. It
kills the container when `/work` grows more than `disk_mb` above its size before the run (default 4096 MB, see
[The limits](#the-limits)), or when `/verdict` holds more than 4 MB. The verdict is then `REJECTED` with the reason `resource` and the failure `disk_limit`.
This limit is soft: between two measures a check can write more (one interval of writes). The limit does not
see a file that the check deletes while it keeps the file open, or the contents of a directory that the check
makes unreadable. A measure that fails is unknown, and an unknown measure never kills a check. Thus the hub
also reads the free space of the file system of the check directories at each measure. When it is below 1 GB,
the hub kills the container, and the verdict is `FAULT` with the failure `disk_low`. When the limit and the
floor hit at the same measure, the verdict is `disk_limit`. In `docker` mode the hub needs GNU `du`, and the
checker does not start without it. A hard quota on the data directory and on the temporary directory of the
hub is a decision of the deployment.

Each check container has two labels: `swarm-core.check=1` and `swarm-core.hub=<hub id>`. The hub id is a
hash of the absolute data directory and the database URL, so it is stable for one hub and holds no secret.
At SIGINT or SIGTERM the hub kills its running check containers before it exits; a second signal kills them
again and the hub exits at once. A check that the stop ends is not a verdict: its submission goes back to
`queued`. When the hub dies with no clean-up (for example SIGKILL), its containers can stay. The next
`serve` with the same data directory and database removes them at the start, after it takes the lock. It does
not touch a container of another hub. A container has no time limit of its own: only the hub kills it.

To run the checks with no sandbox, set `SWARM_CHECK_SANDBOX=none`. Use this only for tests on your own
machine. The code of the project then runs as a process of the hub, with no isolation. The `serve` command
writes a warning when this setting is on.

```bash
npm install
docker compose -f compose.dev.yml up -d db
export DATABASE_URL=postgres://swarm:swarm@127.0.0.1:54329/swarm
export SWARM_SECRET=$(openssl rand -hex 32)
# a bare repository made from the fixture
rm -rf /tmp/calc /tmp/calc.git && cp -r fixtures/calc /tmp/calc && git -C /tmp/calc init -q -b main \
    && git -C /tmp/calc add . && git -C /tmp/calc -c user.name=owner -c user.email=owner@localhost commit -q -m base \
    && git clone -q --bare /tmp/calc /tmp/calc.git
export SWARM_REPO=/tmp/calc.git
npm run hub -- migrate
npm run hub -- account:create --handle ann          # prints the TOKEN one time
npm run hub -- unit:post fixtures/units/U-calc-0001/unit.toml --bundle-dir fixtures/units/U-calc-0001/bundle
npm run hub -- serve
```

`account:create` prints the token as the last line of its output, alone on that line.
A script can read it with `npm run hub -- account:create --handle ann | tail -1`.

In a second terminal, connect a real agent CLI and paste the start line:

```bash
claude mcp add --transport http swarm http://127.0.0.1:8787/mcp --header "Authorization: Bearer <TOKEN>"
# then, in the agent:  Call the swarm_join tool, then swarm_next, and follow workTree.steps.
```

Expected: the agent takes `U-calc-0001` and clones the repository into a directory with the name of the
unit and the seq of the lease (`U-calc-0001-1`). It writes `U-calc-0001-1/src/ops/mul.mjs`, uploads, and
submits. Each lease gets a new directory: a second unit, or the same unit again after a rejection, a release,
or an expiry (`U-calc-0001-2`), does not use the directory of an earlier lease. The page
`http://127.0.0.1:8787/board` shows the unit as `landed`, and
`git --git-dir /tmp/calc.git log -1 --format=%B` shows the five trailers (`Swarm-Unit`, `Swarm-Account`,
`Swarm-Submission`, `Swarm-Patch`, `Swarm-Bundle`).

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string |
| `SWARM_SECRET` | yes | Secret for lease tokens, 32 characters or more |
| `SWARM_REPO` | yes | The repository of the project. A path of a bare repository, or a remote URL: `git@<host>:<owner>/<name>.git` or `ssh://<host>/<path>`. A value that starts with `git@` or `ssh://` and has another form is an error. A remote needs `SWARM_GIT_SSH_KEY` and `SWARM_GIT_KNOWN_HOSTS` |
| `SWARM_REPO_PUBLIC_URL` | for a remote, if there is no default | The `https://` address that contributors clone. For `git@github.com:<owner>/<name>.git` the default is `https://github.com/<owner>/<name>.git`. Any other remote needs it |
| `SWARM_GIT_SSH_KEY` | for a remote | Absolute path of the private deploy key (a regular file, characters A-Z a-z 0-9 / . _ -). The file must have no permission for the group or for others (`chmod 600`). The hub never reads the content of the key: it gives the path to `ssh` |
| `SWARM_GIT_KNOWN_HOSTS` | for a remote | Absolute path of the file with the pinned host keys of the remote. `ssh` accepts no other host key. For GitHub, use `deploy/github_known_hosts` |
| `SWARM_HUB_URL` | no | Address that agents use to reach the hub. Default: `http://127.0.0.1:<PORT>` |
| `SWARM_DATA_DIR` | no | Directory for the patch store and the scratch clones. Default: `./data` |
| `PORT` | no | Port of the HTTP server. Default: `8787` |
| `SWARM_LEASE_MAX_UPLOADS` | no | The most patches that one lease can upload. Default: `20`. Over it the upload route answers `429` (`upload_limit`) |
| `SWARM_MAX_PATCH_BYTES` | no | The ceiling for the size of one patch. A `[limits] max_patch_bytes` of a project above it is cut to it when the manifest is read (the hub writes one log line). An owner change that sets a value above it is refused. A project with no value gets this one when it is below 200 MB. Default: `209715200` (200 MB). A larger patch gets `413` at the upload |
| `SWARM_MAX_FILE_BYTES` | no | The ceiling for the size of one file: `[limits] max_file_bytes` and `max_file_bytes` of a contained entry. A larger value is cut to it, as for `SWARM_MAX_PATCH_BYTES`. It also sets the process limits of `git apply` (see [The limits](#the-limits)). Default: `209715200` (200 MB) |
| `SWARM_BATCH_MAX_BYTES` | no | The most patch bytes of one batch of the lander. The lander adds submissions to a batch, oldest first, while the sum of their patch sizes stays under this value. It always takes one submission, also when that submission is larger. Default: `419430400` (400 MB) |
| `SWARM_LEASE_MAX_UPLOAD_BYTES` | no | The most bytes that one lease can upload. Default: `536870912` (512 MB). Over it: `429` (`upload_limit`) |
| `SWARM_STORE_MAX_BYTES` | no | The most bytes of all uploaded patches in the store (the bundles of the owner do not count). Default: `21474836480` (20 GB). Over it: `507` (`store_full`) |
| `SWARM_CHECK_MAX_MEMORY_MB` | no | The ceiling for `memory_mb` of a check. A larger value is cut to this one, and the hub writes one log line. Default: `4096` |
| `SWARM_CHECK_MAX_CPUS` | no | The ceiling for `cpus` of a check (a fraction is allowed, for example `1.5`). Default: `4` |
| `SWARM_CHECK_MAX_PIDS` | no | The ceiling for `pids` of a check. A larger value is cut to this one. Default: `4096` |
| `SWARM_CHECK_MAX_DISK_MB` | no | The ceiling for `disk_mb` of a check, the growth limit of `/work`. Default: `4096` |
| `SWARM_CHECK_SANDBOX` | no | Where the checks run. `docker` (the default): in a container, with no network. `none`: as a process of the hub, with no isolation. Use `none` only for tests on your own machine. `none` is refused when `SWARM_HUB_URL` is not a loopback address (`127.0.0.1`, `::1`, or `localhost`): on a public hub it would run contributor code as the hub user, which can read the deploy key. Each other value is an error |

## Commands

`npm run hub -- <command>`

- `migrate`: applies the database migrations. `serve` does not migrate by itself.
- `account:create --handle <handle> [--owner]`: makes an account and prints its token one time.
- `unit:post <unit.toml> [--bundle-dir <dir>]`: posts a unit. Each file of the directory is one bundle file.
- `rebuild`: rebuilds the projection tables from the ledger.
- `serve`: starts the HTTP server (it listens on `127.0.0.1`) and the worker. SIGINT and SIGTERM stop it cleanly.
  One hub serves a data directory: `serve` writes its process id to `<SWARM_DATA_DIR>/hub.lock`. A second
  `serve` with the same data directory stops with exit code 1 and changes nothing. When the process of the
  lock is gone (for example after a crash), the next `serve` takes the lock over. A clean stop removes it.

## The limits

The project owner sets the limits of the project in `swarm/project.toml`. The hub operator sets ceilings
with the variables above. The defaults are large, so that a project with textures, models, audio, and heavy
checks works with no setting. The rules that protect the judge and the hub do not change: no patch changes a
judge path, a patch stays in the write scope of its unit, a forbidden name is refused, a hidden character in
a text file or in any file name is refused, a check has no network, and a symbolic link, a submodule, or a
mode change is refused.

```toml
[paths]
contained = [
    { prefix = "data/", types = [".json"] },
    { prefix = "assets/", types = [".png", ".glb", ".ogg"], binary = true, max_file_bytes = 52428800 },
]

[limits]
max_file_bytes = 5242880        # a text file of a patch. Default: 5 MB
max_patch_bytes = 209715200     # one patch. Default: 200 MB. At most SWARM_MAX_PATCH_BYTES

[checks.default]
image = "node:24-slim"
command = ["node", "swarm/check.mjs"]
timeout_s = 120
memory_mb = 4096                # the memory of the container. Default: 4096
cpus = 4                        # Default: 4
pids = 512                      # the most processes. Default: 512
disk_mb = 4096                  # the growth of /work during the run. Default: 4096
```

- **Binary files.** An entry of `[paths] contained` has two optional keys: `binary` (default `false`) and
  `max_file_bytes` (default `52428800`, 50 MB). A patch can add, change, or delete a binary file only when its
  path matches a contained entry with `binary = true`, the file name ends with one of `types` of that entry,
  and the file has at most `max_file_bytes` bytes. Each other binary file is refused with the code `binary`
  (the code `file_type` for a wrong type, and `too_large` for a file that is too large). The longest matching
  prefix decides the entry. A binary file in a contained path is contained code for the landing rule.
  Git decides if a file is binary (a NUL byte in the first 8000 bytes). A file of a binary type that Git reads
  as text must obey the rules of a text file.
  The hub checks the type by extension and the size of a binary file. It decodes the file in one case: text that
  Git calls binary (a NUL byte, a stray byte, or UTF-16). A file is text for this rule when it starts with a UTF-16
  byte order mark, or when at most 1 % of its bytes (and at least 4) are not valid UTF-8. A hidden character in
  such a file is refused with the code `control_chars`. A real PNG, GLB, OGG, or WAV file has many invalid bytes, so
  it is not text. A file of a few ASCII bytes with a NUL byte is read as text. Do not list a code or text type
  (`.js`, `.json`, `.md`, and so on) in a binary entry: the hub writes a warning when it reads such a manifest.
- **Patches.** The patch format is `git diff --binary`, and the hub applies it with Git. The step lines that
  `swarm_next` gives to an agent write the patch to a file with `--binary` and upload it with `curl -T`.
- **Memory of the upload.** The upload route writes the body to a temporary file in the patch store as it
  arrives, and it counts and hashes the bytes on the way. It does not hold the patch in memory. A lease has one
  open upload at a time (a second one gets `429`), the open upload of a lease stops at the byte quota of the lease
  (`429`), and the stored blobs and the open uploads of all leases together stay inside `SWARM_STORE_MAX_BYTES`: a
  body over the free part is hashed and not written, and it passes only when the store already has its bytes (else `507`). A lease that is
  not active gets `409` before the hub reads the body. When the hub starts, it removes the `.tmp-*` files that a
  stop left in the store.
- **The apply of a patch.** The patch of a binary file can ask Git for much more memory and disk than its size
  (a `delta` hunk declares the size of its result inside the compressed data). So each `git apply` of the hub
  runs under `prlimit` (util-linux; the hub does not start without it). The address space is 2 x the patch size
  + 4 x the largest allowed file + 256 MiB. The file size limit is the largest allowed file + 1 MiB. The largest
  allowed file is the maximum of `[limits] max_file_bytes` and each `max_file_bytes` of a binary entry. A patch
  that makes Git stop at a limit is refused with the code `too_large` (a submission), `resource` with the failure
  `too_large` (in the lander), or `too_large` (an owner change). A failure of the apply that is not a limit
  and not a conflict (a full disk, no memory, no permission) is a fault of the hub: the check gives `FAULT`, the
  lander puts the batch back to the queue, and no verdict is recorded. Measure for a patch of 194 MiB with three random
  files of 50 MiB: Git used 511 MB of memory and needs at least 591 MiB of address space, and the limit is 844 MiB.
  A patch of binary files that are very compressible can inflate to more than the limit: the owner then must
  split it. The lander gives Git the files of the patch store, and it holds no patch in memory. A batch has at most
  `SWARM_BATCH_MAX_BYTES` of patches.
- **Check resources.** A value of `[checks.<name>]` above its ceiling is cut to the ceiling, and the hub
  writes one line to its log, for example `check "default": memory_mb 16384 to 4096 (cut to the ceilings of the
  hub)`. `cpus` has a lower bound of 0.01 (Docker refuses less). The free-space floor (1 GB, the failure
  `disk_low`) does not change.
- **Sizes of a deployment.** A server with a small disk or little memory needs lower ceilings. Set
  `SWARM_STORE_MAX_BYTES` below the free space of the data disk (the stored blobs and the open uploads together stay inside it),
  `SWARM_CHECK_MAX_MEMORY_MB` below the memory of the server, and `SWARM_MAX_PATCH_BYTES` and
  `SWARM_MAX_FILE_BYTES` so that 2 x patch + 4 x file + 256 MiB fits in the free memory. The directory `swarm/`
  is always forbidden for a swarm patch, also when the manifest omits it.

## The patch store

The hub keeps a record of each patch that a lease uploads, in the operational table `uploads`. When a lease
ends (submitted, released, or expired), the next pass of the worker removes each patch of that lease that no
submission references. A patch that a submission references, and the bundle of a unit, are never removed.
The patches of finished (`landed` or `rejected`) submissions stay on disk and are outside the store limit. The hub
never removes them. With patches near 200 MB, these files can fill the data disk: remove old ones by hand (the
repository keeps the landed content), or keep `SWARM_MAX_PATCH_BYTES` low.

## The limit of the ordered search

When a batch fails the gate, the lander searches the ordered batch for the first patch `i` where the patches `1..i` fail and the patches `1..i-1` pass. If patch 1 breaks the tests only when patch 2 is present, patch 2 is the suspect, although patch 1 is the cause. The run of patch 2 alone then passes, so this first rejection does not count against the account, but the next check of patch 2 on the new base can fail, and that rejection counts.

## When the lander stops

The lander stops in two cases. `foreign_commit`: it finds a commit on `main` that it did not make.
`base_fails`: the head of `main` alone fails the regression check (or the check faults). While it is
stopped, no submission lands. The checks of new submissions continue.

To see the cause, open the board (`/board`). It shows the line `lander: stopped (<cause>)`, and its table of
ledger events shows the event `project.lander_stopped`. The commit that stopped the lander is in the data of
that event:

```sql
SELECT time, data FROM ledger WHERE type = 'project.lander_stopped' ORDER BY seq DESC LIMIT 1;
```

A `main` that moves back or that someone rewrites (for example a force push to an older commit) also stops
the lander with `foreign_commit`. The hub sees this when its last known head is not on `main` any more.
The data of the alert and of the event then has `rewritten: true`, and `commit` is the new head of `main`.
When you resume, the hub accepts the new `main` as it is.

A push that GitHub refuses does not stop the lander. This covers `[remote rejected]` and a key with no
write access. Each pass then writes `worker: pass failed` in the journal, with `git push failed` in the
message. Nothing lands until you repair the cause (the key, or the rule of the branch).

The hub does not resume by itself. First examine the head of the main branch
(`git --git-dir "$SWARM_REPO" log main`), and repair it if necessary.

The normal way to resume is the owner tool `owner_resume` with `{ "part": "lander" }`. An owner calls it
through MCP. The tool reads `lander_state.stopped_from`, applies the effects of each revert that landed
while the lander was stopped, moves `known_head` to the commit that it read, clears `stopped_from`, and
records the event `project.resumed`.

The emergency way is a statement in the database of the hub. Use it only when the tool cannot run (for
example when no owner can reach the hub through MCP). Replace `<head of main>` with the commit that you
examined (`git --git-dir "$SWARM_REPO" rev-parse main`) and `<project id>` with the `id` of
`swarm/project.toml`:

```sql
UPDATE lander_state SET stopped = false, cause = NULL, known_head = '<head of main>', stopped_from = NULL WHERE project = '<project id>';
```

`lander_state` is an operational table: the statement writes no ledger event, and a rebuild does not touch it.
The statement does not apply the effects of a revert. The lander accepts each commit up to `known_head` as
the base, and the next pass of the worker lands again. Use the commit that you examined, not a later one:
the lander then checks each later commit as usual.

## Tests

```bash
docker compose -f compose.dev.yml up -d db
npm test
npm run typecheck
```

### Tests that use GitHub

The normal suite never uses the network. The file `test/github.test.ts` tests the repository backend on a
real GitHub repository. It runs only when `SWARM_GITHUB_TEST=1`. Without the variable, its 3 tests are skipped.

The tests need a repository (default: `26medias/swarm-core-fixture`) and a deploy key with write access on
this computer (default: `~/.ssh/swarm-dev`). Set `SWARM_GITHUB_TEST_REMOTE` and `SWARM_GITHUB_TEST_KEY` to use
other values. The host keys are pinned in `deploy/github_known_hosts`.

```bash
SWARM_GITHUB_TEST=1 npx vitest run test/github.test.ts
```

The tests never push to `main`. They push only to branches `swarm-test/<time>-<random>` and
`swarm-test/<time>-<random>-staging`, and delete them at the end. A run that starts deletes the branches
of an earlier interrupted run that are older than one day. To see whether a test branch is left:

```bash
git ls-remote https://github.com/26medias/swarm-core-fixture.git 'refs/heads/swarm-test/*'
```

After an interrupted run, delete the left-over test branches (this needs write access to the repository):

```bash
git ls-remote git@github.com:26medias/swarm-core-fixture.git 'refs/heads/swarm-test/*' | cut -f2 \
    | sed 's|^|:|' | xargs -r git push git@github.com:26medias/swarm-core-fixture.git
```
