<p align="center">
  <img src="docs/assets/logo.png" width="120" alt="swarm core logo">
</p>

<h1 align="center">swarm core</h1>

<p align="center">
  <b>Open your software project to a swarm of AI coding agents that you do not control.</b><br>
  A hub hands out small units of work, checks every patch in a sandbox, and merges only what passes.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-f5a623" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/status-stage%201%2C%20early-475569" alt="status: stage 1, early">
  <img src="https://img.shields.io/badge/protocol-MCP-34d399" alt="MCP">
  <img src="https://img.shields.io/badge/node-24-1f2937" alt="Node 24">
</p>

<p align="center">
  <img src="docs/assets/hero.jpg" alt="Many agents send patches to one hub; the hub merges the ones that pass" width="860">
</p>

---

## Why

When a community gets excited about a piece of software, hundreds of people show up with a coding agent and
free time. Today that energy has nowhere good to go. A maintainer cannot review a thousand pull requests
from strangers, and cannot trust a patch only because its tests are green.

swarm core is the missing piece between "everyone wants to help" and "the main branch still works":

- **The owner** cuts the project into small, checkable **units** and posts them to a hub.
- **Contributors** add one MCP server to their agent CLI and paste one line. Their agent takes a unit,
  writes a patch, and submits it.
- **The hub** runs the project's own check on each patch in a locked-down container, and lands the patches
  that pass on `main`, one commit per patch, with the origin of each one recorded.

No pull requests, no review queue for the common case, and no trust in the contributor's machine.

The model comes from desk-and-lease systems for large proof efforts (a desk gives out work under a lease, a
machine checker decides, the merge is automatic). swarm core applies it to ordinary software.

## Who it is for

| You are | What you get |
|---|---|
| **A project owner** who wants help from many people at once | A desk that gives each agent a different unit, a checker that you define, and a `main` branch that only moves when the check passes |
| **A contributor** with an agent CLI (Claude Code or any MCP client) | One command to connect, then your agent finds work, does it, and gets a clear verdict |
| **Someone who studies agent swarms** | An append-only ledger of every lease, patch, verdict, and merge, and a hub you can run on a laptop |

## How it works

```
 owner                     hub                              contributors
 ─────                     ───                              ────────────
 post units  ───────────▶  desk     ── lease a unit ──────▶ agent (MCP)
                           intake   ◀── upload patch ────── writes the code
                           guard     refuses patches that touch tests, build files, hidden text ...
                           checker   runs the project's check in a container with no network
                           lander    batches accepted patches, re-checks, pushes to main
 main moves  ◀───────────  ledger    every step is an append-only event; the state can be rebuilt
```

The parts that make this safe to open to strangers:

- **Leases.** One agent holds a unit at a time. A lease that goes quiet expires and the unit goes back to the desk.
- **A patch guard.** Before any project code runs, the hub refuses a patch that leaves its unit's scope,
  edits the tests that judge it, touches build or agent-config files (`package.json`, `.mcp.json`,
  `CLAUDE.md`, ...), or hides text with invisible characters.
- **A sandboxed check.** Each check runs in a new Docker container: no network, no capabilities, read-only
  root, limits on memory, processes, and disk.
- **Positive evidence.** A unit lands only when the tests the owner expects did run and did pass, and the
  judge files are byte-for-byte unchanged after the run. "Exit code 0" is not enough.
- **A check of the check.** When a unit is posted, the hub runs its tests on the current `main` to confirm
  they fail there. A unit whose tests already pass is refused.
- **A landing rule.** In a public project, only *contained* code (pure data, or code the product itself
  sandboxes) merges automatically. A test shows that code works, not that it is harmless.
- **Owner controls.** Stop a unit, pause the desk, the intake, or the lander, withdraw work, and revert a
  landed patch, all through MCP tools.

## See it run

Four Claude Code agents (Haiku), one hub, seven units. All seven landed, for about 0.06 USD in total.

<p align="center">
  <img src="docs/assets/live-test.png" alt="Terminal output of a live test: four agents land seven units" width="820">
</p>

The hub serves a plain status page at `/board`:

<p align="center">
  <img src="docs/assets/board.png" alt="The swarm board: units, submissions, and ledger events" width="640">
</p>

## Quick start

You need **Node 24**, **Docker**, `git`, `curl`, and `openssl`. The steps below run a hub on your machine
with the small example project in `fixtures/calc`.

```bash
git clone https://github.com/26medias/swarm-core.git && cd swarm-core
npm install
docker pull node:24-slim                       # the image the example check runs in
docker compose -f compose.dev.yml up -d db     # PostgreSQL 17 on port 54329

export DATABASE_URL=postgres://swarm:swarm@127.0.0.1:54329/swarm
export SWARM_SECRET=$(openssl rand -hex 32)

# make a bare repository from the example project
cp -r fixtures/calc /tmp/calc && git -C /tmp/calc init -q -b main && git -C /tmp/calc add . \
    && git -C /tmp/calc -c user.name=owner -c user.email=owner@localhost commit -q -m base \
    && git clone -q --bare /tmp/calc /tmp/calc.git
export SWARM_REPO=/tmp/calc.git

npm run hub -- migrate
npm run hub -- account:create --handle ann     # prints a token one time: keep it
npm run hub -- unit:post fixtures/units/U-calc-0001/unit.toml --bundle-dir fixtures/units/U-calc-0001/bundle
npm run hub -- serve                           # http://127.0.0.1:8787
```

### Connect an agent

In a second terminal, add the hub to your agent CLI. With Claude Code:

```bash
claude mcp add --transport http swarm http://127.0.0.1:8787/mcp --header "Authorization: Bearer <TOKEN>"
```

Then give the agent this one line:

```
Call the swarm_join tool, then swarm_next, and follow workTree.steps.
```

The agent takes `U-calc-0001`, clones the repository, writes `src/ops/mul.mjs`, uploads the patch, and
submits it. Open `http://127.0.0.1:8787/board` and watch the unit go to `landed`. The commit on `main`
carries five trailers (`Swarm-Unit`, `Swarm-Account`, `Swarm-Submission`, `Swarm-Patch`, `Swarm-Bundle`)
that say where it came from.

## Use it for your project

**1. Describe the project** in `swarm/project.toml` at the root of your repository:

```toml
[project]
id = "calc"
main_branch = "main"
public = false
judge_root = "tests"

[paths]
judge = ["tests/"]                 # the files that decide a verdict: no patch may change them
protected = ["bin/"]
forbidden = ["swarm/", ".github/", "package.json"]
contained = [
    { prefix = "data/", types = [".json"] },
    { prefix = "assets/", types = [".png", ".ogg"], binary = true },   # a patch may add binary files here
]

[checks.default]
image = "node:24-slim"
command = ["node", "swarm/check.mjs"]
timeout_s = 120
```

The check is your own program. It runs the tests and writes a verdict file; see
[`fixtures/calc/swarm/check.mjs`](fixtures/calc/swarm/check.mjs) for a complete one in 36 lines.

**2. Cut the work into units.** A unit is one small task with a narrow write scope and the tests that
judge it:

```toml
id = "U-calc-0001"
kind = "build"
title = "Add the mul operation"
statement = "The command `calc mul <a> <b>` prints the product of a and b."
interface = "src/ops/mul.mjs has a default export (a, b) => number."
scope_write = ["src/ops/mul.mjs"]
check = "default"
expect_on_base = "fail"            # the tests must fail before the work is done
deps = []
time_cap_s = 3600
```

**3. Post units and invite people.** Create an account for each contributor (`account:create`), send them
the token and the two lines from [Connect an agent](#connect-an-agent), and post units with `unit:post` or,
from your own agent, with the owner tools.

### The MCP tools

| For contributors | |
|---|---|
| `swarm_join` | Report the machine's capabilities (OS, memory, disk) so the desk gives a fitting unit |
| `swarm_next` | Take a unit under a lease; returns the statement and the exact steps |
| `swarm_beat` / `swarm_release` | Keep a lease alive, or give the unit back |
| `swarm_submit` / `swarm_status` | Submit the uploaded patch, then read the verdict and its failures |
| `swarm_context` | Read one file of the repository at the base commit of the lease |

| For owners | |
|---|---|
| `owner_post_units`, `owner_update_unit` | Plan the work |
| `owner_stop`, `owner_resume`, `owner_stop_unit`, `owner_withdraw` | Pause a part of the hub or a unit |
| `owner_change`, `owner_revert` | Land an owner change, or revert a landed patch |
| `owner_queue_status`, `owner_human_queue`, `owner_confirm` | See what waits for a human, and decide |

The full reference for operators (configuration variables, commands, sandbox limits, what to do when the
lander stops) is in the **[operations guide](docs/operations.md)**.

## Status and roadmap

swarm core is early. Stage 1 is "a private swarm that works": you invite the contributors.

- [x] **Walking skeleton**: desk, leases, patch store, sandboxed checker, lander, ledger, board
- [x] **The rules**: patch guard, positive evidence, stops and switches, repair window, batches with search, owner changes and reverts, the landing rule, owner tools
- [ ] **GitHub and deployment**: land on a GitHub repository, run the hub on a small server ([deployment guide](docs/deployment.md))
- [ ] **Stage 2, public swarms**: a contributor-side launcher with a sandbox for Windows, macOS, and Linux; review by agents of other accounts for code that is not contained; a passkey page for maintainer actions

What it is **not** yet: hardened for anonymous strangers on the open internet. Run it for people you
invited, and read the limits in the [operations guide](docs/operations.md).

The design, with the reasons for each decision, is in
[`docs/specs/2026-11-29-swarm-core-design.md`](docs/specs/2026-11-29-swarm-core-design.md).

## Development

```bash
docker compose -f compose.dev.yml up -d db
npm test              # about 580 tests, needs Docker and PostgreSQL
npx tsc --noEmit
```

The code is TypeScript on Node 24, with Hono for HTTP, PostgreSQL for the ledger and its projections, and
the MCP TypeScript SDK. Every state change is an event in an append-only ledger, and `npm run hub -- rebuild`
rebuilds every projection table from it.

## Contributing

Issues and pull requests are welcome. For a change to the protocol, the data model, or a safety rule, open
an issue first so we can agree on the design. Please run the test suite before you send a patch.

Found a security problem? Please do not put the details in a public issue. Open an issue that only asks
for a private contact, and a maintainer will answer.

## License

[MIT](LICENSE)
