#!/usr/bin/env python3
"""
Manual single-shot quota probe for Antigravity CLI (agy).

Launches official `agy --settings <inline-json>` inside a Python stdlib PTY
with a temporary statusLine hook, waits until a non-empty `quota` payload is
captured, exits cleanly with Ctrl+D twice (zero prompts sent, zero tokens
spent, never modifies ~/.gemini/antigravity-cli/settings.json), and writes
the sanitized snapshot atomically to --out.

Works on both macOS and Linux using only Python 3 standard library modules.
"""

from __future__ import annotations

import argparse
import errno
import fcntl
import json
import os
import pty
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
from typing import Any


CAPTURE_HELPER = """#!/usr/bin/env python3
import json
import os
import sys
import tempfile
import time

out_path = sys.argv[1]
raw = sys.stdin.read()
if not raw or not raw.strip():
    sys.exit(0)
try:
    payload = json.loads(raw)
except Exception:
    sys.exit(0)
if not isinstance(payload, dict):
    sys.exit(0)
raw_quota = payload.get("quota")
if not isinstance(raw_quota, dict) or len(raw_quota) == 0:
    sys.exit(0)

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
    sys.exit(0)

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
fd, tmp_path = tempfile.mkstemp(prefix=".probe.", suffix=".tmp", dir=out_dir)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(snapshot, fh, ensure_ascii=False, indent=2)
        fh.write("\\n")
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp_path, out_path)
    tmp_path = None
finally:
    if tmp_path and os.path.exists(tmp_path):
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
"""


def set_pty_size(fd: int, rows: int = 24, cols: int = 100) -> None:
    try:
        winsize = struct.pack("HHHH", rows, cols, 0, 0)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)
    except OSError:
        pass


def read_valid_snapshot(path: str) -> dict[str, Any] | None:
    if not os.path.exists(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict) and isinstance(data.get("quota"), dict) and len(data["quota"]) > 0:
            return data
    except Exception:
        return None
    return None


def write_atomic_json(out_path: str, data: dict[str, Any]) -> None:
    abs_out = os.path.abspath(os.path.expanduser(out_path))
    out_dir = os.path.dirname(abs_out)
    os.makedirs(out_dir, exist_ok=True)
    tmp_path = None
    try:
        fd, tmp_path = tempfile.mkstemp(prefix=".quota-snapshot.", suffix=".tmp", dir=out_dir)
        try:
            os.chmod(tmp_path, 0o600)
        except OSError:
            pass
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, abs_out)
        tmp_path = None
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def terminate_process_group(proc: subprocess.Popen[bytes]) -> None:
    if proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except OSError:
        try:
            proc.terminate()
        except OSError:
            pass
    try:
        proc.wait(timeout=1.5)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except OSError:
        try:
            proc.kill()
        except OSError:
            pass
    try:
        proc.wait(timeout=1.0)
    except subprocess.TimeoutExpired:
        pass


def send_clean_exit(master_fd: int, proc: subprocess.Popen[bytes]) -> None:
    """Send Ctrl+D twice so agy exits cleanly without prompts or tokens."""
    for _ in range(2):
        if proc.poll() is not None:
            return
        try:
            os.write(master_fd, b"\x04")
        except OSError:
            return
        deadline = time.monotonic() + 0.2
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                return
            drain_pty(master_fd, timeout=0.05)

    deadline = time.monotonic() + 1.5
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            return
        drain_pty(master_fd, timeout=0.05)


def drain_pty(master_fd: int, timeout: float = 0.05) -> None:
    try:
        ready, _, _ = select.select([master_fd], [], [], timeout)
    except (OSError, ValueError):
        return
    if not ready:
        return
    try:
        chunk = os.read(master_fd, 4096)
    except OSError as exc:
        if exc.errno in (errno.EIO, errno.EBADF, errno.EAGAIN):
            return
        return
    # Answer ANSI cursor position query (DSR) if the TUI asks for it.
    if chunk and b"\x1b[6n" in chunk:
        try:
            os.write(master_fd, b"\x1b[1;1R")
        except OSError:
            pass


def run_probe(out_path: str, timeout_s: float, agy_override: str | None = None) -> int:
    agy_bin = agy_override or shutil.which("agy")
    if not agy_bin or not os.path.exists(agy_bin):
        sys.stderr.write(
            'No se encontró "agy" en PATH. Instala Antigravity CLI e inténtalo de nuevo.\n'
        )
        return 127

    with tempfile.TemporaryDirectory(prefix="agy-quota-probe-") as tmpdir:
        helper_path = os.path.join(tmpdir, "capture-helper.py")
        captured_path = os.path.join(tmpdir, "captured.json")

        with open(helper_path, "w", encoding="utf-8") as fh:
            fh.write(CAPTURE_HELPER)
        os.chmod(helper_path, 0o700)

        # Quote paths safely for sh -c execution by agy's statusLine runner.
        cmd_str = f'"{sys.executable}" "{helper_path}" "{captured_path}"'
        inline_settings = json.dumps(
            {
                "statusLine": {
                    "type": "command",
                    "command": cmd_str,
                    "enabled": True,
                    "stack_with_default": True,
                }
            }
        )

        env = os.environ.copy()
        env.setdefault("TERM", "xterm-256color")
        env["NO_COLOR"] = "1"

        # Prefer $HOME as cwd since it is commonly trusted and avoids creating stray files.
        cwd = os.path.expanduser("~")
        if not os.path.isdir(cwd):
            cwd = tmpdir

        master_fd, slave_fd = pty.openpty()
        set_pty_size(slave_fd, rows=24, cols=100)
        proc: subprocess.Popen[bytes] | None = None

        try:
            proc = subprocess.Popen(
                [agy_bin, "--settings", inline_settings],
                stdin=slave_fd,
                stdout=slave_fd,
                stderr=slave_fd,
                cwd=cwd,
                env=env,
                start_new_session=True,
                close_fds=True,
            )
            os.close(slave_fd)
            slave_fd = -1

            deadline = time.monotonic() + timeout_s
            snapshot: dict[str, Any] | None = None

            while time.monotonic() < deadline:
                snapshot = read_valid_snapshot(captured_path)
                if snapshot is not None:
                    break
                if proc.poll() is not None:
                    # One final check in case the hook finished right as agy exited.
                    snapshot = read_valid_snapshot(captured_path)
                    break
                drain_pty(master_fd, timeout=0.05)

            if snapshot is not None:
                send_clean_exit(master_fd, proc)
                terminate_process_group(proc)
                write_atomic_json(out_path, snapshot)
                return 0

            exit_code = proc.poll()
            terminate_process_group(proc)
            if exit_code is not None:
                sys.stderr.write(
                    f"agy terminó antes de emitir cuota (código {exit_code}). "
                    "Verifica que hayas iniciado sesión en agy.\n"
                )
            else:
                sys.stderr.write(
                    f"Tiempo de espera agotado ({timeout_s:g}s) sin recibir cuota desde agy. "
                    "Verifica tu sesión en agy e inténtalo de nuevo.\n"
                )
            return 1
        except Exception as exc:
            sys.stderr.write(f"Error ejecutando agy: {exc}\n")
            return 1
        finally:
            if proc is not None:
                terminate_process_group(proc)
            if slave_fd >= 0:
                try:
                    os.close(slave_fd)
                except OSError:
                    pass
            try:
                os.close(master_fd)
            except OSError:
                pass


def main() -> int:
    default_out = os.environ.get(
        "AGY_QUOTA_SNAPSHOT_PATH",
        os.path.join(os.path.expanduser("~"), ".gemini", "antigravity-cli", "quota-snapshot.json"),
    )
    parser = argparse.ArgumentParser(
        description="Single-shot Antigravity CLI (agy) quota capture via official --settings statusLine."
    )
    parser.add_argument("--out", default=default_out, help="Destination snapshot JSON path.")
    parser.add_argument(
        "--timeout",
        type=float,
        default=10.0,
        help="Maximum seconds to wait for statusLine quota payload (default: 10).",
    )
    parser.add_argument(
        "--agy",
        default=None,
        help="Optional explicit path to the agy executable.",
    )
    args = parser.parse_args()
    if args.timeout <= 0 or args.timeout > 60:
        sys.stderr.write("--timeout must be between 1 and 60 seconds.\n")
        return 2
    return run_probe(args.out, args.timeout, args.agy)


if __name__ == "__main__":
    raise SystemExit(main())
