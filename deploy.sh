#!/usr/bin/env bash
# Install/refresh the dashboard on a remote host over ssh.
#
# Required env:
#   HOMELAB_HOST    ssh alias of the target host
#   HOMELAB_CONFIG  local path of your private config.json
# Optional env:
#   HOMELAB_DIR     install dir        (default /opt/homelab-dashboard)
#   HOMELAB_STATE   state dir          (default /var/lib/homelab-dashboard)
#   HOMELAB_PORT    health probe port  (default 19998)
#   HOMELAB_SUDO    e.g. "sudo" when the ssh user is not root
set -euo pipefail

: "${HOMELAB_HOST:?set HOMELAB_HOST to the ssh alias of the target host}"
: "${HOMELAB_CONFIG:?set HOMELAB_CONFIG to the path of your private config.json}"
HOMELAB_DIR="${HOMELAB_DIR:-/opt/homelab-dashboard}"
HOMELAB_STATE="${HOMELAB_STATE:-/var/lib/homelab-dashboard}"
HOMELAB_PORT="${HOMELAB_PORT:-19998}"
SUDO="${HOMELAB_SUDO:-}"
RSYNC_PATH="rsync"
if [ -n "$SUDO" ]; then RSYNC_PATH="$SUDO rsync"; fi

cd "$(dirname "$0")"

ssh "$HOMELAB_HOST" "$SUDO mkdir -p '$HOMELAB_DIR' '$HOMELAB_STATE'"

# config.json is pushed separately, so keep rsync from deleting it.
rsync -az --delete --rsync-path="$RSYNC_PATH" \
  --exclude .git --exclude tests --exclude deploy.sh \
  --exclude __pycache__ --exclude '*.pyc' --exclude config.json --exclude state \
  ./ "$HOMELAB_HOST:$HOMELAB_DIR/"

ssh "$HOMELAB_HOST" "$SUDO tee '$HOMELAB_DIR/config.json' >/dev/null" < "$HOMELAB_CONFIG"
ssh "$HOMELAB_HOST" "$SUDO tee /etc/systemd/system/homelab-dashboard.service >/dev/null" \
  < homelab-dashboard.service

ssh "$HOMELAB_HOST" "$SUDO systemctl daemon-reload && $SUDO systemctl enable homelab-dashboard >/dev/null && $SUDO systemctl restart homelab-dashboard"
ssh "$HOMELAB_HOST" "systemctl is-active homelab-dashboard"
ssh "$HOMELAB_HOST" "curl -fsS 'http://127.0.0.1:$HOMELAB_PORT/healthz'"
echo
