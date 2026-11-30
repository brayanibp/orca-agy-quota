#!/usr/bin/env bash
# Interactive setup helper (macOS + Linux) for opt-in Watch Bridge sync.
# Creates ~/.gemini/antigravity-cli/watch-sync.json with chmod 600.
# Reads SYNC_TOKEN silently without echoing to the terminal.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SYNC_SCRIPT="$REPO_DIR/scripts/sync-watch-bridge.py"
AGY_CONFIG_DIR="${AGY_CONFIG_DIR:-$HOME/.gemini/antigravity-cli}"
CONFIG_PATH="${AGY_WATCH_SYNC_CONFIG:-$AGY_CONFIG_DIR/watch-sync.json}"
SNAPSHOT_PATH="${AGY_QUOTA_SNAPSHOT_PATH:-$AGY_CONFIG_DIR/quota-snapshot.json}"
STATE_PATH="${AGY_WATCH_SYNC_STATE:-$AGY_CONFIG_DIR/.watch-sync-state.json}"

MODE="setup"

usage() {
  cat <<'EOF'
Usage: ./watch-bridge/setup-sync.sh [options]

Configures opt-in syncing from your local AGY Quota snapshots to your
self-hosted Cloudflare Worker (`watch-bridge/`).

Options:
  --disable   Disable Watch Bridge sync (sets "enabled": false in watch-sync.json)
  --test      Test /health and push the current snapshot with --force --strict
  -h, --help  Show this help message

Environment overrides:
  AGY_WATCH_SYNC_CONFIG    Path to watch-sync.json (default: ~/.gemini/antigravity-cli/watch-sync.json)
  AGY_QUOTA_SNAPSHOT_PATH  Path to quota-snapshot.json
  AGY_WATCH_SYNC_STATE     Path to .watch-sync-state.json
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --disable)
      MODE="disable"
      ;;
    --test)
      MODE="test"
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'Error: unknown option: %s\n\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

info() {
  printf '[watch-bridge] %s\n' "$*"
}

die() {
  printf '[watch-bridge] Error: %s\n' "$*" >&2
  exit 1
}

if ! command -v python3 >/dev/null 2>&1; then
  die "python3 is required."
fi

if [ "$MODE" = "disable" ]; then
  if [ ! -f "$CONFIG_PATH" ]; then
    info "Watch sync is already not configured ($CONFIG_PATH does not exist)."
    exit 0
  fi

  python3 - "$CONFIG_PATH" <<'PY'
import json
import os
import sys
import tempfile

config_path = sys.argv[1]
try:
    with open(config_path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        data = {}
except Exception:
    data = {}

data["enabled"] = False
out_dir = os.path.dirname(os.path.abspath(config_path))
os.makedirs(out_dir, exist_ok=True)
fd, tmp_path = tempfile.mkstemp(prefix=".watch-sync.", suffix=".tmp", dir=out_dir)
try:
    os.chmod(tmp_path, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp_path, config_path)
    tmp_path = None
finally:
    if tmp_path and os.path.exists(tmp_path):
        os.unlink(tmp_path)
PY
  info "Disabled Watch Bridge sync in $CONFIG_PATH (zero network traffic)."
  exit 0
fi

if [ "$MODE" = "test" ]; then
  if [ ! -f "$CONFIG_PATH" ]; then
    die "No config found at $CONFIG_PATH. Run ./watch-bridge/setup-sync.sh first."
  fi

  info "Checking bridge health endpoint..."
  python3 - "$CONFIG_PATH" <<'PY'
import json
import sys
import urllib.request

with open(sys.argv[1], "r", encoding="utf-8") as fh:
    cfg = json.load(fh)
url = (cfg.get("url") or "").strip().rstrip("/")
if not url.startswith(("https://", "http://")):
    sys.stderr.write("Invalid 'url' in watch-sync.json\n")
    sys.exit(1)
if cfg.get("enabled") is not True:
    sys.stderr.write("watch-sync.json has enabled != true\n")
    sys.exit(1)

req = urllib.request.Request(f"{url}/health", method="GET")
with urllib.request.urlopen(req, timeout=5) as resp:
    body = resp.read().decode("utf-8", errors="replace").strip()
    print(f"[watch-bridge] GET /health -> HTTP {resp.status}: {body}")
PY

  if [ ! -f "$SNAPSHOT_PATH" ]; then
    info "No local snapshot found at $SNAPSHOT_PATH yet. Health check passed; run agy or Refresh in Orca to sync your first snapshot."
    exit 0
  fi

  info "Pushing current snapshot to Watch Bridge (--force --strict)..."
  python3 "$SYNC_SCRIPT" \
    --config "$CONFIG_PATH" \
    --snapshot "$SNAPSHOT_PATH" \
    --state "$STATE_PATH" \
    --force \
    --strict
  info "Test sync succeeded!"
  exit 0
fi

# Interactive setup mode
info "Configuring opt-in Watch Bridge sync at $CONFIG_PATH"
printf 'Worker URL (e.g. https://agy-quota-watch-bridge.<subdomain>.workers.dev): '
read -r BRIDGE_URL
BRIDGE_URL="${BRIDGE_URL%/}"

case "$BRIDGE_URL" in
  https://*|http://*)
    ;;
  *)
    die "Worker URL must start with https:// or http://"
    ;;
esac

printf 'SYNC_TOKEN (input hidden): '
if [ -t 0 ]; then
  read -rs BRIDGE_TOKEN
  printf '\n'
else
  read -r BRIDGE_TOKEN
fi

if [ -z "$BRIDGE_TOKEN" ]; then
  die "SYNC_TOKEN cannot be empty."
fi

printf 'Include account email in synced payload? [y/N] '
read -r INCLUDE_EMAIL_REPLY || INCLUDE_EMAIL_REPLY=""
INCLUDE_EMAIL="false"
case "$INCLUDE_EMAIL_REPLY" in
  y|Y|yes|YES)
    INCLUDE_EMAIL="true"
    ;;
esac

mkdir -p "$(dirname "$CONFIG_PATH")"

AGY_SETUP_URL="$BRIDGE_URL" \
AGY_SETUP_TOKEN="$BRIDGE_TOKEN" \
AGY_SETUP_INCLUDE_EMAIL="$INCLUDE_EMAIL" \
python3 - "$CONFIG_PATH" <<'PY'
import json
import os
import sys
import tempfile

config_path = sys.argv[1]
payload = {
    "enabled": True,
    "url": os.environ["AGY_SETUP_URL"],
    "token": os.environ["AGY_SETUP_TOKEN"],
}
if os.environ.get("AGY_SETUP_INCLUDE_EMAIL") == "true":
    payload["includeEmail"] = True

out_dir = os.path.dirname(os.path.abspath(config_path))
os.makedirs(out_dir, exist_ok=True)
fd, tmp_path = tempfile.mkstemp(prefix=".watch-sync.", suffix=".tmp", dir=out_dir)
try:
    os.chmod(tmp_path, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp_path, config_path)
    tmp_path = None
finally:
    if tmp_path and os.path.exists(tmp_path):
        os.unlink(tmp_path)
PY

chmod 600 "$CONFIG_PATH"
info "Saved $CONFIG_PATH (chmod 600)."

if [ -f "$SYNC_SCRIPT" ] && [ -d "$AGY_CONFIG_DIR" ]; then
  cp "$SYNC_SCRIPT" "$AGY_CONFIG_DIR/sync-watch-bridge.py"
  chmod 0755 "$AGY_CONFIG_DIR/sync-watch-bridge.py"
fi

info "Run './watch-bridge/setup-sync.sh --test' to verify connectivity, or '--disable' to turn it off."
