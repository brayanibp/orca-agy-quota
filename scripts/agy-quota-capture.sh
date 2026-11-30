#!/bin/sh
# Passive quota capture hook for Antigravity CLI (agy) statusLine.
# Reads the official statusLine JSON payload from stdin, keeps only
# non-sensitive quota metadata, and writes an atomic snapshot file.
# Produces no stdout so stack_with_default: true stays completely clean.
# If opt-in ~/.gemini/antigravity-cli/watch-sync.json exists, triggers
# sync-watch-bridge.py detached in the background without blocking agy.

set -eu

OUT_PATH="${AGY_QUOTA_SNAPSHOT_PATH:-$HOME/.gemini/antigravity-cli/quota-snapshot.json}"
WRITE_RC=10

if command -v python3 >/dev/null 2>&1; then
  WRITE_RC=0
  python3 -c '
import json
import os
import sys
import tempfile
import time

out_path = sys.argv[1]
raw_stdin = sys.stdin.read()
if not raw_stdin or not raw_stdin.strip():
    sys.exit(10)

try:
    payload = json.loads(raw_stdin)
except Exception:
    sys.exit(10)

if not isinstance(payload, dict):
    sys.exit(10)

raw_quota = payload.get("quota")
if not isinstance(raw_quota, dict) or len(raw_quota) == 0:
    sys.exit(10)

sanitized_quota = {}
for bucket_id, bucket in raw_quota.items():
    if not isinstance(bucket_id, str) or not isinstance(bucket, dict):
        continue
    clean_bucket = {}
    for key in (
        "remaining_fraction",
        "remaining_amount",
        "reset_time",
        "reset_in_seconds",
        "disabled",
    ):
        if key in bucket and bucket[key] is not None:
            clean_bucket[key] = bucket[key]
    if clean_bucket:
        sanitized_quota[bucket_id] = clean_bucket

if not sanitized_quota:
    sys.exit(10)

snapshot = {
    "quota": sanitized_quota,
    "updatedAt": int(time.time() * 1000),
}

for key in ("email", "plan_tier", "version"):
    val = payload.get(key)
    if isinstance(val, str) and val.strip():
        snapshot[key] = val.strip()

raw_model = payload.get("model")
if isinstance(raw_model, dict):
    clean_model = {}
    for key in ("id", "display_name", "effort"):
        val = raw_model.get(key)
        if isinstance(val, str) and val.strip():
            clean_model[key] = val.strip()
    if clean_model:
        snapshot["model"] = clean_model
elif isinstance(raw_model, str) and raw_model.strip():
    snapshot["model"] = raw_model.strip()

out_dir = os.path.dirname(os.path.abspath(out_path))
os.makedirs(out_dir, exist_ok=True)

tmp_path = None
try:
    fd, tmp_path = tempfile.mkstemp(prefix=".quota-snapshot.", suffix=".tmp", dir=out_dir)
    try:
        os.chmod(tmp_path, 0o600)
    except OSError:
        pass
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(snapshot, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp_path, out_path)
    tmp_path = None
except Exception:
    sys.exit(10)
finally:
    if tmp_path and os.path.exists(tmp_path):
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
' "$OUT_PATH" || WRITE_RC=$?
elif command -v node >/dev/null 2>&1; then
  WRITE_RC=0
  node -e '
const fs = require("node:fs")
const path = require("node:path")

const outPath = process.argv[1]
let input = ""
try {
  input = fs.readFileSync(0, "utf8")
} catch {
  process.exit(10)
}
if (!input.trim()) process.exit(10)

let payload
try {
  payload = JSON.parse(input)
} catch {
  process.exit(10)
}
if (!payload || typeof payload !== "object" || Array.isArray(payload)) process.exit(10)

const rawQuota = payload.quota
if (!rawQuota || typeof rawQuota !== "object" || Array.isArray(rawQuota)) process.exit(10)

const sanitizedQuota = {}
for (const [bucketId, bucket] of Object.entries(rawQuota)) {
  if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) continue
  const clean = {}
  for (const k of ["remaining_fraction", "remaining_amount", "reset_time", "reset_in_seconds", "disabled"]) {
    if (bucket[k] !== undefined && bucket[k] !== null) clean[k] = bucket[k]
  }
  if (Object.keys(clean).length > 0) sanitizedQuota[bucketId] = clean
}
if (Object.keys(sanitizedQuota).length === 0) process.exit(10)

const snapshot = {
  quota: sanitizedQuota,
  updatedAt: Date.now()
}
for (const k of ["email", "plan_tier", "version"]) {
  if (typeof payload[k] === "string" && payload[k].trim()) {
    snapshot[k] = payload[k].trim()
  }
}
if (payload.model && typeof payload.model === "object" && !Array.isArray(payload.model)) {
  const cleanModel = {}
  for (const k of ["id", "display_name", "effort"]) {
    if (typeof payload.model[k] === "string" && payload.model[k].trim()) {
      cleanModel[k] = payload.model[k].trim()
    }
  }
  if (Object.keys(cleanModel).length > 0) snapshot.model = cleanModel
} else if (typeof payload.model === "string" && payload.model.trim()) {
  snapshot.model = payload.model.trim()
}

try {
  const dir = path.dirname(path.resolve(outPath))
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = path.join(dir, `.quota-snapshot.${process.pid}.${Date.now()}.tmp`)
  fs.writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmpPath, outPath)
} catch {
  process.exit(10)
}
' "$OUT_PATH" || WRITE_RC=$?
fi

# Opt-in detached Watch Bridge sync: ONLY runs if watch-sync.json exists.
if [ "$WRITE_RC" -eq 0 ]; then
  WATCH_CONFIG="${AGY_WATCH_SYNC_CONFIG:-$HOME/.gemini/antigravity-cli/watch-sync.json}"
  if [ -f "$WATCH_CONFIG" ] && command -v python3 >/dev/null 2>&1; then
    SCRIPT_DIR="$(dirname "$0")"
    SYNC_SCRIPT="${AGY_WATCH_SYNC_SCRIPT:-$SCRIPT_DIR/sync-watch-bridge.py}"
    if [ ! -f "$SYNC_SCRIPT" ]; then
      SYNC_SCRIPT="$HOME/.gemini/antigravity-cli/sync-watch-bridge.py"
    fi
    if [ -f "$SYNC_SCRIPT" ]; then
      AGY_QUOTA_SNAPSHOT_PATH="$OUT_PATH" python3 "$SYNC_SCRIPT" </dev/null >/dev/null 2>&1 &
    fi
  fi
fi

exit 0
