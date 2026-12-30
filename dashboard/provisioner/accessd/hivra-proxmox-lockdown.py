#!/usr/bin/env python3
"""
hivra-proxmox-lockdown.py — Tier 1 encrypted workspace & zero-standing-access
lockdown helper for Proxmox KVM Cloud Computers.

Subcommands (JSON input strictly on stdin; secrets never in argv or env):
  format-workspace   Format dedicated scsi1 block device with LUKS2 (512-bit
                     aes-xts-plain64), open, mount /var/lib/hivra-workspace,
                     copy bootstrap files, scrub underlying scsi0 files, and
                     bind-mount customer home directories before runtime install.
  lockdown           Verify pinned hivra-accessd & systemd unit digests, blacklist
                     all 12 QGA exec/file/ssh/password RPCs, mask serial-getty,
                     disable cloud-init, write 00-hivra-lockdown.conf sshd rules,
                     purge bootstrap orchestrator SSH keys & reload sshd, THEN
                     start hivra-accessd and fetch the signed Lockdown Receipt.
  verify-receipt     Host-side verification of guest Ed25519 Lockdown Receipt
                     signature, pinned accessd SHA-256, lockdown posture booleans,
                     and active-section Proxmox `qm config` checks (no sshkeys,
                     no active cloud-init ISO on ide2, no serial0 / vga: none on
                     headless VMs).
"""

from __future__ import annotations

import base64
import ctypes
import grp
import hashlib
import http.client
import json
import os
import posixpath
import pwd
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

MAX_STDIN_BYTES = 64 * 1024
DEK_BYTES = 64
LOCKDOWN_RECEIPT_DOMAIN = "hivra-lockdown-receipt-v1\0"
ED25519_SPKI_DER_PREFIX = bytes.fromhex("302a300506032b6570032100")

UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
)
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
B64URL_SIG_RE = re.compile(r"^[A-Za-z0-9_-]{86}$")
SAFE_DEVICE_RE = re.compile(
    r"^/dev/(?:sd[b-z]|vd[b-z]|nvme[1-9]n[1-9]|disk/by-id/[A-Za-z0-9._:+-]{1,128})$"
)
SAFE_MAPPER_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,62}$")
SAFE_MOUNT_RE = re.compile(r"^/[A-Za-z0-9._/-]{1,128}$")
SAFE_HOME_BIND_RE = re.compile(r"^/home/[a-z_][a-z0-9_-]{0,31}$")
SSH_PUBKEY_TYPES = frozenset(
    {
        "ssh-ed25519",
        "ssh-rsa",
        "ecdsa-sha2-nistp256",
        "ecdsa-sha2-nistp384",
        "ecdsa-sha2-nistp521",
        "sk-ssh-ed25519@openssh.com",
        "sk-ecdsa-sha2-nistp256@openssh.com",
    }
)

# Exact 12 QGA RPCs permanently blacklisted after bootstrap (Spec v3 Section 3.2).
QGA_BLACKLIST_RPCS: Tuple[str, ...] = (
    "guest-exec",
    "guest-exec-status",
    "guest-file-open",
    "guest-file-read",
    "guest-file-write",
    "guest-file-seek",
    "guest-file-flush",
    "guest-file-close",
    "guest-set-user-password",
    "guest-ssh-add-authorized-keys",
    "guest-ssh-remove-authorized-keys",
    "guest-ssh-get-authorized-keys",
)

# Real guest systemd units provisioned by provision-claude-code-box.sh and
# remote-desktop/install-guest.py that access /home/bux (or supervise units
# that do). Stopped in listed order (watchdog first, display stack last) and
# restarted in reverse order (display stack first, watchdog last) so no live
# process keeps open FDs, cwd, or ProtectHome mount namespaces pinned to the
# scrubbed unencrypted scsi0 /home/bux directory underneath the LUKS2 bind mount.
HOME_MIGRATION_SERVICES: Tuple[str, ...] = (
    "hivra-surface-watchdog.service",
    "bux-hivra-chat.service",
    "bux-box-ttyd.service",
    "bux-ttyd.service",
    "bux-local-browser.service",
    "hivra-agent-trace.service",
    "bux-hermes.service",
    "bux-openclaw.service",
    "bux-aeon.service",
    "bux-tg.service",
    "bux-miniapp.service",
    "bux-miniapp-tunnel.service",
    "bux-catalog-app.service",
    "hivra-catalog-app.service",
    "hivra-agent-zero.service",
    "hivra-openbot.service",
    "hivra-nuphos.service",
    "hivra-selkies-desktop.service",
    "hivra-remote-desktop-broker.service",
    "hivra-claude-app.service",
    "hivra-omarchy-web.service",
    "hivra-omarchy-web-broker.service",
    "hivra-omarchy-layout.service",
    "hivra-novnc.service",
    "hivra-x11vnc.service",
    "hivra-xvfb.service",
)

CommandRunner = Callable[..., subprocess.CompletedProcess]


class LockdownError(RuntimeError):
    """Fail-closed error raised whenever a lockdown invariant cannot be proven."""


def zeroize_bytearray(buf: bytearray) -> None:
    """Best-effort in-place overwrite of sensitive key material in Python RAM."""
    if not buf:
        return
    try:
        arr = (ctypes.c_char * len(buf)).from_buffer(buf)
        ctypes.memset(arr, 0, len(buf))
    except Exception:
        for idx in range(len(buf)):
            buf[idx] = 0


def canonical_json(value: Any) -> str:
    """Match dashboard/src/lib/security/encrypted-sandboxes/audit-chain.ts canonicalJson()."""
    if value is None or not isinstance(value, (dict, list)):
        return json.dumps(value, separators=(",", ":"), ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(item) for item in value) + "]"
    parts = []
    for key in sorted(value.keys()):
        val = value[key]
        parts.append(f"{json.dumps(key, ensure_ascii=False)}:{canonical_json(val)}")
    return "{" + ",".join(parts) + "}"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def decode_dek_base64(encoded: str) -> bytearray:
    if not isinstance(encoded, str) or not encoded.strip():
        raise LockdownError("Missing workspace DEK.")
    s = encoded.strip()
    pad = "=" * ((4 - len(s) % 4) % 4)
    try:
        if "-" in s or "_" in s:
            raw = base64.urlsafe_b64decode((s + pad).encode("ascii"))
        else:
            raw = base64.b64decode((s + pad).encode("ascii"), validate=True)
    except Exception as exc:
        raise LockdownError("Invalid base64 encoding for workspace DEK.") from exc
    if len(raw) != DEK_BYTES:
        raise LockdownError(f"Workspace DEK must be exactly {DEK_BYTES} bytes (512-bit).")
    return bytearray(raw)


def parse_ssh_key_fingerprint_tuple(line: str) -> Optional[Tuple[str, str]]:
    """
    Extract (key_type, key_blob) from an OpenSSH authorized_keys line even when
    leading key options (e.g. restrict,command="...") or trailing comments exist.
    """
    stripped = line.strip()
    if not stripped or stripped.startswith("#"):
        return None
    tokens = stripped.split()
    for idx, tok in enumerate(tokens):
        if tok in SSH_PUBKEY_TYPES and idx + 1 < len(tokens):
            blob = tokens[idx + 1]
            if re.fullmatch(r"[A-Za-z0-9+/=]{20,}", blob):
                return (tok, blob)
    return None


def _reject_symlink_ancestors(target: Path, stop_at: Path) -> None:
    cur = target
    while True:
        if cur.is_symlink():
            raise LockdownError(f"Refusing symlink path: {cur}")
        if cur == stop_at or cur.parent == cur:
            break
        cur = cur.parent


def atomic_write_file(
    target: Path,
    content: str,
    mode: int,
    root_prefix: Path = Path("/"),
) -> None:
    _reject_symlink_ancestors(target, root_prefix)
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".hivra-tmp-", dir=str(target.parent))
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, target)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _default_runner(
    cmd: Sequence[str],
    *,
    input_bytes: Optional[bytes] = None,
    timeout: int = 120,
    check: bool = True,
) -> subprocess.CompletedProcess:
    return subprocess.run(
        list(cmd),
        input=input_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
        check=check,
    )


def _validate_workspace_device(device: str) -> str:
    if not isinstance(device, str) or not SAFE_DEVICE_RE.fullmatch(device):
        raise LockdownError(
            "Workspace block device must be a dedicated non-root data disk (/dev/sd[b-z], /dev/vd[b-z], or /dev/disk/by-id/...)."
        )
    if device.endswith("scsi0") or device in ("/dev/sda", "/dev/vda"):
        raise LockdownError("Refusing to format OS root device (scsi0/sda/vda).")
    return device


def _validate_safe_path(path_str: str, label: str) -> str:
    if not isinstance(path_str, str) or not SAFE_MOUNT_RE.fullmatch(path_str):
        raise LockdownError(f"Invalid {label} path.")
    normalized = posixpath.normpath(path_str)
    if not normalized.startswith("/") or ".." in Path(normalized).parts:
        raise LockdownError(f"Invalid normalized {label} path.")
    return normalized


def _validate_home_bind_path(path_str: str) -> str:
    normalized = _validate_safe_path(path_str, "bindPath")
    if not SAFE_HOME_BIND_RE.fullmatch(normalized):
        raise LockdownError(
            f"Refusing non-home bind-mount path: {normalized} (must match /home/<username>)."
        )
    return normalized


def _prefixed(root_prefix: Path, abs_path: str) -> Path:
    if str(root_prefix) == "/":
        return Path(abs_path)
    return root_prefix / abs_path.lstrip("/")


def _scrub_directory_contents(directory: Path, root_prefix: Path) -> None:
    """Remove all entries inside a mountpoint on scsi0 before bind-mounting scsi1 over it."""
    _reject_symlink_ancestors(directory, root_prefix)
    for child in list(directory.iterdir()):
        if child.is_symlink() or child.is_file():
            child.unlink()
        elif child.is_dir():
            shutil.rmtree(child)


def _is_mountpoint_active(target_str: str, root_prefix: Path) -> bool:
    if root_prefix != Path("/"):
        return False
    try:
        mounts_text = Path("/proc/mounts").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return False
    for line in mounts_text.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[1] == target_str:
            return True
    return False


def _migrate_home_dir_to_encrypted_workspace(
    bp: str,
    workspace_mount: Path,
    *,
    runner: CommandRunner,
    root_prefix: Path,
    create_if_missing: bool = False,
) -> bool:
    """
    Copy `/home/<user>` onto the LUKS2-encrypted `/var/lib/hivra-workspace/binds/home__<user>`,
    scrub the underlying unencrypted `scsi0` directory, and bind-mount the encrypted
    backing directory over `/home/<user>`.
    """
    norm_bp = _validate_home_bind_path(bp)
    username = norm_bp.split("/")[-1]
    backing = workspace_mount / "binds" / f"home__{username}"
    target_dir = _prefixed(root_prefix, norm_bp)
    if target_dir.is_symlink():
        raise LockdownError(f"Refusing symlink home directory: {target_dir}")
    if not target_dir.exists():
        if not create_if_missing:
            return False
        target_dir.mkdir(parents=True, exist_ok=True)
    if not target_dir.is_dir():
        raise LockdownError(f"Expected directory at {target_dir}.")
    if _is_mountpoint_active(norm_bp, root_prefix):
        return False

    backing.mkdir(parents=True, exist_ok=True)
    orig_stat = target_dir.stat()
    if any(target_dir.iterdir()):
        runner(
            ["cp", "-a", f"{target_dir}/.", str(backing)],
            timeout=120,
            check=True,
        )
        _scrub_directory_contents(target_dir, root_prefix)
    if os.geteuid() == 0:
        os.chown(backing, orig_stat.st_uid, orig_stat.st_gid)
    os.chmod(backing, stat.S_IMODE(orig_stat.st_mode))
    runner(
        ["mount", "--bind", str(backing), str(target_dir)],
        timeout=30,
        check=True,
    )
    return True


def format_workspace(
    payload: Dict[str, Any],
    *,
    runner: CommandRunner = _default_runner,
    root_prefix: Path = Path("/"),
) -> Dict[str, Any]:
    device = _validate_workspace_device(str(payload.get("device", "")))
    mapper_name = str(payload.get("mapperName") or "hivra-workspace")
    if not SAFE_MAPPER_RE.fullmatch(mapper_name):
        raise LockdownError("Invalid dm-crypt mapper name.")
    workspace_mount_str = _validate_safe_path(
        str(payload.get("workspaceMount") or "/var/lib/hivra-workspace"),
        "workspaceMount",
    )
    fs_type = str(payload.get("fsType") or "ext4")
    if fs_type not in ("ext4", "xfs"):
        raise LockdownError("Unsupported filesystem type; expected ext4 or xfs.")

    # Default to /home/ubuntu at format time; /home/bux is created by guest
    # installers and migrated onto scsi1 during lockdown so pre-existing
    # root-owned /home/bux never trips baked bux-dependencies or useradd.
    bind_paths_raw = payload.get("bindPaths")
    if bind_paths_raw is None:
        bind_paths = ["/home/ubuntu"]
    elif isinstance(bind_paths_raw, list) and all(isinstance(p, str) for p in bind_paths_raw):
        seen: set[str] = set()
        bind_paths = []
        for bp in bind_paths_raw:
            norm_bp = _validate_home_bind_path(bp)
            if norm_bp not in seen:
                seen.add(norm_bp)
                bind_paths.append(norm_bp)
    else:
        raise LockdownError("bindPaths must be an array of /home/<user> paths.")

    dek = decode_dek_base64(str(payload.get("dekBase64") or ""))
    mapper_path = f"/dev/mapper/{mapper_name}"
    workspace_mount = _prefixed(root_prefix, workspace_mount_str)
    try:
        # Format dedicated scsi1 data volume with LUKS2 (512-bit aes-xts-plain64).
        # DEK travels strictly via stdin pipe; never in argv, env, or disk files.
        runner(
            [
                "cryptsetup",
                "luksFormat",
                "--type",
                "luks2",
                "--cipher",
                "aes-xts-plain64",
                "--key-size",
                "512",
                "--hash",
                "sha256",
                "--pbkdf",
                "pbkdf2",
                "--pbkdf-force-iterations",
                "1000",
                "--batch-mode",
                "--key-file",
                "-",
                device,
            ],
            input_bytes=bytes(dek),
            timeout=120,
            check=True,
        )

        uuid_proc = runner(["cryptsetup", "luksUUID", device], timeout=30, check=True)
        luks_uuid = uuid_proc.stdout.decode("utf-8", errors="strict").strip().lower()
        if not UUID_RE.fullmatch(luks_uuid):
            raise LockdownError("cryptsetup luksUUID did not return a valid UUID.")

        runner(
            ["cryptsetup", "luksOpen", "--key-file", "-", device, mapper_name],
            input_bytes=bytes(dek),
            timeout=60,
            check=True,
        )
    finally:
        zeroize_bytearray(dek)

    if fs_type == "ext4":
        runner(["mkfs.ext4", "-F", "-m", "1", "-L", "hivra-ws", mapper_path], timeout=120, check=True)
    else:
        runner(["mkfs.xfs", "-f", "-L", "hivra-ws", mapper_path], timeout=120, check=True)

    workspace_mount.mkdir(parents=True, exist_ok=True)
    os.chmod(workspace_mount, 0o755)
    runner(
        ["mount", "-o", "nodev,nosuid", mapper_path, str(workspace_mount)],
        timeout=60,
        check=True,
    )

    accessd_state_dir = workspace_mount / ".hivra-accessd"
    accessd_state_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(accessd_state_dir, 0o700)

    ws_data_dir = workspace_mount / "workspace"
    ws_data_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(ws_data_dir, 0o750)

    mounted_binds: List[str] = []
    for bp in bind_paths:
        if _migrate_home_dir_to_encrypted_workspace(
            bp,
            workspace_mount,
            runner=runner,
            root_prefix=root_prefix,
            create_if_missing=True,
        ):
            mounted_binds.append(bp)

    return {
        "ok": True,
        "device": device,
        "luksUuid": luks_uuid,
        "mapperPath": mapper_path,
        "workspaceMount": workspace_mount_str,
        "accessdStateDir": f"{workspace_mount_str}/.hivra-accessd",
        "bindPaths": mounted_binds,
    }


def purge_orchestrator_ssh_keys(
    orchestrator_pubkey: str,
    authorized_keys_paths: Sequence[Path],
    *,
    root_prefix: Path = Path("/"),
) -> int:
    target_tuple = parse_ssh_key_fingerprint_tuple(orchestrator_pubkey)
    if target_tuple is None:
        raise LockdownError("Invalid orchestrator SSH public key for purge.")

    total_removed = 0
    for auth_path in authorized_keys_paths:
        if auth_path.is_symlink():
            raise LockdownError(f"Refusing symlink authorized_keys path: {auth_path}")
        if not auth_path.exists():
            continue
        original_stat = auth_path.stat()
        original_lines = auth_path.read_text(encoding="utf-8", errors="replace").splitlines()
        kept: List[str] = []
        removed_here = 0
        for line in original_lines:
            parsed = parse_ssh_key_fingerprint_tuple(line)
            if parsed is not None and parsed == target_tuple:
                removed_here += 1
            else:
                kept.append(line)
        if removed_here > 0:
            new_content = ("\n".join(kept) + "\n") if kept else ""
            atomic_write_file(auth_path, new_content, 0o600, root_prefix=root_prefix)
            try:
                if os.geteuid() == 0:
                    os.chown(auth_path, original_stat.st_uid, original_stat.st_gid)
            except OSError:
                pass
            total_removed += removed_here

    # Post-condition verification: re-read every file and prove 0 matching keys remain.
    for auth_path in authorized_keys_paths:
        if not auth_path.exists():
            continue
        for line in auth_path.read_text(encoding="utf-8", errors="replace").splitlines():
            if parse_ssh_key_fingerprint_tuple(line) == target_tuple:
                raise LockdownError(f"Orchestrator SSH key still present in {auth_path} after purge.")
    return total_removed


def configure_qga_blacklist(
    *,
    root_prefix: Path = Path("/"),
    runner: CommandRunner = _default_runner,
) -> List[str]:
    blacklist_csv = ",".join(QGA_BLACKLIST_RPCS)
    default_qga = _prefixed(root_prefix, "/etc/default/qemu-guest-agent")
    atomic_write_file(
        default_qga,
        f'# Managed by Hivra post-bootstrap lockdown (zero standing operator access)\nDAEMON_ARGS="--block-rpcs={blacklist_csv}"\n',
        0o644,
        root_prefix=root_prefix,
    )
    dropin = _prefixed(
        root_prefix, "/etc/systemd/system/qemu-guest-agent.service.d/10-hivra-lockdown.conf"
    )
    atomic_write_file(
        dropin,
        (
            "[Service]\n"
            "ExecStart=\n"
            f"ExecStart=/usr/sbin/qemu-ga --block-rpcs={blacklist_csv}\n"
        ),
        0o644,
        root_prefix=root_prefix,
    )
    runner(["systemctl", "daemon-reload"], timeout=30, check=True)
    runner(["systemctl", "restart", "qemu-guest-agent.service"], timeout=30, check=True)

    dropin_text = dropin.read_text(encoding="utf-8")
    for rpc in QGA_BLACKLIST_RPCS:
        if rpc not in dropin_text:
            raise LockdownError(f"QGA blacklist verification failed: missing {rpc}.")
    return list(QGA_BLACKLIST_RPCS)


def _fetch_local_accessd_json(port: int, req_path: str, timeout: int = 5) -> Dict[str, Any]:
    """Direct loopback HTTP call without proxy/redirect support (CodeQL SSRF-clean)."""
    if not isinstance(port, int) or not (1024 <= port <= 65535):
        raise LockdownError("Invalid hivra-accessd loopback port.")
    if req_path not in ("/v1/health", "/v1/lockdown-receipt"):
        raise LockdownError("Disallowed hivra-accessd endpoint path.")
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request("GET", req_path)
        resp = conn.getresponse()
        if resp.status != 200:
            raise LockdownError(f"hivra-accessd returned HTTP {resp.status} for {req_path}")
        raw = resp.read(256 * 1024)
        return json.loads(raw.decode("utf-8"))
    finally:
        conn.close()


def _resolve_exec_identity(payload: Dict[str, Any]) -> Tuple[int, int, str]:
    if "execUid" in payload and "execGid" in payload and "execGroup" in payload:
        uid = int(payload["execUid"])
        gid = int(payload["execGid"])
        group_name = str(payload["execGroup"])
        if uid <= 0 or gid <= 0 or not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", group_name):
            raise LockdownError("Invalid non-root exec identity.")
        return uid, gid, group_name
    for username in ("bux", "ubuntu"):
        try:
            entry = pwd.getpwnam(username)
            if entry.pw_uid > 0 and entry.pw_gid > 0:
                group_name = grp.getgrgid(entry.pw_gid).gr_name
                return entry.pw_uid, entry.pw_gid, group_name
        except KeyError:
            continue
    raise LockdownError("Could not resolve non-root execution user (bux or ubuntu).")


def _validate_staged_asset(raw_path: str, expected_sha: str, label: str) -> Path:
    norm = _validate_safe_path(raw_path, label)
    if not SHA256_RE.fullmatch(expected_sha):
        raise LockdownError(f"{label} expected SHA-256 must be a 64-char hex digest.")
    p = Path(norm)
    _reject_symlink_ancestors(p, Path("/"))
    if not p.is_file() or p.is_symlink():
        raise LockdownError(f"{label} source file missing or unsafe.")
    actual_sha = sha256_file(p)
    if actual_sha != expected_sha:
        raise LockdownError(
            f"{label} SHA-256 mismatch: expected {expected_sha}, got {actual_sha}."
        )
    return p


def run_guest_lockdown(
    payload: Dict[str, Any],
    *,
    runner: CommandRunner = _default_runner,
    root_prefix: Path = Path("/"),
    fetch_json: Callable[[int, str, int], Dict[str, Any]] = _fetch_local_accessd_json,
) -> Dict[str, Any]:
    instance_id = str(payload.get("instanceId") or "").strip().lower()
    tenant_id = str(payload.get("tenantId") or "").strip()
    env_name = str(payload.get("environment") or "live").strip()
    luks_uuid = str(payload.get("luksUuid") or "").strip().lower()
    orchestrator_pubkey = str(payload.get("orchestratorPubkey") or "").strip()
    cp_pubkey_pem = str(payload.get("controlPlanePubkeyPem") or "").strip()
    owner_pubkey_pem = payload.get("ownerAuthPubkeyPem")
    strict_owner_mode = bool(payload.get("strictOwnerKeyMode", False))
    expected_accessd_sha = str(payload.get("expectedAccessdSha256") or "").strip().lower()
    expected_service_sha = str(payload.get("expectedAccessdServiceSha256") or "").strip().lower()
    disable_serial = bool(payload.get("disableSerialConsole", True))
    accessd_port = int(payload.get("accessdPort") or 18081)

    if not UUID_RE.fullmatch(instance_id):
        raise LockdownError("instanceId must be a valid UUID.")
    if not re.fullmatch(r"[A-Za-z0-9._:@-]{1,128}", tenant_id):
        raise LockdownError("tenantId must match ^[A-Za-z0-9._:@-]{1,128}$.")
    if env_name not in ("live", "canary"):
        raise LockdownError("environment must be 'live' or 'canary'.")
    if not UUID_RE.fullmatch(luks_uuid):
        raise LockdownError("luksUuid must be a valid UUID.")
    if "BEGIN PUBLIC KEY" not in cp_pubkey_pem:
        raise LockdownError("controlPlanePubkeyPem must be a PEM-encoded Ed25519 public key.")
    if not (1024 <= accessd_port <= 65535):
        raise LockdownError("accessdPort must be an unprivileged TCP port (1024..65535).")

    accessd_src = _validate_staged_asset(
        str(payload.get("accessdSourcePath") or "/opt/hivra/accessd/hivra-accessd.mjs"),
        expected_accessd_sha,
        "hivra-accessd.mjs",
    )
    service_src = _validate_staged_asset(
        str(payload.get("accessdServiceSourcePath") or "/opt/hivra/accessd/hivra-accessd.service"),
        expected_service_sha,
        "hivra-accessd.service",
    )

    exec_uid, exec_gid, exec_group = _resolve_exec_identity(payload)
    workspace_root = _prefixed(root_prefix, "/var/lib/hivra-workspace")

    # 0. Migrate installer-created customer home directories (default: /home/bux)
    #    onto the LUKS2-encrypted scsi1 volume and scrub underlying scsi0 files
    #    before lockdown so zero customer credentials or workspaces remain on scsi0.
    migrate_paths_raw = payload.get("migrateBindPaths")
    if migrate_paths_raw is None:
        migrate_paths = ["/home/bux"]
    elif isinstance(migrate_paths_raw, list) and all(isinstance(p, str) for p in migrate_paths_raw):
        migrate_paths = [_validate_home_bind_path(p) for p in migrate_paths_raw]
    else:
        raise LockdownError("migrateBindPaths must be an array of /home/<user> paths.")

    migrated_binds: List[str] = []
    pending_migrations: List[str] = []
    for bp in migrate_paths:
        target = _prefixed(root_prefix, bp)
        if target.is_symlink():
            raise LockdownError(f"Refusing symlink home directory: {target}")
        if target.exists() and not _is_mountpoint_active(bp, root_prefix):
            pending_migrations.append(bp)
    stopped_services: List[str] = []
    if pending_migrations:
        if root_prefix == Path("/") and not _is_mountpoint_active(
            "/var/lib/hivra-workspace", root_prefix
        ):
            raise LockdownError(
                "Encrypted workspace /var/lib/hivra-workspace is not mounted; refusing to migrate customer home directories onto OS disk."
            )
        services_to_cycle: List[str] = list(HOME_MIGRATION_SERVICES)
        # Also cycle the customer user systemd manager (e.g. user@1001.service
        # hosting hermes-gateway.service) when it is distinct from root and the
        # bootstrap SSH sudo caller.
        sudo_uid = str(os.environ.get("SUDO_UID") or "").strip()
        if (
            exec_uid != 0
            and (root_prefix != Path("/") or exec_uid != os.getuid())
            and str(exec_uid) != sudo_uid
        ):
            services_to_cycle.append(f"user@{exec_uid}.service")
        for svc in services_to_cycle:
            probe = runner(["systemctl", "is-active", svc], timeout=15, check=False)
            if probe.returncode == 0 and probe.stdout.strip() == b"active":
                runner(["systemctl", "stop", svc], timeout=30, check=True)
                stopped_services.append(svc)
        try:
            for bp in pending_migrations:
                if _migrate_home_dir_to_encrypted_workspace(
                    bp,
                    workspace_root,
                    runner=runner,
                    root_prefix=root_prefix,
                    create_if_missing=False,
                ):
                    migrated_binds.append(bp)
        finally:
            for svc in reversed(stopped_services):
                runner(["systemctl", "start", svc], timeout=30, check=True)

    # 1. Permanently disable cloud-init so reboot cannot re-inject sshkeys.
    cloud_init_disabled = _prefixed(root_prefix, "/etc/cloud/cloud-init.disabled")
    atomic_write_file(
        cloud_init_disabled,
        "Disabled by Hivra post-bootstrap lockdown.\n",
        0o644,
        root_prefix=root_prefix,
    )

    # 2. Blacklist all 12 QGA exec/file/password/ssh RPCs and restart qemu-guest-agent.
    qga_blacklist = configure_qga_blacklist(root_prefix=root_prefix, runner=runner)

    # 3. Mask serial console getty on headless VMs.
    if disable_serial:
        runner(["systemctl", "mask", "--now", "serial-getty@ttyS0.service"], timeout=30, check=True)

    # 4. Harden sshd with 00- prefix (OpenSSH first-match wins over 50-cloud-init.conf).
    sshd_lockdown = _prefixed(root_prefix, "/etc/ssh/sshd_config.d/00-hivra-lockdown.conf")
    atomic_write_file(
        sshd_lockdown,
        (
            "# Managed by Hivra post-bootstrap lockdown (zero standing operator access)\n"
            "PermitRootLogin no\n"
            "PasswordAuthentication no\n"
            "KbdInteractiveAuthentication no\n"
            "ChallengeResponseAuthentication no\n"
            "PubkeyAuthentication no\n"
            "DenyUsers *\n"
        ),
        0o644,
        root_prefix=root_prefix,
    )

    # 5. Purge bootstrap orchestrator SSH keys and reload sshd BEFORE signing
    #    the Lockdown Receipt (SIGHUP reload never drops the active session,
    #    and ensures sshKeysPurged=true is proven prior to attestation).
    auth_paths = [
        _prefixed(root_prefix, "/home/ubuntu/.ssh/authorized_keys"),
        _prefixed(root_prefix, "/root/.ssh/authorized_keys"),
        _prefixed(root_prefix, "/home/bux/.ssh/authorized_keys"),
        workspace_root / "binds" / "home__ubuntu" / ".ssh" / "authorized_keys",
        workspace_root / "binds" / "home__bux" / ".ssh" / "authorized_keys",
    ]
    removed_count = purge_orchestrator_ssh_keys(
        orchestrator_pubkey, auth_paths, root_prefix=root_prefix
    )
    reload_proc = runner(["systemctl", "reload", "ssh"], timeout=20, check=False)
    if reload_proc.returncode != 0:
        runner(["systemctl", "reload", "sshd"], timeout=20, check=True)

    # 6. Install verified hivra-accessd binary, systemd unit, DAC drop-in, and 0600 env.
    accessd_dest = _prefixed(root_prefix, "/usr/local/libexec/hivra-accessd.mjs")
    atomic_write_file(
        accessd_dest, accessd_src.read_text(encoding="utf-8"), 0o755, root_prefix=root_prefix
    )
    service_dest = _prefixed(root_prefix, "/etc/systemd/system/hivra-accessd.service")
    atomic_write_file(
        service_dest, service_src.read_text(encoding="utf-8"), 0o644, root_prefix=root_prefix
    )
    dac_dropin = _prefixed(
        root_prefix, "/etc/systemd/system/hivra-accessd.service.d/10-dac-groups.conf"
    )
    atomic_write_file(
        dac_dropin,
        f"[Service]\nSupplementaryGroups={exec_group} adm\n",
        0o644,
        root_prefix=root_prefix,
    )

    ws_data_dir = workspace_root / "workspace"
    ws_state_dir = workspace_root / ".hivra-accessd"
    log_dir = _prefixed(root_prefix, "/var/log/hivra")
    for d, mode in ((ws_data_dir, 0o750), (ws_state_dir, 0o700), (log_dir, 0o750)):
        d.mkdir(parents=True, exist_ok=True)
        os.chmod(d, mode)
    if os.geteuid() == 0:
        os.chown(ws_data_dir, exec_uid, exec_gid)
        os.chown(ws_state_dir, 0, 0)

    cp_pub_file = _prefixed(root_prefix, "/etc/hivra/cp-pubkey.pem")
    atomic_write_file(cp_pub_file, cp_pubkey_pem + "\n", 0o644, root_prefix=root_prefix)
    owner_pub_env_line = ""
    if isinstance(owner_pubkey_pem, str) and owner_pubkey_pem.strip():
        owner_pub_file = _prefixed(root_prefix, "/etc/hivra/owner-pubkey.pem")
        atomic_write_file(
            owner_pub_file, owner_pubkey_pem.strip() + "\n", 0o644, root_prefix=root_prefix
        )
        owner_pub_env_line = "HIVRA_OWNER_AUTH_PUBLIC_KEY_FILE=/etc/hivra/owner-pubkey.pem\n"

    accessd_env_path = _prefixed(root_prefix, "/etc/hivra/accessd.env")
    env_content = (
        f"HIVRA_INSTANCE_ID={instance_id}\n"
        f"HIVRA_TENANT_ID={tenant_id}\n"
        f"HIVRA_ENV={env_name}\n"
        "HIVRA_ACCESSD_HOST=127.0.0.1\n"
        f"HIVRA_ACCESSD_PORT={accessd_port}\n"
        "HIVRA_ACCESSD_STATE_DIR=/var/lib/hivra-workspace/.hivra-accessd\n"
        "HIVRA_WORKSPACE_DIR=/var/lib/hivra-workspace/workspace\n"
        "HIVRA_LOG_DIR=/var/log/hivra\n"
        "HIVRA_CP_PUBLIC_KEY_FILE=/etc/hivra/cp-pubkey.pem\n"
        f"{owner_pub_env_line}"
        f"HIVRA_STRICT_OWNER_KEY_MODE={'true' if strict_owner_mode else 'false'}\n"
        f"HIVRA_EXEC_UID={exec_uid}\n"
        f"HIVRA_EXEC_GID={exec_gid}\n"
        "HIVRA_LUKS_ACTIVE=true\n"
        f"HIVRA_LUKS_UUID={luks_uuid}\n"
        "HIVRA_SSH_KEYS_PURGED=true\n"
        "HIVRA_CLOUD_INIT_DISABLED=true\n"
        "HIVRA_QGA_EXEC_DISABLED=true\n"
        f"HIVRA_SERIAL_CONSOLE_DISABLED={'true' if disable_serial else 'false'}\n"
    )
    atomic_write_file(accessd_env_path, env_content, 0o600, root_prefix=root_prefix)

    # 7. Enable & start hivra-accessd, wait for health, fetch signed Lockdown Receipt.
    runner(["systemctl", "daemon-reload"], timeout=30, check=True)
    runner(["systemctl", "enable", "--now", "hivra-accessd.service"], timeout=30, check=True)

    healthy = False
    for _ in range(30):
        try:
            health = fetch_json(accessd_port, "/v1/health", 2)
            if health.get("status") == "ok" and health.get("instanceId") == instance_id:
                healthy = True
                break
        except Exception:
            time.sleep(0.25)
    if not healthy:
        raise LockdownError("hivra-accessd failed to become healthy during lockdown.")

    receipt_bundle = fetch_json(accessd_port, "/v1/lockdown-receipt", 5)
    guest_pub_pem = str(receipt_bundle.get("guestPublicKeyPem") or "")
    receipt = receipt_bundle.get("receipt")
    if "BEGIN PUBLIC KEY" not in guest_pub_pem or not isinstance(receipt, dict):
        raise LockdownError("hivra-accessd returned an invalid lockdown receipt bundle.")

    receipt_payload = receipt.get("payload") or {}
    return {
        "ok": True,
        "guestPublicKeyPem": guest_pub_pem,
        "guestPubkeySha256": receipt_payload.get("guestPubkeySha256"),
        "lockdownReceipt": receipt,
        "qgaBlacklist": qga_blacklist,
        "sshKeysRemovedCount": removed_count,
        "migratedBindPaths": migrated_binds,
    }


def _spki_pem_sha256(pub_pem: str, runner: CommandRunner = _default_runner) -> str:
    proc = runner(
        ["openssl", "pkey", "-pubin", "-inform", "PEM", "-outform", "DER"],
        input_bytes=pub_pem.encode("utf-8"),
        timeout=15,
        check=True,
    )
    der = proc.stdout
    # Strictly assert Ed25519 SPKI DER structure (44 bytes: 12-byte ASN.1 header + 32-byte key).
    if len(der) != 44 or not der.startswith(ED25519_SPKI_DER_PREFIX):
        raise LockdownError("Guest public key is not a valid Ed25519 SPKI key.")
    return hashlib.sha256(der).hexdigest()


def verify_ed25519_lockdown_signature(
    receipt: Dict[str, Any],
    guest_pub_pem: str,
    *,
    runner: CommandRunner = _default_runner,
) -> Tuple[bool, Optional[str]]:
    payload = receipt.get("payload")
    sig_b64 = receipt.get("guestSig")
    if not isinstance(payload, dict) or not isinstance(sig_b64, str) or not B64URL_SIG_RE.fullmatch(sig_b64):
        return False, "Missing or malformed Ed25519 lockdown receipt signature."
    try:
        sig_bytes = base64.urlsafe_b64decode((sig_b64 + "==").encode("ascii"))
    except Exception:
        return False, "Malformed base64url lockdown receipt signature."
    if len(sig_bytes) != 64:
        return False, "Ed25519 signature must be exactly 64 bytes."

    msg_bytes = (LOCKDOWN_RECEIPT_DOMAIN + canonical_json(payload)).encode("utf-8")
    with tempfile.TemporaryDirectory(prefix="hivra-verify-") as tmp_dir:
        pub_path = os.path.join(tmp_dir, "guest.pub.pem")
        msg_path = os.path.join(tmp_dir, "msg.bin")
        sig_path = os.path.join(tmp_dir, "sig.bin")
        Path(pub_path).write_text(guest_pub_pem, encoding="utf-8")
        Path(msg_path).write_bytes(msg_bytes)
        Path(sig_path).write_bytes(sig_bytes)
        proc = runner(
            [
                "openssl",
                "pkeyutl",
                "-verify",
                "-rawin",
                "-pubin",
                "-inkey",
                pub_path,
                "-sigfile",
                sig_path,
                "-in",
                msg_path,
            ],
            timeout=15,
            check=False,
        )
        if proc.returncode != 0:
            return False, "Ed25519 lockdown receipt signature verification failed."
    return True, None


def verify_proxmox_qm_config_lockdown(
    qm_config_text: str, *, require_headless_console_off: bool = True
) -> Tuple[bool, Optional[str]]:
    """
    Verify Proxmox host `qm config <vmid>` active section stripped standing-access
    surfaces. Stops scanning at `[PENDING]` or `[snapshot]` headers so pending
    changes or old snapshots can never falsely satisfy active-section invariants.
    """
    active_lines: List[str] = []
    for raw_line in qm_config_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("[") and line.endswith("]"):
            break
        active_lines.append(line)

    has_scsi1 = False
    vga_none = False
    for line in active_lines:
        if line.startswith("sshkeys:"):
            return False, "Proxmox VM active config still contains sshkeys after bootstrap."
        if re.match(r"^(?:(?:ide|sata|scsi)[0-9]+|cdrom):", line):
            slot, val = line.split(":", 1)
            val = val.strip()
            # On a live VM, `qm set --ide2 none,media=cdrom` ejects cloud-init media
            # while `--delete ide2` records the slot removal under [PENDING].
            is_ejected = val == "none" or val.startswith("none,")
            if "cloudinit" in val or (("media=cdrom" in val or slot == "cdrom") and not is_ejected):
                return False, f"Proxmox VM active config still attaches cloud-init or CD-ROM media on {slot}."
        if line.startswith("cicustom:"):
            return False, "Proxmox VM active config still contains cicustom vendor snippet."
        if require_headless_console_off and re.match(r"^serial[0-3]:", line):
            slot = line.split(":", 1)[0]
            return False, f"Headless Proxmox VM active config still exposes {slot} console."
        if line.startswith("vga:") and line.split(":", 1)[1].strip() == "none":
            vga_none = True
        if line.startswith("scsi1:"):
            has_scsi1 = True
    if not has_scsi1:
        return False, "Proxmox VM active config is missing dedicated encrypted scsi1 data disk."
    if require_headless_console_off and not vga_none:
        return False, "Headless Proxmox VM active config must set vga: none."
    return True, None


def verify_lockdown_receipt_host(
    payload: Dict[str, Any],
    *,
    runner: CommandRunner = _default_runner,
) -> Dict[str, Any]:
    receipt = payload.get("lockdownReceipt")
    guest_pub_pem = str(payload.get("guestPublicKeyPem") or "")
    expected_instance_id = str(payload.get("expectedInstanceId") or "").strip().lower()
    expected_luks_uuid = str(payload.get("expectedLuksUuid") or "").strip().lower()
    expected_accessd_sha = str(payload.get("expectedAccessdSha256") or "").strip().lower()
    require_serial_off = bool(payload.get("requireSerialConsoleDisabled", True))
    qm_config = payload.get("qmConfig")

    if not UUID_RE.fullmatch(expected_instance_id):
        return {"valid": False, "reason": "expectedInstanceId must be a valid UUID."}
    if not UUID_RE.fullmatch(expected_luks_uuid):
        return {"valid": False, "reason": "expectedLuksUuid must be a valid UUID."}
    if not SHA256_RE.fullmatch(expected_accessd_sha):
        return {"valid": False, "reason": "expectedAccessdSha256 must be a valid 64-char hex digest."}

    if not isinstance(receipt, dict) or not isinstance(receipt.get("payload"), dict):
        return {"valid": False, "reason": "Missing lockdown receipt payload."}
    rp = receipt["payload"]
    if rp.get("lockdownVersion") != 1:
        return {"valid": False, "reason": "Unsupported lockdownVersion."}
    if str(rp.get("instanceId") or "").lower() != expected_instance_id:
        return {"valid": False, "reason": "instanceId mismatch in lockdown receipt."}
    if str(rp.get("luksUuid") or "").lower() != expected_luks_uuid:
        return {"valid": False, "reason": "luksUuid mismatch in lockdown receipt."}
    if str(rp.get("accessdSha256") or "").lower() != expected_accessd_sha:
        return {"valid": False, "reason": "accessdSha256 mismatch in lockdown receipt."}
    for flag, msg in (
        ("luksActive", "LUKS2 disk encryption is not active."),
        ("sshKeysPurged", "Bootstrap orchestrator SSH keys have not been purged."),
        ("cloudInitDisabled", "cloud-init is not disabled after bootstrap."),
        ("qgaExecDisabled", "QEMU guest agent exec/file RPCs are not blacklisted."),
    ):
        if rp.get(flag) is not True:
            return {"valid": False, "reason": msg}
    if require_serial_off and rp.get("serialConsoleDisabled") is not True:
        return {"valid": False, "reason": "Serial console getty is not disabled."}

    try:
        actual_pub_sha = _spki_pem_sha256(guest_pub_pem, runner=runner)
    except Exception:
        return {"valid": False, "reason": "Invalid guest Ed25519 public key PEM."}
    if str(rp.get("guestPubkeySha256") or "").lower() != actual_pub_sha:
        return {"valid": False, "reason": "guestPubkeySha256 does not match guestPublicKeyPem."}

    sig_ok, sig_reason = verify_ed25519_lockdown_signature(receipt, guest_pub_pem, runner=runner)
    if not sig_ok:
        return {"valid": False, "reason": sig_reason}

    if isinstance(qm_config, str):
        qm_ok, qm_reason = verify_proxmox_qm_config_lockdown(
            qm_config, require_headless_console_off=require_serial_off
        )
        if not qm_ok:
            return {"valid": False, "reason": qm_reason}

    return {
        "valid": True,
        "reason": None,
        "guestPubkeySha256": actual_pub_sha,
    }


def _read_stdin_json() -> Dict[str, Any]:
    raw = sys.stdin.buffer.read(MAX_STDIN_BYTES + 1)
    if len(raw) > MAX_STDIN_BYTES:
        raise LockdownError("stdin JSON payload exceeds maximum allowed size.")
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except Exception as exc:
        raise LockdownError("Invalid JSON on stdin.") from exc
    if not isinstance(parsed, dict):
        raise LockdownError("Expected top-level JSON object on stdin.")
    return parsed


def main(argv: Sequence[str]) -> int:
    if len(argv) != 2 or argv[1] not in ("format-workspace", "lockdown", "verify-receipt"):
        sys.stderr.write(
            "usage: hivra-proxmox-lockdown.py <format-workspace|lockdown|verify-receipt>\n"
        )
        return 2
    subcommand = argv[1]
    try:
        payload = _read_stdin_json()
        if subcommand == "format-workspace":
            result = format_workspace(payload)
        elif subcommand == "lockdown":
            result = run_guest_lockdown(payload)
        else:
            result = verify_lockdown_receipt_host(payload)
            if not result.get("valid"):
                sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")
                return 1
        sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")
        return 0
    except LockdownError as exc:
        sys.stderr.write(f"[hivra-lockdown] {exc}\n")
        return 1
    except subprocess.CalledProcessError as exc:
        stderr_snippet = (exc.stderr or b"").decode("utf-8", errors="replace").strip()[:300]
        sys.stderr.write(f"[hivra-lockdown] command failed ({exc.returncode}): {stderr_snippet}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
