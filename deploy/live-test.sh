#!/usr/bin/env bash
# Live test: real Claude CLI agents on this computer take units from the deployed hub and land them on GitHub.
# Usage: GCP_PROJECT=<project id> SWARM_HOST=<public name of the hub> deploy/live-test.sh <agents> <model> [rounds]
#   agents  the number of Claude CLI sessions (default 1)
#   model   the model of the agents (default haiku)
#   rounds  how many units each agent tries to take. Default: the units of the run divided by the agents, rounded
#           up (2 for 4 agents). With 1 round, 4 agents take only 4 of the 5 units.
# Other variables: ZONE (default us-east1-b).
# The hub, the database, and the repository are not started here: they are the deployed ones.
# The test posts 5 new units. Their ids and operations carry a run id, because the deployed database and the
# main branch keep the units of earlier runs.
set -euo pipefail
umask 077

AGENTS=${1:-1}
MODEL=${2:-haiku}
UNIT_COUNT=5
ROUNDS=${3:-$(((UNIT_COUNT + AGENTS - 1) / AGENTS))}
: "${GCP_PROJECT:?set GCP_PROJECT (the Google Cloud project of the hub)}"
: "${SWARM_HOST:?set SWARM_HOST (the public name of the hub, for example <ip with dashes>.sslip.io)}"
ZONE=${ZONE:-us-east1-b}
# The two variables below exist for a dry run against a local hub and a local repository.
HUB_URL=${HUB_URL:-https://$SWARM_HOST}
MAIN_URL=${SWARM_LIVE_MAIN_URL:-https://github.com/26medias/swarm-core-fixture.git}

# Runs one command on the hub server. The command text is one string.
remote() { gcloud compute ssh swarm-hub --project "$GCP_PROJECT" --zone "$ZONE" --command "$*"; }

RUN=$(mktemp -d "${TMPDIR:-/tmp}/swarm-live-XXXXXX")
RUN_ID=l$(date +%H%M%S)
echo "run directory: $RUN"
echo "run id: $RUN_ID, hub: $HUB_URL"

BASE=$(git ls-remote "$MAIN_URL" refs/heads/main | cut -f1)
[[ "$BASE" =~ ^[0-9a-f]{40}$ ]] || { echo "cannot read main of $MAIN_URL"; exit 1; }
echo "base: $BASE"

# 1. the 5 units of this run (one operation each, the scopes do not overlap)
UNIT_IDS=()
n=0
while read -r name a b want what; do
    n=$((n + 1))
    id=$(printf 'U-%s-%04d' "$RUN_ID" "$n")
    op="${RUN_ID}${name}"
    d="$RUN/units/$id"
    mkdir -p "$d/bundle"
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
    UNIT_IDS+=("$id")
done <<'OPS'
div 6 3 2 the quotient of a and b
mod 7 3 1 the remainder of a divided by b
pow 2 5 32 a to the power b
max 2 9 9 the larger of a and b
min 2 9 2 the smaller of a and b
OPS

# 2. post them on the server
gcloud compute scp --recurse --project "$GCP_PROJECT" --zone "$ZONE" "$RUN/units" "swarm-hub:/tmp/live-$RUN_ID"
remote "sudo chmod -R a+rX /tmp/live-$RUN_ID"
for id in "${UNIT_IDS[@]}"; do
    remote "sudo -u swarm /opt/swarm-core/deploy/hub.sh unit:post /tmp/live-$RUN_ID/$id/unit.toml --bundle-dir /tmp/live-$RUN_ID/$id/bundle" > /dev/null
done
remote "rm -rf /tmp/live-$RUN_ID"
echo "posted: ${UNIT_IDS[*]}"

# 3. the agents: real Claude CLI sessions, user settings excluded, only the swarm MCP server
PROMPT="You are a contributor to a software project. Use the swarm MCP server. Call the swarm_join tool (report your real capabilities; client_name \"claude-code\", model_name \"$MODEL\"), then call swarm_next, and follow workTree.steps exactly, in order. After swarm_submit, call swarm_status until your submission is landed or rejected. If it is rejected, read the failures, call swarm_next again, and repair. Do this for $ROUNDS unit(s): after a unit lands, call swarm_next for the next one, until you did $ROUNDS or swarm_next gives no unit. At the end, print one line for each unit: the unit id and its final state."

START=$(date +%s)
pids=()
for i in $(seq 1 "$AGENTS"); do
    # The token is the last line of the output. It goes only into the private file mcp.json of this run.
    token=$(remote "sudo -u swarm /opt/swarm-core/deploy/hub.sh account:create --handle $RUN_ID-$i" | tail -1 | tr -d '[:space:]')
    [[ -n "$token" ]] || { echo "no token for agent $i"; exit 1; }
    a="$RUN/agent$i"
    mkdir -p "$a"
    cat > "$a/mcp.json" <<EOF
{ "mcpServers": { "swarm": { "type": "http", "url": "$HUB_URL/mcp", "headers": { "Authorization": "Bearer $token" } } } }
EOF
    # `set +e`: a failed agent must still write its exit code.
    ( set +e; cd "$a" || exit 1; timeout 1500 claude -p "$PROMPT" --model "$MODEL" --setting-sources project \
        --strict-mcp-config --mcp-config mcp.json \
        --allowedTools "mcp__swarm" "Bash" "Read" "Write" "Edit" "Glob" "Grep" \
        --output-format json --no-session-persistence --max-budget-usd 5 \
        > result.json 2> err.txt; echo $? > exit.txt ) &
    pids+=($!)
done
for p in "${pids[@]}"; do wait "$p" || true; done
echo "the agents ended after $(($(date +%s) - START)) s"

# 4. wait for the queue on the server, then read its report
remote "sudo /opt/swarm-core/deploy/live-report.sh $RUN_ID" > "$RUN/report.txt"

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
cat "$RUN/report.txt"
echo "=== count of each verdict class"
awk '/^=== /{ in_verdicts = ($0 == "=== verdicts"); next } in_verdicts { count[$2]++ } END { for (c in count) print c, count[c] }' "$RUN/report.txt"

# 5. the main branch on GitHub
git clone -q "$MAIN_URL" "$RUN/main"
echo "=== main branch since the base"
git -C "$RUN/main" log --format='%h %s | %(trailers:key=Swarm-Unit,valueonly)' "$BASE..origin/main"
echo "=== files of each landed commit"
for id in "${UNIT_IDS[@]}"; do
    commit=$(git -C "$RUN/main" log --format=%H --grep="^Swarm-Unit: $id\$" "$BASE..origin/main" | head -1)
    if [[ -n "$commit" ]]; then
        echo "$id $commit: $(git -C "$RUN/main" show --name-only --format= "$commit" | tr '\n' ' ')"
    else
        echo "$id: no commit"
    fi
done

# 6. the final check of the main branch by hand
echo "=== final check of the main branch by hand"
( cd "$RUN/main" && SWARM_NONCE=final SWARM_VERDICT_FILE="$RUN/final-verdict.json" node swarm/check.mjs; echo "check exit=$?" ) || true
TESTS=$(python3 -I - "$RUN/final-verdict.json" "$RUN_ID" <<'PY' || echo "0 0 0"
import json, re, sys
d = json.load(open(sys.argv[1]))
units = {m.group(1) for t in d["tests"] for m in [re.search(r"tests/units/(U-%s-\d{4})/" % sys.argv[2], t["id"])] if m}
print(len(d["tests"]), sum(t["outcome"] == "passed" for t in d["tests"]), len(units))
PY
)
read -r TESTS_TOTAL TESTS_PASSED TESTS_UNITS <<< "$TESTS"
echo "tests: $TESTS_TOTAL passed: $TESTS_PASSED, units of this run with a test: $TESTS_UNITS"

# 7. the board over HTTPS
echo "=== board"
curl -fsS "$HUB_URL/board" > "$RUN/board.html"
board_landed=0
for id in "${UNIT_IDS[@]}"; do
    on_board=$(grep -c "data-unit=\"$id\" data-status=\"landed\"" "$RUN/board.html" || true)
    echo "$id landed on the board: $on_board"
    [[ "$on_board" == 1 ]] && board_landed=$((board_landed + 1))
done

# 8. the pass criteria of the plan
echo "=== criteria"
fail=0
check() { # check <name> <command that exits 0 when the criterion holds>
    if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi
}
landed_units=$(grep -c -E "^U-$RUN_ID-000[1-5]  landed\$" "$RUN/report.txt" || true)
check "1 each of the 5 units is landed ($landed_units)" '[[ "$landed_units" == 5 ]]'
commits=0
for id in "${UNIT_IDS[@]}"; do
    commit=$(git -C "$RUN/main" log --format=%H --grep="^Swarm-Unit: $id\$" "$BASE..origin/main" | head -1)
    if [[ -n "$commit" ]] && git -C "$RUN/main" show --name-only --format= "$commit" | grep -q "^tests/units/$id/.*\.test\.mjs\$"; then commits=$((commits + 1)); fi
done
check "2 one commit with the trailer and the bundle file for each unit ($commits)" '[[ "$commits" == 5 ]]'
check "3 the final check: each test passed ($TESTS_TOTAL tests, $TESTS_PASSED passed, $TESTS_UNITS of the 5 units have a test)" '[[ "$TESTS_TOTAL" -gt 0 && "$TESTS_TOTAL" == "$TESTS_PASSED" && "$TESTS_UNITS" == 5 ]]'
check "4 lander stopped=false" 'grep -q "^stopped=false " "$RUN/report.txt"'
check "5 key lines 0 in the journal and 0 in the ledger, Bearer 0" 'grep -q "^=== key lines in the journal: 0\$" "$RUN/report.txt" && grep -q "^=== key lines in the ledger: 0\$" "$RUN/report.txt" && grep -q "^=== Bearer in the ledger: 0\$" "$RUN/report.txt"'
check "6 the board shows each unit as landed ($board_landed)" '[[ "$board_landed" == 5 ]]'
echo "7 (read by a person) the cost of each agent is in the lines above; the time and the slowest swarm_next are in the report"
echo "8 (the same as 2) the hub pushed to the protected main"
echo "run directory kept: $RUN"
exit "$fail"
