#!/bin/sh
# Prints the state of the units of one live run, and checks the logs and the ledger for the deploy key.
# It runs as root on the hub server: sudo /opt/swarm-core/deploy/live-report.sh <run id>
set -eu
run=$1
case "$run" in *[!a-z0-9]*|"") echo "bad run id" >&2; exit 2;; esac
key=${SWARM_DEPLOY_KEY:-/var/lib/swarm/deploy_key}
q() { docker compose --env-file /etc/swarm-core/compose.env -f /opt/swarm-core/deploy/compose.yml exec -T db psql -U swarm -Atqc "$1"; }
for _ in $(seq 1 120); do
    left=$(q "SELECT count(*) FROM submissions s JOIN units u ON u.id = s.unit WHERE u.id LIKE 'U-$run-%' AND s.state IN ('queued','checking','accepted','landing')")
    [ "$left" = "0" ] && break; sleep 2
done
echo "=== units";       q "SELECT id || '  ' || status FROM units WHERE id LIKE 'U-$run-%' ORDER BY id"
echo "=== submissions"; q "SELECT s.id || '  ' || s.unit || '  ' || a.handle || '  ' || s.state FROM submissions s JOIN accounts a ON a.id = s.account WHERE s.unit LIKE 'U-$run-%' ORDER BY s.created_seq"
echo "=== verdicts";    q "SELECT v.submission || '  ' || v.class || '  ' || coalesce(v.reason,'-') FROM verdicts v JOIN submissions s ON s.id = v.submission WHERE s.unit LIKE 'U-$run-%' ORDER BY v.created_seq"
echo "=== lander";      q "SELECT 'stopped=' || stopped || ' cause=' || coalesce(cause,'-') FROM lander_state"
echo "=== seconds from the first lease to the last landing: $(q "SELECT coalesce(round(extract(epoch FROM (SELECT max(l.time) FROM ledger l WHERE l.type = 'submission.landed' AND l.subject IN (SELECT id FROM submissions WHERE unit LIKE 'U-$run-%')) - (SELECT min(g.time) FROM ledger g WHERE g.type = 'lease.granted' AND g.data->>'unit' LIKE 'U-$run-%')))::text, '-')")"
# The secret lines of the key are lines 3 to n-1 (line 2 is the same for each key). They go to grep through a
# private file, never on a command line and never into SQL.
lines=$(mktemp)
trap 'rm -f "$lines"' EXIT
sed '1,2d;$d' "$key" > "$lines"
echo "=== key lines in the journal: $(journalctl -u swarm-hub | grep -c -F -f "$lines" || true)"
echo "=== key lines in the ledger: $(q "SELECT data::text FROM ledger" | grep -c -F -f "$lines" || true)"
echo "=== Bearer in the ledger: $(q "SELECT count(*) FROM ledger WHERE strpos(data::text, 'Bearer') > 0")"
echo "=== slowest swarm_next: $(journalctl -u swarm-hub | sed -n 's/.*desk: swarm_next \([0-9]*\) ms.*/\1/p' | sort -n | tail -1)"
