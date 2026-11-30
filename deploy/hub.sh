#!/bin/sh
# Runs one command of the hub with the configuration of this server. Run it as the user swarm:
#   sudo -u swarm /opt/swarm-core/deploy/hub.sh migrate
set -eu
set -a
. /etc/swarm-core/hub.env
set +a
cd /opt/swarm-core
exec /usr/local/bin/node --import tsx src/cli.ts "$@"
