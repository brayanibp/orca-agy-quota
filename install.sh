#!/usr/bin/env bash
# Cross-platform installer (macOS + Linux) for the Orca `agy-quota` plugin
# and its passive Antigravity CLI (agy) statusLine capture hook.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CAPTURE_SRC="$SCRIPT_DIR/scripts/agy-quota-capture.sh"
SYNC_SRC="$SCRIPT_DIR/scripts/sync-watch-bridge.py"
AGY_CONFIG_DIR="${AGY_CONFIG_DIR:-$HOME/.gemini/antigravity-cli}"
CAPTURE_DEST="$AGY_CONFIG_DIR/agy-quota-capture.sh"
SYNC_DEST="$AGY_CONFIG_DIR/sync-watch-bridge.py"
SETTINGS_FILE="$AGY_CONFIG_DIR/settings.json"
ORCA_BIN="${ORCA_CLI_COMMAND:-orca}"

DRY_RUN=0
SKIP_STATUSLINE=0
SKIP_PLUGIN=0
FORCE_STATUSLINE=0

usage() {
  cat <<'EOF'
Usage: ./install.sh [options]

Installs the passive Antigravity CLI (agy) statusLine capture script and
installs the `agy-quota` plugin into Orca (macOS & Linux).

Options:
  --dry-run           Show planned changes without writing files or installing
  --skip-statusline   Skip configuring ~/.gemini/antigravity-cli/settings.json
  --skip-plugin       Skip running `orca plugin install`
  --force-statusline  Overwrite an existing custom statusLine (creates backup first)
  -h, --help          Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      ;;
    --skip-statusline)
      SKIP_STATUSLINE=1
      ;;
    --skip-plugin)
      SKIP_PLUGIN=1
      ;;
    --force-statusline)
      FORCE_STATUSLINE=1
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

die() {
  printf '[agy-quota] Error: %s\n' "$*" >&2
  exit 1
}

# 1. Verify required tools
if ! command -v python3 >/dev/null 2>&1; then
  die "python3 is required (used for safe settings.json merging and manual quota refresh)."
fi

if [ "$SKIP_STATUSLINE" -eq 0 ]; then
  if ! command -v agy >/dev/null 2>&1; then
    warn "agy was not found in PATH. Passive capture will activate once Antigravity CLI (agy) is installed."
  else
    info "Found agy: $(command -v agy)"
  fi
fi

if [ "$SKIP_PLUGIN" -eq 0 ]; then
  if ! command -v "$ORCA_BIN" >/dev/null 2>&1; then
    die "Orca CLI ('$ORCA_BIN') was not found in PATH. Install Orca or re-run with --skip-plugin."
  fi
  info "Found orca: $(command -v "$ORCA_BIN")"
fi

# 2. Configure passive statusLine capture in ~/.gemini/antigravity-cli
if [ "$SKIP_STATUSLINE" -eq 0 ]; then
  if [ ! -f "$CAPTURE_SRC" ]; then
    die "Capture script missing at $CAPTURE_SRC"
  fi

  STATUS_CHECK_RC=0
  STATUS_CHECK_OUT="$(python3 - "$SETTINGS_FILE" "$FORCE_STATUSLINE" "$DRY_RUN" <<'PY'
import json
import os
import sys

settings_path = sys.argv[1]
force = sys.argv[2] == "1"
dry_run = sys.argv[3] == "1"

desired = {
    "type": "command",
    "command": "~/.gemini/antigravity-cli/agy-quota-capture.sh",
    "enabled": True,
    "stack_with_default": True,
}

if not os.path.exists(settings_path):
    print("ACTION=create")
    sys.exit(0)

try:
    with open(settings_path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
except Exception as exc:
    sys.stderr.write(f"Could not parse {settings_path} as JSON: {exc}\n")
    sys.exit(1)

if not isinstance(data, dict):
    sys.stderr.write(f"Expected a JSON object in {settings_path}\n")
    sys.exit(1)

existing = data.get("statusLine")
if existing is None:
    print("ACTION=merge")
    sys.exit(0)

if isinstance(existing, dict):
    cmd = existing.get("command")
    if isinstance(cmd, str) and "agy-quota-capture.sh" in cmd:
        if (
            existing.get("type", "command") == "command"
            and cmd == desired["command"]
            and existing.get("enabled", True) is True
            and existing.get("stack_with_default") is True
        ):
            print("ACTION=already_configured")
        else:
            print("ACTION=update_ours")
        sys.exit(0)
    if not cmd:
        print("ACTION=merge")
        sys.exit(0)
    if not force:
        sys.stderr.write(
            f"Refusing to overwrite existing custom statusLine command in {settings_path}:\n"
            f"  current command: {cmd}\n"
            "Re-run with --force-statusline to replace it (a timestamped backup will be created), "
            "or pass --skip-statusline to install only the Orca plugin.\n"
        )
        sys.exit(2)
    print("ACTION=force_replace")
    sys.exit(0)

if not force:
    sys.stderr.write(
        f"Refusing to overwrite existing statusLine setting in {settings_path} ({existing!r}).\n"
        "Re-run with --force-statusline to replace it (a timestamped backup will be created), "
        "or pass --skip-statusline to install only the Orca plugin.\n"
    )
    sys.exit(2)
print("ACTION=force_replace")
PY
)" || STATUS_CHECK_RC=$?

  if [ "$STATUS_CHECK_RC" -ne 0 ]; then
    exit "$STATUS_CHECK_RC"
  fi

  ACTION="${STATUS_CHECK_OUT#ACTION=}"

  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] Would install capture script to $CAPTURE_DEST (chmod 0755)"
    if [ -f "$SYNC_SRC" ]; then
      info "[dry-run] Would install optional watch sync helper to $SYNC_DEST (chmod 0755)"
    fi
    case "$ACTION" in
      already_configured)
        info "[dry-run] $SETTINGS_FILE already has agy-quota statusLine configured (no changes needed)"
        ;;
      create)
        info "[dry-run] Would create $SETTINGS_FILE with agy-quota statusLine (stack_with_default: true)"
        ;;
      *)
        info "[dry-run] Would back up $SETTINGS_FILE and merge agy-quota statusLine (action: $ACTION)"
        ;;
    esac
  else
    mkdir -p "$AGY_CONFIG_DIR"
    cp "$CAPTURE_SRC" "$CAPTURE_DEST"
    chmod 0755 "$CAPTURE_DEST"
    info "Installed passive capture script to $CAPTURE_DEST"
    if [ -f "$SYNC_SRC" ]; then
      cp "$SYNC_SRC" "$SYNC_DEST"
      chmod 0755 "$SYNC_DEST"
      info "Installed optional watch sync helper to $SYNC_DEST (inactive unless watch-sync.json is configured)"
    fi

    if [ "$ACTION" = "already_configured" ]; then
      info "$SETTINGS_FILE already configured for agy-quota passive capture."
    else
      if [ -f "$SETTINGS_FILE" ]; then
        BACKUP_TS="$(date -u +%Y%m%dT%H%M%SZ)"
        BACKUP_FILE="${SETTINGS_FILE}.bak.${BACKUP_TS}"
        cp "$SETTINGS_FILE" "$BACKUP_FILE"
        info "Backed up existing settings to $BACKUP_FILE"
      fi

      python3 - "$SETTINGS_FILE" <<'PY'
import json
import os
import sys
import tempfile

settings_path = sys.argv[1]
if os.path.exists(settings_path):
    with open(settings_path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
else:
    data = {}

data["statusLine"] = {
    "type": "command",
    "command": "~/.gemini/antigravity-cli/agy-quota-capture.sh",
    "enabled": True,
    "stack_with_default": True,
}

out_dir = os.path.dirname(os.path.abspath(settings_path))
os.makedirs(out_dir, exist_ok=True)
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
PY
      info "Configured statusLine (stack_with_default: true) in $SETTINGS_FILE"
    fi
  fi
fi

# 3. Install Orca plugin (NEVER auto-approves silently)
if [ "$SKIP_PLUGIN" -eq 0 ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] Would run: $ORCA_BIN plugin install \"$SCRIPT_DIR\" --json"
    info "Dry run complete."
    exit 0
  fi

  INSTALL_RC=0
  INSTALL_JSON="$("$ORCA_BIN" plugin install "$SCRIPT_DIR" --json 2>&1)" || INSTALL_RC=$?

  if [ "$INSTALL_RC" -eq 0 ]; then
    info "Orca plugin 'agy-quota' installed successfully."
    exit 0
  fi

  if [ "$INSTALL_RC" -eq 3 ]; then
    APPROVAL_INFO="$(python3 - "$INSTALL_JSON" <<'PY'
import json
import sys

raw = sys.argv[1]
try:
    payload = json.loads(raw)
except Exception:
    print("PARSE_ERROR")
    sys.exit(0)

err = payload.get("error") or {}
data = err.get("data") or {}
code = err.get("code") or ""
if code not in ("approval_required", "approval_stale"):
    print(f"OTHER_CODE={code}")
    sys.exit(0)

fingerprint = data.get("approvalFingerprint") or data.get("fingerprint") or ""
command = data.get("approveCommand") or data.get("command") or ""

print(f"FINGERPRINT={fingerprint}")
print(f"COMMAND={command}")
PY
)"

    FINGERPRINT="$(printf '%s\n' "$APPROVAL_INFO" | sed -n 's/^FINGERPRINT=//p' | head -n 1)"
    APPROVE_CMD="$(printf '%s\n' "$APPROVAL_INFO" | sed -n 's/^COMMAND=//p' | head -n 1)"

    if [ -n "$FINGERPRINT" ]; then
      printf '\n'
      info "Orca requires explicit approval before enabling 'agy-quota':"
      python3 - "$INSTALL_JSON" <<'PY'
import json
import sys

payload = json.loads(sys.argv[1])
data = (payload.get("error") or {}).get("data") or {}
grants = data.get("grants") if isinstance(data.get("grants"), dict) else None

printed = False
if data.get("pluginKey"):
    version = data.get("version")
    suffix = f" (v{version})" if version else ""
    print(f"  plugin: {data['pluginKey']}{suffix}")
    printed = True

if grants:
    if grants.get("execution"):
        desc = grants.get("executionDescription")
        print(f"  execution: {grants['execution']}" + (f" — {desc}" if desc else ""))
        printed = True
    caps = grants.get("capabilities")
    if caps is not None:
        print(f"  capabilities: {json.dumps(caps, ensure_ascii=False)}")
        printed = True
    contribs = grants.get("contributions")
    if contribs:
        formatted = ", ".join(
            f"{c.get('kind')}:{c.get('name')}" if isinstance(c, dict) else str(c)
            for c in contribs
        )
        print(f"  contributions: {formatted}")
        printed = True

for key in ("execution", "capabilities", "access", "contributions", "warnings"):
    val = data.get(key)
    if val is not None and val != [] and not (grants and key in grants):
        print(f"  {key}: {json.dumps(val, ensure_ascii=False)}")
        printed = True

if not printed:
    print("  details:", json.dumps(data, ensure_ascii=False, indent=2))
PY
      printf '\n'
      if [ -z "$APPROVE_CMD" ]; then
        APPROVE_CMD="$ORCA_BIN plugin install \"$SCRIPT_DIR\" --approve $FINGERPRINT --json"
      fi

      if [ -t 0 ] && [ -t 1 ]; then
        printf 'Approve and install this plugin with the access listed above? [y/N] '
        read -r REPLY || REPLY=""
        case "$REPLY" in
          y|Y|yes|YES)
            info "Approving with fingerprint $FINGERPRINT..."
            "$ORCA_BIN" plugin install "$SCRIPT_DIR" --approve "$FINGERPRINT" --json
            info "Orca plugin 'agy-quota' installed and approved."
            exit 0
            ;;
          *)
            info "Not approved. To approve manually later, run:"
            printf '  %s\n' "$APPROVE_CMD"
            exit 0
            ;;
        esac
      else
        info "Non-interactive session detected — will not auto-approve."
        info "Review the access above and approve manually by running:"
        printf '  %s\n' "$APPROVE_CMD"
        exit 0
      fi
    fi
  fi

  # Handle already-installed cleanly when re-run
  ALREADY_INSTALLED="$(python3 - "$INSTALL_JSON" <<'PY'
import json
import sys

raw = sys.argv[1]
try:
    payload = json.loads(raw)
except Exception:
    if "already installed" in raw.lower():
        print("YES")
    sys.exit(0)

err = payload.get("error") or {}
code = str(err.get("code") or "").lower()
msg = str(err.get("message") or "").lower()
if code in ("already_installed", "plugin_already_installed") or "already installed" in msg:
    print("YES")
PY
)"

  if [ "$ALREADY_INSTALLED" = "YES" ]; then
    info "Orca plugin 'agy-quota' is already installed."
    info "To update or reinstall from this folder, run:"
    printf '  %s plugin uninstall local.agy-quota --json && ./install.sh\n' "$ORCA_BIN"
    exit 0
  fi

  # Handle other Orca errors clearly
  python3 - "$INSTALL_JSON" <<'PY' >&2 || printf '%s\n' "$INSTALL_JSON" >&2
import json
import sys

payload = json.loads(sys.argv[1])
err = payload.get("error") or {}
code = err.get("code") or "unknown"
msg = err.get("message") or str(payload)
if code == "plugin_system_disabled":
    print("[agy-quota] Orca plugins are disabled. Enable 'Turn on plugins' in Orca Settings -> Plugins and re-run ./install.sh.")
else:
    print(f"[agy-quota] orca plugin install failed ({code}): {msg}")
PY
  exit "$INSTALL_RC"
fi

info "Installation complete."
