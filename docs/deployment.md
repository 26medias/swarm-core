# Deploy the hub to one server

This guide puts the hub on one small Google Compute Engine server with a public HTTPS address. The hub lands
patches on a GitHub repository. For the configuration variables, read the
[operations guide](operations.md).

A command that creates a cloud resource, or that costs money, is marked **(operator)**. Run it only with the
agreement of the operator. A value in angle brackets or a `$VARIABLE` is a value that you choose or read from
your own account. The repository `26medias/swarm-core` (step 3) is the public code of the hub. The repository
`26medias/swarm-core-fixture` (step 5) is a test repository: replace it with your own repository. No address
or key in this guide is real.

## Decisions

- One `e2-medium` server in `us-east1-b`, in a new Google Cloud project that you own (2 shared vCPU, 4 GB).
  A check container can use 2 GB (`SWARM_CHECK_MAX_MEMORY_MB=2048` in the hub.env of step 5), so `e2-micro` is too small.
- systemd runs the hub as the system user `swarm`, which has no login. Its `docker` group gives it root
  rights on the server, but the checks run with its uid, not as root.
- One compose file runs PostgreSQL 17 and Caddy 2.10.2. Caddy gets a Let's Encrypt certificate, and
  forwards to the hub on `127.0.0.1:8787`.
- The public name is `<ip with dashes>.sslip.io`. It needs no domain. If you own a domain, point an A
  record to the IP and use that name as `SWARM_HOST`.
- A separate 50 GB disk, mounted on `/srv/swarm`, holds the data directory and `TMPDIR` of the hub (the hard
  quota). A full disk there cannot fill the system disk.
- The hub uses a deploy key (write access to one repository) for fetch and push. The key stays on the
  server in `/var/lib/swarm/deploy_key`, mode 600, owner `swarm`. It is never in a container.
- Only the ports 80 and 443 are open. The hub (8787) and PostgreSQL (5432) listen on `127.0.0.1`.
- The sandbox mode `none` is refused for a hub that is not on a loopback address.
- The deployment is by hand. Nothing deploys the hub automatically.

## The files

| File | Use |
|---|---|
| `deploy/compose.yml` | PostgreSQL 17 and Caddy. Needs `SWARM_HOST` and `PG_PASSWORD` in `/etc/swarm-core/compose.env` |
| `deploy/Caddyfile` | TLS for `SWARM_HOST`, and the proxy to `127.0.0.1:8787` |
| `deploy/swarm-hub.service` | The systemd unit of the hub |
| `deploy/hub.sh` | Runs one hub command with `/etc/swarm-core/hub.env`: `sudo -u swarm /opt/swarm-core/deploy/hub.sh migrate` |
| `deploy/github_known_hosts` | The pinned SSH host keys of GitHub |
| `deploy/live-test.sh`, `deploy/live-report.sh` | The live test with real agents (see the end of this guide) |

Check the files on your own computer before you use them:

```bash
SWARM_HOST=x PG_PASSWORD=y docker compose -f deploy/compose.yml config   # prints the two services
systemd-analyze verify deploy/swarm-hub.service                          # only "node is not executable" is expected
sh -n deploy/hub.sh
```

## The commands

Run them in this order.

### 1. On your computer: the project, the network, the disk, and the server **(operator)**

```bash
GCP_PROJECT=<a new project id, for example swarm-core-hub-1>
BILLING_ACCOUNT=<the id of your billing account; `gcloud billing accounts list` shows it>
ZONE=us-east1-b
REGION=us-east1
gcloud auth login
gcloud projects create "$GCP_PROJECT"
# An organization policy can block the default network, an external IP, or OS Login. Read the list
# before you go on. Stop if a policy blocks a step.
gcloud resource-manager org-policies list --project "$GCP_PROJECT"
gcloud billing projects link "$GCP_PROJECT" --billing-account "$BILLING_ACCOUNT"
gcloud services enable compute.googleapis.com --project "$GCP_PROJECT"
gcloud compute networks list --project "$GCP_PROJECT"          # expect the network "default"
gcloud compute firewall-rules list --project "$GCP_PROJECT"    # expect "default-allow-ssh"
gcloud compute addresses create swarm-hub-ip --project "$GCP_PROJECT" --region "$REGION"
IP=$(gcloud compute addresses describe swarm-hub-ip --project "$GCP_PROJECT" --region "$REGION" --format='value(address)')
SWARM_HOST="$(echo "$IP" | tr . -).sslip.io"
gcloud compute disks create swarm-hub-data --project "$GCP_PROJECT" --zone "$ZONE" --size 50GB --type pd-standard
gcloud compute instances create swarm-hub --project "$GCP_PROJECT" --zone "$ZONE" --machine-type e2-medium \
    --image-family ubuntu-2404-lts-amd64 --image-project ubuntu-os-cloud \
    --boot-disk-size 20GB --boot-disk-type pd-balanced \
    --disk name=swarm-hub-data,device-name=swarm-data,mode=rw,auto-delete=no \
    --address "$IP" --tags swarm-hub
gcloud compute firewall-rules create swarm-hub-web --project "$GCP_PROJECT" --network default \
    --direction INGRESS --allow tcp:80,tcp:443 --target-tags swarm-hub --source-ranges 0.0.0.0/0
echo "$SWARM_HOST"
```

Not verified: that a new project has the network `default` with the rule `default-allow-ssh`. If `default`
is missing, run `gcloud compute networks create default --project "$GCP_PROJECT" --subnet-mode auto` and
add a rule for tcp:22. Do not use the tag `http-server`: in some projects it opens more ports.

### 2. On the server: the disk, the swap, the packages, Node, and the user

Connect with `gcloud compute ssh swarm-hub --project "$GCP_PROJECT" --zone "$ZONE"`.

```bash
DATA=/dev/disk/by-id/google-swarm-data            # `lsblk` shows the 50 GB disk if this name is wrong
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

### 3. On the server: the code

```bash
BRANCH=plan3-github-and-deployment          # use main after the branch is merged
sudo git clone --branch "$BRANCH" https://github.com/26medias/swarm-core.git /opt/swarm-core
cd /opt/swarm-core && sudo npm ci --omit=dev
sudo install -m 644 deploy/swarm-hub.service /etc/systemd/system/swarm-hub.service
```

### 4. The deploy key of the hub

The private key never leaves the server.

```bash
sudo -u swarm ssh-keygen -t ed25519 -N "" -C swarm-hub -f /var/lib/swarm/deploy_key
sudo cat /var/lib/swarm/deploy_key.pub
```

On your computer **(operator)**, you can read the public key with:

```bash
gcloud compute ssh swarm-hub --project "$GCP_PROJECT" --zone "$ZONE" --command 'sudo cat /var/lib/swarm/deploy_key.pub'
```

Add the public key on the web page of the repository: Settings, Deploy keys, "Add deploy key", title
`swarm-hub`, "Allow write access". Do not use `gh repo deploy-key add` for this key: GitHub removes a key
that `gh` adds when the `gh` token is de-authorized, and then the hub cannot push.

### 5. On the server: the configuration

`SWARM_HOST` is the value that step 1 printed.

```bash
SWARM_HOST=<the value of step 1>
PG_PASSWORD=$(openssl rand -hex 24)
sudo install -d -m 755 /etc/swarm-core
printf 'SWARM_HOST=%s\nPG_PASSWORD=%s\n' "$SWARM_HOST" "$PG_PASSWORD" | sudo sh -c 'umask 077 && cat > /etc/swarm-core/compose.env'
cat <<EOT | sudo sh -c 'umask 027 && cat > /etc/swarm-core/hub.env'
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
SWARM_MAX_PATCH_BYTES=104857600
SWARM_MAX_FILE_BYTES=52428800
SWARM_BATCH_MAX_BYTES=209715200
SWARM_LEASE_MAX_UPLOAD_BYTES=536870912
SWARM_STORE_MAX_BYTES=21474836480
SWARM_CHECK_MAX_MEMORY_MB=2048
SWARM_CHECK_MAX_CPUS=2
SWARM_CHECK_MAX_PIDS=1024
SWARM_CHECK_MAX_DISK_MB=4096
EOT
sudo chgrp swarm /etc/swarm-core/hub.env
```

The three byte limits fit the 4 GB server. One `git apply` of a patch can use up to 2 x `SWARM_MAX_PATCH_BYTES` +
4 x `SWARM_MAX_FILE_BYTES` + 256 MiB of address space (656 MiB here), and a batch of the lander has at most
`SWARM_BATCH_MAX_BYTES` of patches. The default values (200 MB each) can use about 1.4 GiB for one apply. A project
that needs a larger patch asks the operator to raise them, and then checks the memory of the server.

### 6. On the server: start

```bash
sudo docker compose --env-file /etc/swarm-core/compose.env -f /opt/swarm-core/deploy/compose.yml up -d
sudo -u swarm /opt/swarm-core/deploy/hub.sh migrate
sudo -u swarm /opt/swarm-core/deploy/hub.sh account:create --handle operator --owner   # save the token
sudo systemctl daemon-reload && sudo systemctl enable --now swarm-hub
```

### 7. Update later (by hand)

```bash
cd /opt/swarm-core && sudo git pull && sudo npm ci --omit=dev && sudo -u swarm deploy/hub.sh migrate && sudo systemctl restart swarm-hub
```

## Probes

Run each one. `$IP` and `$SWARM_HOST` are the values of step 1.

| # | Where | Command | Expected |
|---|---|---|---|
| 1 | your computer | `curl -fsS https://$SWARM_HOST/healthz` | `ok` |
| 2 | your computer | `curl -s -o /dev/null -w '%{http_code}' http://$SWARM_HOST/healthz` | `308` |
| 3 | your computer | `curl -m 5 -s http://$IP:8787/healthz; echo $?` | not 0 (7 or 28) |
| 4 | your computer | `timeout 5 bash -c "</dev/tcp/$IP/5432"; echo $?` | not 0 |
| 5 | your computer | `curl -fsS https://$SWARM_HOST/board \| grep -c 'lander: running'` | `1` (with a posted unit, `grep -c calc` gives 1 or more) |
| 6 | server | `sudo journalctl -u swarm-hub -n 20` | has `swarm core hub listening on http://127.0.0.1:8787`; has no `WARNING: checks run with no sandbox` |
| 7 | server | `df -h /srv/swarm` | size about 49G |
| 8 | server | `sudo cat /proc/$(systemctl show -p MainPID --value swarm-hub)/environ \| tr '\0' '\n' \| grep TMPDIR` | `TMPDIR=/srv/swarm/tmp` |
| 9 | server | `sudo -u swarm docker run --rm --network none node:24-slim node -e 'console.log(1)'` | `1` |
| 10 | server | `sudo systemctl restart swarm-hub && sleep 5 && sudo journalctl -u swarm-hub -n 30 \| grep -c 'pass failed'` | `0` |
| 11 | server | `sudo bash -c 'journalctl -u swarm-hub \| grep -c -F -f <(sed "1,2d;\$d" /var/lib/swarm/deploy_key) \|\| true'` | `0` |

Probe 11 reads the secret lines of the key (lines 3 to n-1; line 2 is the same for each key) inside one
root shell, because `sudo` closes each file descriptor from 3 up. No key line goes on a command line.

When probe 1 fails, read the Caddy log:

```bash
sudo docker compose --env-file /etc/swarm-core/compose.env -f /opt/swarm-core/deploy/compose.yml logs caddy
```

If it shows `rateLimited` for `sslip.io`, use the name `<ip with dashes>.nip.io` (the two names are
interchangeable). Change `SWARM_HOST` in `/etc/swarm-core/compose.env` and `SWARM_HUB_URL` in
`/etc/swarm-core/hub.env`. Then run the `docker compose ... up -d` command of step 6 again, and run
`sudo systemctl restart swarm-hub`.

## The live test

`deploy/live-test.sh` starts real Claude CLI agents on your computer. The agents take units from the deployed
hub and land them on the GitHub repository. `deploy/live-report.sh` runs on the server and prints the state of
the units, and the scan for the deploy key.

```bash
GCP_PROJECT=<your project id> SWARM_HOST=<the name of step 1> deploy/live-test.sh 4 haiku
```

The test posts 5 new units with a new run id, so earlier runs do not stop it. With 4 agents, each agent
takes up to 2 units (the default of the third argument is the 5 units divided by the agents, rounded up).
With 1 round, 4 agents land only 4 of the 5 units.

The script needs the `claude`, `gcloud`, `git`, `curl`, `node`, and `python3` programs, a login to `gcloud`, and
a copy of `deploy/live-report.sh` on the server (`git pull` in `/opt/swarm-core`). At the end it prints the
criteria with PASS or FAIL, and its exit code is 0 only when each one passes:

1. each of the 5 units is `landed` (the count of each verdict class is in the output);
2. `git log` of the repository shows one commit for each unit, with the trailer `Swarm-Unit` and the bundle
   file `tests/units/<id>/...`. This also proves that the hub can push to a protected `main`;
3. the final check by hand on the `main` branch passes each test, and each unit of the run has a test;
4. the lander is not stopped;
5. no secret line of the deploy key is in the journal or the ledger, and no `Bearer` is in the ledger;
6. the board over HTTPS shows each unit as `landed`.

A person reads the criterion 7: the cost of each agent, the seconds from the first lease to the last landing,
and the slowest `swarm_next` (an empty value means that no call took more than 1000 ms).

For a dry run against a local hub, set `HUB_URL` (the address of the hub), `SWARM_LIVE_MAIN_URL` (the
repository of the hub), and, on the server side, `SWARM_DEPLOY_KEY` (the key file that `live-report.sh` scans).

## The cost

About 32 USD each month in `us-east1` (the server about 24.5, the static address about 3.7, the disks about
4, and the traffic under 0.2). These prices are estimates: read the billing page of the project after one week.
An `e2-small` (2 GB) costs about half for the server, but then set `SWARM_CHECK_MAX_MEMORY_MB=1024`.
