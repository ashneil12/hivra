#!/usr/bin/env python3
"""
Zero-dependency real-PTY driver for Hivra CLI control-cli CI checks (#1620 AC 3).

Uses pty.openpty() + os.setsid() + termios.TIOCSCTTY + select.select() with
ZERO sleep() calls, isolated HOME/XDG/CWD environment, stripped HIVRA_* vars,
accurate pre-teardown surviving process-group detection, and guaranteed
process-group teardown via os.killpg().

Reads a single JSON request object from stdin and writes a single JSON result
object to stdout.
"""

import fcntl
import json
import os
import pty
import re
import select
import signal
import subprocess
import sys
import termios
import time

MAX_CAPTURE_BYTES = 1024 * 1024
READY_TAIL_BYTES = 8192


def _build_isolated_env(req):
    env = dict(os.environ)
    for key in list(env.keys()):
        if (
            key.startswith("HIVRA_")
            or key.endswith("_API_KEY")
            or key.endswith("_TOKEN")
            or key.endswith("_SECRET")
            or key.endswith("_PASSWORD")
            or key.endswith("_ACCESS_KEY")
            or key == "AWS_AUTH_HEADER"
        ):
            env.pop(key, None)
    home = req["home"]
    env["HOME"] = home
    env["XDG_CONFIG_HOME"] = os.path.join(home, ".config")
    env["XDG_DATA_HOME"] = os.path.join(home, ".local", "share")
    env["XDG_STATE_HOME"] = os.path.join(home, ".local", "state")
    runtime_dir = os.path.join(home, ".run")
    os.makedirs(runtime_dir, mode=0o700, exist_ok=True)
    env["XDG_RUNTIME_DIR"] = runtime_dir
    env["NO_COLOR"] = "1"
    env["TERM"] = "xterm-256color"
    extra_env = req.get("env") or {}
    for k, v in extra_env.items():
        if v is None:
            env.pop(k, None)
        else:
            env[str(k)] = str(v)
    return env


def _append_bounded(buf, chunk):
    remaining = MAX_CAPTURE_BYTES - len(buf)
    if remaining > 0:
        buf.extend(chunk[:remaining])


def _drain_master(master_fd, buf, max_chunks=32):
    for _ in range(max_chunks):
        readable, _, _ = select.select([master_fd], [], [], 0.02)
        if not readable:
            break
        try:
            chunk = os.read(master_fd, 4096)
            if not chunk:
                break
            _append_bounded(buf, chunk)
        except OSError:
            break


def _has_surviving_pgid(pgid):
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _teardown_pgid(proc, pgid):
    if proc.poll() is None:
        try:
            os.killpg(pgid, signal.SIGTERM)
        except OSError:
            try:
                proc.terminate()
            except OSError:
                pass
        try:
            proc.wait(timeout=1.5)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(pgid, signal.SIGKILL)
            except OSError:
                try:
                    proc.kill()
                except OSError:
                    pass
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                pass
    if _has_surviving_pgid(pgid):
        try:
            os.killpg(pgid, signal.SIGKILL)
        except OSError:
            pass


def run_pty_probe(req):
    cmd = req["cmd"]
    cwd = req["cwd"]
    env = _build_isolated_env(req)
    timeout_s = float(req.get("timeout_ms", 3500)) / 1000.0
    ctrl_c_timeout_s = float(req.get("ctrl_c_timeout_ms", 1500)) / 1000.0
    ready_pattern = req.get("ready_pattern")
    send_ctrl_c_after_ready = bool(req.get("send_ctrl_c_after_ready", False))
    ready_re = re.compile(ready_pattern, re.IGNORECASE) if ready_pattern else None

    master_fd, slave_fd = pty.openpty()
    proc = None
    pgid = None

    def _setup_ctty(fd=slave_fd):
        os.setsid()
        fcntl.ioctl(fd, termios.TIOCSCTTY, 0)

    t0 = time.monotonic()
    buf = bytearray()
    hung = False
    ready_seen = False
    ctrl_c_sent = False
    ctrl_c_sent_at = None
    ctrl_c_exit_ms = None
    ctrl_c_clean = None
    leaked_pgid = False

    try:
        try:
            proc = subprocess.Popen(
                cmd,
                stdin=slave_fd,
                stdout=slave_fd,
                stderr=slave_fd,
                env=env,
                cwd=cwd,
                close_fds=True,
                preexec_fn=_setup_ctty,
            )
            pgid = proc.pid
        finally:
            try:
                os.close(slave_fd)
            except OSError:
                pass

        deadline = t0 + timeout_s
        while True:
            now = time.monotonic()
            rem = deadline - now
            if rem <= 0:
                if not ctrl_c_sent:
                    hung = True
                break

            readable, _, _ = select.select([master_fd], [], [], min(0.05, rem))
            if readable:
                try:
                    chunk = os.read(master_fd, 4096)
                    if not chunk:
                        # On macOS/BSD, slave close yields EOF (b"") slightly before proc.poll() updates.
                        wait_rem = max(0.0, deadline - time.monotonic())
                        if wait_rem > 0 and proc.poll() is None:
                            try:
                                proc.wait(timeout=wait_rem)
                            except subprocess.TimeoutExpired:
                                pass
                        break
                    _append_bounded(buf, chunk)
                    if ready_re and not ready_seen:
                        tail = bytes(buf[-READY_TAIL_BYTES:]).decode("utf-8", errors="replace")
                        if ready_re.search(tail):
                            ready_seen = True
                            if send_ctrl_c_after_ready:
                                os.write(master_fd, b"\x03")
                                ctrl_c_sent = True
                                ctrl_c_sent_at = time.monotonic()
                                deadline = ctrl_c_sent_at + ctrl_c_timeout_s
                except OSError:
                    # On Linux, slave close raises EIO slightly before proc.poll() updates.
                    wait_rem = max(0.0, deadline - time.monotonic())
                    if wait_rem > 0 and proc.poll() is None:
                        try:
                            proc.wait(timeout=wait_rem)
                        except subprocess.TimeoutExpired:
                            pass
                    break

            if proc.poll() is not None:
                if ctrl_c_sent and ctrl_c_exit_ms is None and ctrl_c_sent_at is not None:
                    ctrl_c_exit_ms = round((time.monotonic() - ctrl_c_sent_at) * 1000.0, 1)
                _drain_master(master_fd, buf)
                break

        if ctrl_c_sent:
            if proc.poll() is None:
                wait_rem = max(0.0, deadline - time.monotonic())
                if wait_rem > 0:
                    try:
                        proc.wait(timeout=wait_rem)
                    except subprocess.TimeoutExpired:
                        pass
            ctrl_c_clean = proc.poll() is not None
            if ctrl_c_clean and ctrl_c_exit_ms is None and ctrl_c_sent_at is not None:
                ctrl_c_exit_ms = round((time.monotonic() - ctrl_c_sent_at) * 1000.0, 1)
            # Sample surviving process group BEFORE forced teardown so leaked child PIDs cannot be masked.
            if ctrl_c_clean:
                leaked_pgid = _has_surviving_pgid(pgid)
        elif hung and proc.poll() is None:
            try:
                os.write(master_fd, b"\x03")
            except OSError:
                pass
            try:
                proc.wait(timeout=min(1.0, ctrl_c_timeout_s))
                ctrl_c_clean = True
            except subprocess.TimeoutExpired:
                ctrl_c_clean = False
    finally:
        if proc is not None and pgid is not None:
            _teardown_pgid(proc, pgid)
        try:
            os.close(master_fd)
        except OSError:
            pass

    dt_ms = round((time.monotonic() - t0) * 1000.0, 1)
    surviving_pgid = leaked_pgid or (pgid is not None and _has_surviving_pgid(pgid))
    return {
        "hung_in_pty": hung,
        "ready_seen": ready_seen,
        "ctrl_c_sent": ctrl_c_sent,
        "ctrl_c_clean": ctrl_c_clean,
        "ctrl_c_exit_ms": ctrl_c_exit_ms,
        "returncode": proc.returncode if proc is not None else None,
        "surviving_pgid": surviving_pgid,
        "duration_ms": dt_ms,
        "output": buf.decode("utf-8", errors="replace"),
    }


def main():
    raw = sys.stdin.read()
    req = json.loads(raw)
    result = run_pty_probe(req)
    sys.stdout.write(json.dumps(result) + "\n")


if __name__ == "__main__":
    main()
