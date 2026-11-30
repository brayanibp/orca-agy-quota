#!/usr/bin/env bash
# Cross-platform uninstaller (macOS + Linux) for the Orca `agy-quota` plugin
# and its passive Antigravity CLI (agy) statusLine capture hook.

set -euo pipefail

AGY_CONFIG_DIR="${AGY_CONFIG_DIR:-$HOME/.gemini/antigravity-cli}"
CAPTURE_DEST="$AGY_CONFIG_DIR/agy-quota-capture.sh"
SYNC_DEST="$AGY_CONFIG_DIR/sync-watch-bridge.py"
SETTINGS_FILE="$AGY_CONFIG_DIR/settings.json"
SNAPSHOT_FILE="${AGY_QUOTA_SNAPSHOT_PATH:-$AGY_CONFIG_DIR/quota-snapshot.json}"
ORCA_BIN="${ORCA_CLI_COMMAND:-orca}"

REMOVE_SNAPSHOT=0
SKIP_PLUGIN=0
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: ./uninstall.sh [options]

Removes the agy-quota passive statusLine capture script and optionally
uninstalls the `agy-quota` plugin from Orca (macOS & Linux).

Options:
  --remove-snapshot   Also remove ~/.gemini/antigravity-cli/quota-snapshot.json
  --skip-plugin       Skip calling `orca plugin uninstall`
  --dry-run           Show planned changes without modifying files
  -h, --help          Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --remove-snapshot)
      REMOVE_SNAPSHOT=1
      ;;
    --skip-plugin)
      SKIP_PLUGIN=1
      ;;
    --dry-run)
      DRY_RUN=1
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
  printf '[agy-quota] %s\n' "$*"
}

warn() {
  printf '[agy-quota] Warning: %s\n' "$*" >&2
}

# 1. Remove capture script and optional watch sync helper (preserves user watch-sync.json)
if [ -f "$CAPTURE_DEST" ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] Would remove $CAPTURE_DEST"
  else
    rm -f "$CAPTURE_DEST"
    info "Removed $CAPTURE_DEST"
  fi
else
  info "Capture script not present at $CAPTURE_DEST (skipping)"
fi

if [ -f "$SYNC_DEST" ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] Would remove $SYNC_DEST"
  else
    rm -f "$SYNC_DEST"
    info "Removed $SYNC_DEST"
  fi
fi

# 2. Clean statusLine from settings.json ONLY if it points to agy-quota-capture.sh
if [ -f "$SETTINGS_FILE" ]; then
  if ! command -v python3 >/dev/null 2>&1; then
    warn "python3 not found; please remove 'statusLine' from $SETTINGS_FILE manually if it references agy-quota-capture.sh."
  else
    CLEAN_OUT="$(python3 - "$SETTINGS_FILE" "$DRY_RUN" <<'PY'
import json
import os
import shutil
import sys
import tempfile
import time

settings_path = sys.argv[1]
dry_run = sys.argv[2] == "1"

try:
    with open(settings_path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
except Exception as exc:
    print(f"INVALID_JSON={exc}")
    sys.exit(0)

if not isinstance(data, dict):
    print("INVALID_JSON=not a JSON object")
    sys.exit(0)

sl = data.get("statusLine")
if not isinstance(sl, dict):
    print("NO_STATUSLINE")
    sys.exit(0)

cmd = sl.get("command")
if not isinstance(cmd, str) or "agy-quota-capture.sh" not in cmd:
    print(f"PRESERVED_OTHER={cmd!r}")
    sys.exit(0)

if dry_run:
    print("DRY_RUN_REMOVE")
    sys.exit(0)

backup_ts = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
backup_path = f"{settings_path}.bak.{backup_ts}"
shutil.copy2(settings_path, backup_path)

del data["statusLine"]

out_dir = os.path.dirname(os.path.abspath(settings_path))
fd, tmp_path = tempfile.mkstemp(prefix=".settings.", suffix=".tmp", dir=out_dir)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp_path, settings_path)
    tmp_path = None
finally:
    if tmp_path and os.path.exists(tmp_path):
        os.unlink(tmp_path)

print(f"REMOVED={backup_path}")
PY
)"
    case "$CLEAN_OUT" in
      REMOVED=*)
        info "Removed agy-quota statusLine from $SETTINGS_FILE (backup: ${CLEAN_OUT#REMOVED=})"
        ;;
      DRY_RUN_REMOVE)
        info "[dry-run] Would back up $SETTINGS_FILE and remove agy-quota statusLine"
        ;;
      PRESERVED_OTHER=*)
        info "Preserved custom statusLine in $SETTINGS_FILE (${CLEAN_OUT#PRESERVED_OTHER=})"
        ;;
      NO_STATUSLINE)
        info "No agy-quota statusLine entry found in $SETTINGS_FILE"
        ;;
      INVALID_JSON=*)
        warn "Skipped $SETTINGS_FILE (invalid JSON: ${CLEAN_OUT#INVALID_JSON=})"
        ;;
    esac
  fi
fi

# 3. Optionally remove cached snapshot
if [ "$REMOVE_SNAPSHOT" -eq 1 ]; then
  if [ -f "$SNAPSHOT_FILE" ]; then
    if [ "$DRY_RUN" -eq 1 ]; then
      info "[dry-run] Would remove snapshot $SNAPSHOT_FILE"
    else
      rm -f "$SNAPSHOT_FILE"
      info "Removed snapshot $SNAPSHOT_FILE"
    fi
  else
    info "Snapshot not present at $SNAPSHOT_FILE (skipping)"
  fi
fi

# 4. Optionally uninstall Orca plugin
if [ "$SKIP_PLUGIN" -eq 0 ]; then
  if command -v "$ORCA_BIN" >/dev/null 2>&1; then
    if [ "$DRY_RUN" -eq 1 ]; then
      info "[dry-run] Would uninstall 'agy-quota' plugin via $ORCA_BIN plugin uninstall"
    else
      PLUGIN_KEY="local.agy-quota"
      if command -v python3 >/dev/null 2>&1; then
        LIST_JSON="$("$ORCA_BIN" plugin list --json 2>/dev/null || true)"
        DETECTED_KEY="$(python3 - "$LIST_JSON" <<'PY' 2>/dev/null || true
import json
import sys

raw = sys.argv[1]
if not raw.strip():
    sys.exit(0)
data = json.loads(raw)
items = data.get("result") or data.get("plugins") or []
if isinstance(items, dict):
    items = items.get("plugins") or []
for item in items:
    if not isinstance(item, dict):
        continue
    key = item.get("key") or item.get("pluginKey") or ""
    pid = item.get("id") or ""
    if pid == "agy-quota" or key.endswith(".agy-quota") or key == "agy-quota":
        print(key or pid)
        break
PY
)"
        if [ -n "$DETECTED_KEY" ]; then
          PLUGIN_KEY="$DETECTED_KEY"
        fi
      fi

      if "$ORCA_BIN" plugin uninstall "$PLUGIN_KEY" --json >/dev/null 2>&1; then
        info "Uninstalled Orca plugin '$PLUGIN_KEY'."
      else
        info "Orca plugin '$PLUGIN_KEY' was not installed (or already removed)."
      fi
    fi
  else
    info "Orca CLI ('$ORCA_BIN') not found; skipping plugin uninstall."
  fi
fi

info "Uninstall complete."
