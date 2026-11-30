#!/usr/bin/env python3
"""Opt-in sync helper for pushing sanitized AGY Quota snapshots to watch-bridge.

Strict zero-network default:
- If ~/.gemini/antigravity-cli/watch-sync.json does not exist or enabled != true,
  exits 0 immediately without touching the network or writing state.
- Computes a canonical dedupe digest of rounded bucket percentages + reset_time +
  email (ignoring updatedAt and reset_in_seconds) to minimize Cloudflare KV writes.
- Strips sensitive fields and omits email by default unless includeEmail=true.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import ssl
import sys
import tempfile
import time
import urllib.error
import urllib.request
from typing import Any

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback
    fcntl = None  # type: ignore[assignment]


DEFAULT_AGY_DIR = os.path.join(os.path.expanduser("~"), ".gemini", "antigravity-cli")

CA_BUNDLE_CANDIDATES = (
    "/etc/ssl/cert.pem",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/opt/homebrew/etc/ca-certificates/cert.pem",
    "/usr/local/etc/ca-certificates/cert.pem",
)


def build_ssl_context() -> ssl.SSLContext:
    """Build a verifying TLS context, falling back to standard system CA bundles.

    Works around macOS python.org Framework builds where Python ships with
    DefaultVerifyPaths(cafile=None, capath=None) even though /etc/ssl/cert.pem exists.
    Never disables certificate verification or hostname checking.
    """
    ssl_cert_file = os.environ.get("SSL_CERT_FILE")
    if ssl_cert_file and os.path.isfile(ssl_cert_file):
        return ssl.create_default_context()

    verify_paths = ssl.get_default_verify_paths()
    if (verify_paths.cafile and os.path.isfile(verify_paths.cafile)) or (
        verify_paths.capath and os.path.isdir(verify_paths.capath)
    ):
        return ssl.create_default_context()

    for candidate in CA_BUNDLE_CANDIDATES:
        if os.path.isfile(candidate):
            return ssl.create_default_context(cafile=candidate)

    return ssl.create_default_context()


def default_config_path() -> str:
    return os.environ.get(
        "AGY_WATCH_SYNC_CONFIG",
        os.path.join(DEFAULT_AGY_DIR, "watch-sync.json"),
    )


def default_snapshot_path() -> str:
    return os.environ.get(
        "AGY_QUOTA_SNAPSHOT_PATH",
        os.path.join(DEFAULT_AGY_DIR, "quota-snapshot.json"),
    )


def default_state_path() -> str:
    return os.environ.get(
        "AGY_WATCH_SYNC_STATE",
        os.path.join(DEFAULT_AGY_DIR, ".watch-sync-state.json"),
    )


def read_json_file(path: str) -> Any | None:
    if not path or not os.path.isfile(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return None


def write_json_atomic(path: str, payload: dict[str, Any]) -> None:
    out_dir = os.path.dirname(os.path.abspath(path))
    os.makedirs(out_dir, exist_ok=True)
    tmp_path = None
    try:
        fd, tmp_path = tempfile.mkstemp(
            prefix=".watch-sync-state.",
            suffix=".tmp",
            dir=out_dir,
        )
        try:
            os.chmod(tmp_path, 0o600)
        except OSError:
            pass
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
        tmp_path = None
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def clamp_fraction(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value):
        return None
    if value < 0.0:
        return 0.0
    if value > 1.0:
        return 1.0
    return float(value)


def sanitize_snapshot(
    snapshot: dict[str, Any],
    include_email: bool,
) -> tuple[dict[str, Any] | None, str]:
    raw_quota = snapshot.get("quota")
    if not isinstance(raw_quota, dict) or not raw_quota:
        return None, ""

    sanitized_quota: dict[str, dict[str, Any]] = {}
    digest_buckets: dict[str, dict[str, Any]] = {}

    for bucket_key in sorted(raw_quota.keys()):
        if not isinstance(bucket_key, str) or not bucket_key:
            continue
        raw_bucket = raw_quota[bucket_key]
        if not isinstance(raw_bucket, dict):
            continue

        clean_bucket: dict[str, Any] = {}
        frac = clamp_fraction(raw_bucket.get("remaining_fraction"))
        if frac is not None:
            clean_bucket["remaining_fraction"] = frac

        reset_time = raw_bucket.get("reset_time")
        clean_reset: str | None = None
        if isinstance(reset_time, str) and reset_time.strip():
            clean_reset = reset_time.strip()
            clean_bucket["reset_time"] = clean_reset

        disabled = raw_bucket.get("disabled")
        if isinstance(disabled, bool):
            clean_bucket["disabled"] = disabled

        if "remaining_fraction" not in clean_bucket and clean_bucket.get("disabled") is not True:
            continue

        sanitized_quota[bucket_key] = clean_bucket
        digest_buckets[bucket_key] = {
            "pct": round(frac * 100) if frac is not None else None,
            "reset_time": clean_reset,
            "disabled": clean_bucket.get("disabled") is True,
        }

    if not sanitized_quota:
        return None, ""

    updated_at = snapshot.get("updatedAt")
    if isinstance(updated_at, (int, float)) and not isinstance(updated_at, bool) and math.isfinite(updated_at):
        clean_updated_at = int(round(updated_at))
    else:
        clean_updated_at = int(time.time() * 1000)

    outgoing: dict[str, Any] = {
        "quota": sanitized_quota,
        "updatedAt": clean_updated_at,
    }

    raw_model = snapshot.get("model")
    model_display_name: str | None = None
    if isinstance(raw_model, dict):
        dn = raw_model.get("display_name")
        if isinstance(dn, str) and dn.strip():
            model_display_name = dn.strip()
    elif isinstance(raw_model, str) and raw_model.strip():
        model_display_name = raw_model.strip()

    if model_display_name:
        outgoing["model"] = {"display_name": model_display_name}

    raw_version = snapshot.get("version")
    version_str: str | None = None
    if isinstance(raw_version, str) and raw_version.strip():
        version_str = raw_version.strip()
        outgoing["version"] = version_str

    raw_email = snapshot.get("email")
    email_str = raw_email.strip() if isinstance(raw_email, str) and raw_email.strip() else None
    if include_email and email_str:
        outgoing["email"] = email_str

    canonical = {
        "buckets": digest_buckets,
        "email": email_str,
        "includeEmail": include_email,
        "model": model_display_name,
        "version": version_str,
    }
    digest = hashlib.sha256(
        json.dumps(canonical, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()

    return outgoing, digest


def post_snapshot(url: str, token: str, payload: dict[str, Any], timeout: float) -> tuple[bool, str | None]:
    endpoint = url.rstrip("/") + "/quota"
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    req = urllib.request.Request(
        endpoint,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
            "User-Agent": "orca-agy-quota-sync/0.1",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=build_ssl_context()) as resp:
            status = getattr(resp, "status", 200)
            if 200 <= status < 300:
                return True, None
            return False, f"HTTP {status}"
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            raw = exc.read().decode("utf-8", errors="replace").strip()
            if raw:
                detail = f": {raw[:160]}"
        except Exception:
            pass
        return False, f"HTTP {exc.code}{detail}"
    except urllib.error.URLError as exc:
        reason = getattr(exc, "reason", exc)
        return False, f"Network error: {reason}"
    except Exception as exc:
        return False, f"Sync error: {exc}"


def acquire_lock(state_path: str):
    if fcntl is None:
        return None
    try:
        state_dir = os.path.dirname(os.path.abspath(state_path))
        os.makedirs(state_dir, exist_ok=True)
        lock_path = f"{state_path}.lock"
        fh = open(lock_path, "a+", encoding="utf-8")
        try:
            os.chmod(lock_path, 0o600)
        except OSError:
            pass
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        return fh
    except OSError:
        return None


def release_lock(fh) -> None:
    if fh is None:
        return
    try:
        if fcntl is not None:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
    except OSError:
        pass
    try:
        fh.close()
    except OSError:
        pass


def run_sync(
    config_path: str,
    snapshot_path: str,
    state_path: str,
    force: bool = False,
    strict: bool = False,
    timeout: float = 5.0,
) -> int:
    # Strict zero-network default: missing config -> exit 0 immediately
    if not os.path.isfile(config_path):
        return 0

    config = read_json_file(config_path)
    if not isinstance(config, dict):
        if strict:
            sys.stderr.write(f"Invalid watch-sync config JSON: {config_path}\n")
            return 1
        return 0

    if config.get("enabled") is not True:
        return 0

    url = config.get("url")
    token = config.get("token")
    if (
        not isinstance(url, str)
        or not url.strip().startswith(("https://", "http://"))
        or not isinstance(token, str)
        or not token.strip()
    ):
        if strict:
            sys.stderr.write("watch-sync.json must specify a valid http(s) 'url' and non-empty 'token'.\n")
            return 1
        return 0

    url = url.strip()
    token = token.strip()
    include_email = config.get("includeEmail") is True

    snapshot = read_json_file(snapshot_path)
    if not isinstance(snapshot, dict):
        if strict:
            sys.stderr.write(f"No readable quota snapshot at {snapshot_path}\n")
            return 1
        return 0

    outgoing, payload_digest = sanitize_snapshot(snapshot, include_email=include_email)
    if outgoing is None:
        if strict:
            sys.stderr.write("Snapshot contains no valid quota buckets.\n")
            return 1
        return 0

    # Fold destination URL into local dedupe digest so URL changes trigger a fresh POST
    full_digest = hashlib.sha256(f"{url}|{payload_digest}".encode("utf-8")).hexdigest()

    lock_fh = acquire_lock(state_path)
    try:
        prev_state = read_json_file(state_path)
        if not isinstance(prev_state, dict):
            prev_state = {}

        if (
            not force
            and prev_state.get("lastDigest") == full_digest
            and not prev_state.get("lastError")
        ):
            return 0

        ok, err = post_snapshot(url, token, outgoing, timeout=timeout)
        now_ms = int(time.time() * 1000)

        if ok:
            write_json_atomic(
                state_path,
                {
                    "lastDigest": full_digest,
                    "lastSyncedAt": now_ms,
                    "lastError": None,
                },
            )
            return 0

        write_json_atomic(
            state_path,
            {
                "lastDigest": prev_state.get("lastDigest"),
                "lastSyncedAt": prev_state.get("lastSyncedAt"),
                "lastError": err or "Unknown sync error",
                "lastAttemptAt": now_ms,
            },
        )
        if strict:
            sys.stderr.write(f"Watch bridge sync failed: {err}\n")
            return 1
        return 0
    finally:
        release_lock(lock_fh)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Opt-in sync helper for pushing sanitized AGY Quota snapshots to watch-bridge."
    )
    parser.add_argument("--config", default=default_config_path(), help="Path to watch-sync.json")
    parser.add_argument("--snapshot", default=default_snapshot_path(), help="Path to quota-snapshot.json")
    parser.add_argument("--state", default=default_state_path(), help="Path to .watch-sync-state.json")
    parser.add_argument("--force", action="store_true", help="Force POST even if digest is unchanged")
    parser.add_argument("--strict", action="store_true", help="Exit non-zero on network or config errors")
    parser.add_argument("--timeout", type=float, default=5.0, help="HTTP timeout in seconds (default: 5)")
    args = parser.parse_args(argv)

    return run_sync(
        config_path=args.config,
        snapshot_path=args.snapshot,
        state_path=args.state,
        force=args.force,
        strict=args.strict,
        timeout=max(1.0, min(args.timeout, 30.0)),
    )


if __name__ == "__main__":
    sys.exit(main())
