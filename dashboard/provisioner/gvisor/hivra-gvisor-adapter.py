#!/usr/bin/env python3
"""Root-only, identity-bound lifecycle adapter for Hivra gVisor computers."""

import base64
import binascii
import errno
import fcntl
import hashlib
import ipaddress
import json
import math
import os
import re
import selectors
import signal
import stat
import subprocess
import sys
import time
from pathlib import Path
from types import ModuleType

VERSION = "2026.10.20.1"
IMAGE = "python:3.13-slim@sha256:9d2e5553305c7c7b0097999bb17187c69b921ccd6bc9d40e4bb5ebe652c00285"
OFFLINE_IMAGE_CONFIG = Path("/opt/hivra/gvisor-adapter/offline-image")
CLAUDE_TERMINAL_IMAGE_CONFIG = Path("/opt/hivra/gvisor-adapter/claude-terminal-image")
CPU_OVERCOMMIT_MAX_CONFIG = Path("/opt/hivra/gvisor-adapter/cpu-overcommit-max")
MIN_CPU_OVERCOMMIT_RATIO = 1.0
MAX_CPU_OVERCOMMIT_RATIO = 4.0
ENCRYPTED_WORKSPACE_ROOT = Path("/var/lib/hivra/encrypted-workspaces")
ENCRYPTED_MAPPER_PREFIX = "hivra-sbx-"
ENCRYPTED_MODES = ("luks2-loopback", "ephemeral-shred")
MIN_ENCRYPTED_WORKSPACE_MB = 256
MAX_ENCRYPTED_WORKSPACE_MB = 65536
ENCRYPTED_FREE_HEADROOM_BYTES = 256 * 1024 * 1024
DEK_BASE64_RE = re.compile(r"^[A-Za-z0-9+/]{86}==$")
LOOP_DEVICE_RE = re.compile(r"^/dev/loop[0-9]+$")
DM_CRYPT_SYSFS = Path("/sys/module/dm_crypt")
LUKS_HEADER_SHRED_BYTES = 16 * 1024 * 1024
CLAUDE_TERMINAL_ENTRYPOINT = ["/usr/local/bin/start-claude-terminal"]
CLAUDE_TERMINAL_HEALTHCHECK = ["CMD", "python3", "-I", "/usr/local/lib/hivra-claude-readiness.py"]
STORAGE_ADMISSION_PROBE = Path("/opt/hivra/gvisor-adapter/storage-admission-probe")
XFS_WORKSPACE_HELPER = Path("/opt/hivra/gvisor-adapter/hivra-gvisor-xfs-workspace.py")
XFS_WORKSPACE_SHA256 = "9fce9c40dd57656fabf01d08b0fc7278b8d5ff89f818904e2e752b4e337cba6e"
TIER_ROOT = Path("/opt/hivra/gvisor-adapter/tier")
RESOLV_CONF = Path("/etc/resolv.conf")
RESOLVED_STUB = Path("/run/systemd/resolve/stub-resolv.conf")
RESOLVED_UPSTREAM = Path("/run/systemd/resolve/resolv.conf")
RESOLVER_SOURCES = (RESOLV_CONF, RESOLVED_UPSTREAM, Path("/run/NetworkManager/resolv.conf"))
# Sandboxes this adapter manages, by the adapter release that created each
# resource (a volume or network keeps the label it was created with) and the
# image its container runs. Update moves a container to this release's IMAGE.
ADMITTED_VERSIONS = ("2026.09.15.1", VERSION)
ADMITTED_IMAGES = (IMAGE,)
PREFIX = "hivra-gvisor-"
LABEL = "cloud.hivra"
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
DIGEST = re.compile(r"^[0-9a-f]{64}$")
EXEC_OUTPUT_LIMIT = 65536
EXEC_ENVELOPE_LIMIT = 192 * 1024
GUEST_EXEC_WRAPPER = r'''import base64,json,os,selectors,signal,subprocess,sys,time
limit=int(sys.argv[1]); timeout=float(sys.argv[2]); argv=sys.argv[3:]
process=subprocess.Popen(argv,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True)
selector=selectors.DefaultSelector(); streams={process.stdout:bytearray(),process.stderr:bytearray()}
for stream in streams: selector.register(stream,selectors.EVENT_READ)
deadline=time.monotonic()+timeout; terminated_at=None; timed_out=False
while selector.get_map() or process.poll() is None:
    now=time.monotonic()
    if not timed_out and now>=deadline:
        timed_out=True; terminated_at=now
        try: os.killpg(process.pid,signal.SIGTERM)
        except ProcessLookupError: pass
    if timed_out and process.poll() is None and now>=terminated_at+1:
        try: os.killpg(process.pid,signal.SIGKILL)
        except ProcessLookupError: pass
    if timed_out and now>=terminated_at+5: break
    events=selector.select(0.05) if selector.get_map() else []
    for key,_ in events:
        chunk=os.read(key.fileobj.fileno(),8192)
        if not chunk:
            selector.unregister(key.fileobj); continue
        target=streams[key.fileobj]
        if len(target)<limit: target.extend(chunk[:limit-len(target)])
for stream in streams:
    try: stream.close()
    except OSError: pass
if process.poll() is None:
    try: os.killpg(process.pid,signal.SIGKILL)
    except ProcessLookupError: pass
try: returncode=process.wait(timeout=1)
except subprocess.TimeoutExpired: returncode=-signal.SIGKILL
if timed_out: exitcode=124
elif returncode<0: exitcode=min(255,128-returncode)
else: exitcode=min(255,returncode)
print(json.dumps({"exitCode":exitcode,"stdoutB64":base64.b64encode(streams[process.stdout]).decode("ascii"),"stderrB64":base64.b64encode(streams[process.stderr]).decode("ascii")},separators=(",",":")))
'''


def fail(message="gVisor computer operation failed"):
    print(message, file=sys.stderr)
    raise SystemExit(1)


def run(argv, *, check=True, capture=True, timeout=120):
    return subprocess.run(argv, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                          stderr=subprocess.PIPE if capture else subprocess.DEVNULL,
                          text=True, timeout=timeout, check=check)


def run_with_stdin_bytes(argv, stdin_bytes, *, check=True, timeout=60):
    """Run a command supplying sensitive key material strictly via stdin.

    Never embeds stdin_bytes in argv, environment variables, temp files, or
    raised exception messages.
    """
    result = subprocess.run(
        argv,
        input=stdin_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
        check=False,
    )
    if check and result.returncode != 0:
        raise subprocess.CalledProcessError(result.returncode, argv)
    return result


def zeroize_bytearray(buf):
    if isinstance(buf, bytearray):
        for index in range(len(buf)):
            buf[index] = 0


def decode_dek_bytearray(dek_b64):
    if not isinstance(dek_b64, str) or not DEK_BASE64_RE.fullmatch(dek_b64):
        fail("Invalid encrypted workspace key material")
    try:
        raw = base64.b64decode(dek_b64, validate=True)
    except (binascii.Error, ValueError):
        fail("Invalid encrypted workspace key material")
    if len(raw) != 64:
        fail("Invalid encrypted workspace key material")
    return bytearray(raw)


def encrypted_paths(sandbox_id):
    return (
        ENCRYPTED_WORKSPACE_ROOT / "images" / f"{sandbox_id}.luks2",
        ENCRYPTED_WORKSPACE_ROOT / "mounts" / sandbox_id,
        ENCRYPTED_WORKSPACE_ROOT / "meta" / f"{sandbox_id}.json",
        f"{ENCRYPTED_MAPPER_PREFIX}{sandbox_id}",
    )


def verify_root_private_dir(path, *, create=False):
    if create:
        path.mkdir(mode=0o700, parents=False, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o077:
        fail("Encrypted workspace directory permissions are unsafe")
    if os.geteuid() == 0 and info.st_uid != 0:
        fail("Encrypted workspace directory ownership is unsafe")


def ensure_encrypted_root_dirs():
    parent = ENCRYPTED_WORKSPACE_ROOT.parent
    if not parent.exists():
        parent.mkdir(mode=0o755, parents=True, exist_ok=True)
    verify_root_private_dir(ENCRYPTED_WORKSPACE_ROOT, create=True)
    for child in ("images", "mounts", "meta"):
        verify_root_private_dir(ENCRYPTED_WORKSPACE_ROOT / child, create=True)


def ensure_dm_crypt_loaded():
    if DM_CRYPT_SYSFS.is_dir():
        return
    result = run(["/sbin/modprobe", "dm_crypt"], check=False, timeout=30)
    if result.returncode != 0 or not DM_CRYPT_SYSFS.is_dir():
        fail("Host kernel dm_crypt module is unavailable for encrypted workspaces")


def read_encrypted_meta(sandbox_id, *, required=False):
    _, _, meta_path, _ = encrypted_paths(sandbox_id)
    try:
        fd = os.open(meta_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        if required:
            fail("Encrypted workspace metadata is missing")
        return None
    except OSError:
        fail("Encrypted workspace metadata could not be read")
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077
                or (os.geteuid() == 0 and info.st_uid != 0)):
            fail("Encrypted workspace metadata permissions are unsafe")
        raw = stream.read(16385)
    if len(raw) > 16384:
        fail("Encrypted workspace metadata is invalid")
    try:
        meta = json.loads(raw.decode("utf-8"))
        if (not isinstance(meta, dict)
                or set(meta) - {"sandboxId", "computerId", "ownerHash", "mode", "luksUuid", "sizeMb", "allowDirectExec", "shredded"}
                or meta.get("sandboxId") != sandbox_id
                or not isinstance(meta.get("computerId"), str) or not UUID.fullmatch(meta["computerId"])
                or not isinstance(meta.get("ownerHash"), str) or not DIGEST.fullmatch(meta["ownerHash"])
                or meta.get("mode") not in ENCRYPTED_MODES
                or not isinstance(meta.get("luksUuid"), str) or not UUID.fullmatch(meta["luksUuid"])
                or type(meta.get("sizeMb")) is not int
                or not (MIN_ENCRYPTED_WORKSPACE_MB <= meta["sizeMb"] <= MAX_ENCRYPTED_WORKSPACE_MB)
                or type(meta.get("allowDirectExec")) is not bool
                or type(meta.get("shredded", False)) is not bool):
            raise ValueError("invalid encrypted metadata")
        return meta
    except (UnicodeDecodeError, ValueError, json.JSONDecodeError):
        fail("Encrypted workspace metadata is invalid")


def write_encrypted_meta(sandbox_id, meta):
    _, _, meta_path, _ = encrypted_paths(sandbox_id)
    tmp_path = meta_path.with_name(f".{sandbox_id}.{os.getpid()}.tmp")
    payload = (json.dumps(meta, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
    fd = os.open(tmp_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp_path, meta_path)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def is_mountpoint(mount_path):
    if not mount_path.exists():
        return False
    result = run(["/bin/mountpoint", "-q", str(mount_path)], check=False, timeout=15)
    return result.returncode == 0


def attached_loop_devices(image_path):
    result = run(["/sbin/losetup", "-j", str(image_path)], check=False, timeout=30)
    if result.returncode != 0 or not result.stdout.strip():
        return []
    devices = []
    for line in result.stdout.splitlines():
        device = line.split(":", 1)[0].strip()
        if LOOP_DEVICE_RE.fullmatch(device):
            devices.append(device)
    return devices


def shred_and_unlink_file(path):
    try:
        fd = os.open(path, os.O_WRONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            fail("Refusing to shred non-regular encrypted workspace file")
        shred_len = min(info.st_size, LUKS_HEADER_SHRED_BYTES)
        remaining = shred_len
        chunk_size = 1024 * 1024
        while remaining > 0:
            step = min(chunk_size, remaining)
            os.write(fd, os.urandom(step))
            remaining -= step
        os.fsync(fd)
    finally:
        os.close(fd)
    os.unlink(path)


def committed_unallocated_encrypted_bytes(images_dir):
    committed = 0
    try:
        entries = list(os.scandir(images_dir))
    except FileNotFoundError:
        return 0
    for entry in entries:
        if not entry.name.endswith(".luks2"):
            continue
        try:
            st = entry.stat(follow_symlinks=False)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        allocated_bytes = getattr(st, "st_blocks", 0) * 512
        if st.st_size > allocated_bytes:
            committed += st.st_size - allocated_bytes
    return committed


def allocate_encrypted_image_file(fd, size_bytes):
    if hasattr(os, "posix_fallocate"):
        try:
            os.posix_fallocate(fd, 0, size_bytes)
            return
        except OSError as exc:
            if exc.errno not in (errno.EOPNOTSUPP, errno.EINVAL, errno.ENOSYS):
                fail("Insufficient host storage for encrypted loopback workspace")
    os.ftruncate(fd, size_bytes)


def encrypted_workspace_create(request):
    enc = request["encryption"]
    mode = enc["mode"]
    size_mb = enc["workspaceSizeMb"]
    allow_direct_exec = bool(enc.get("allowDirectExec", False))
    sandbox_id = request["sandboxId"]
    ensure_dm_crypt_loaded()
    ensure_encrypted_root_dirs()
    image_path, mount_path, meta_path, mapper_name = encrypted_paths(sandbox_id)
    mapper_dev = Path("/dev/mapper") / mapper_name
    if (os.path.lexists(image_path) or os.path.lexists(meta_path)
            or os.path.lexists(mount_path) or os.path.lexists(mapper_dev)):
        fail("Encrypted workspace resources already exist for this sandbox")
    size_bytes = size_mb * 1024 * 1024
    images_dir = ENCRYPTED_WORKSPACE_ROOT / "images"
    stat_res = os.statvfs(images_dir)
    avail_bytes = stat_res.f_bavail * stat_res.f_frsize
    committed_unallocated = committed_unallocated_encrypted_bytes(images_dir)
    effective_avail_bytes = max(0, avail_bytes - committed_unallocated)
    if effective_avail_bytes < size_bytes + ENCRYPTED_FREE_HEADROOM_BYTES:
        fail("Insufficient host storage for encrypted loopback workspace")
    dek = bytearray(os.urandom(64)) if mode == "ephemeral-shred" else decode_dek_bytearray(enc["dekBase64"])
    loop_dev = None
    opened_mapper = False
    mounted = False
    created_image = False
    created_mount_dir = False
    try:
        fd = os.open(image_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        created_image = True
        try:
            allocate_encrypted_image_file(fd, size_bytes)
            os.fsync(fd)
        finally:
            os.close(fd)
        loop_out = run(["/sbin/losetup", "--find", "--show", "--direct-io=on", str(image_path)], timeout=30).stdout.strip()
        if not LOOP_DEVICE_RE.fullmatch(loop_out):
            fail("Could not allocate loopback device for encrypted workspace")
        loop_dev = loop_out
        run_with_stdin_bytes(
            ["/sbin/cryptsetup", "luksFormat", "--batch-mode", "--type", "luks2",
             "--cipher", "aes-xts-plain64", "--key-size", "512", "--hash", "sha256",
             "--pbkdf", "pbkdf2", "--pbkdf-force-iterations", "1000",
             "--key-file", "-", loop_dev],
            bytes(dek),
            timeout=60,
        )
        luks_uuid = run(["/sbin/cryptsetup", "luksUUID", loop_dev], timeout=30).stdout.strip().lower()
        if not UUID.fullmatch(luks_uuid):
            fail("Encrypted workspace LUKS2 UUID verification failed")
        run_with_stdin_bytes(
            ["/sbin/cryptsetup", "luksOpen", "--key-file", "-", loop_dev, mapper_name],
            bytes(dek),
            timeout=60,
        )
        opened_mapper = True
        run(["/sbin/mkfs.ext4", "-q", "-F", str(mapper_dev)], timeout=120)
        os.mkdir(mount_path, 0o700)
        created_mount_dir = True
        run(["/bin/mount", "-o", "nodev,nosuid", str(mapper_dev), str(mount_path)], timeout=30)
        mounted = True
        os.chown(mount_path, 65534, 65534)
        os.chmod(mount_path, 0o700)
        meta = {
            "sandboxId": sandbox_id,
            "computerId": request["computerId"],
            "ownerHash": request["ownerHash"],
            "mode": mode,
            "luksUuid": luks_uuid,
            "sizeMb": size_mb,
            "allowDirectExec": allow_direct_exec,
            "shredded": False,
        }
        write_encrypted_meta(sandbox_id, meta)
        return meta
    except BaseException:
        if mounted:
            run(["/bin/umount", str(mount_path)], check=False, timeout=30)
        if opened_mapper:
            run(["/sbin/cryptsetup", "luksClose", mapper_name], check=False, timeout=30)
        if loop_dev:
            run(["/sbin/losetup", "-d", loop_dev], check=False, timeout=30)
        if created_mount_dir:
            try:
                os.rmdir(mount_path)
            except OSError:
                pass
        if created_image:
            try:
                shred_and_unlink_file(image_path)
            except (OSError, SystemExit):
                try:
                    os.unlink(image_path)
                except OSError:
                    pass
        try:
            os.unlink(meta_path)
        except OSError:
            pass
        raise
    finally:
        zeroize_bytearray(dek)


def encrypted_workspace_open(request):
    sandbox_id = request["sandboxId"]
    meta = read_encrypted_meta(sandbox_id, required=True)
    if (meta["ownerHash"] != request["ownerHash"]
            or meta["computerId"] != request["computerId"]):
        fail("Encrypted workspace identity did not match")
    if meta["mode"] == "ephemeral-shred" or meta.get("shredded"):
        fail("Ephemeral encrypted sandboxes cannot be restarted after stop")
    enc = request.get("encryption")
    if not isinstance(enc, dict) or enc.get("mode") != meta["mode"] or "dekBase64" not in enc:
        fail("Encrypted sandbox requires a valid workspace key to start")
    ensure_dm_crypt_loaded()
    ensure_encrypted_root_dirs()
    image_path, mount_path, _, mapper_name = encrypted_paths(sandbox_id)
    mapper_dev = Path("/dev/mapper") / mapper_name
    if not image_path.is_file() or image_path.is_symlink():
        fail("Encrypted workspace image is missing")
    if is_mountpoint(mount_path) or os.path.lexists(mapper_dev):
        encrypted_workspace_close(request, shred_image=False, remove_meta=False)
    dek = decode_dek_bytearray(enc["dekBase64"])
    loop_dev = None
    opened_mapper = False
    try:
        existing_loops = attached_loop_devices(image_path)
        if existing_loops:
            loop_dev = existing_loops[0]
        else:
            loop_out = run(["/sbin/losetup", "--find", "--show", "--direct-io=on", str(image_path)], timeout=30).stdout.strip()
            if not LOOP_DEVICE_RE.fullmatch(loop_out):
                fail("Could not attach loopback device for encrypted workspace")
            loop_dev = loop_out
        observed_uuid = run(["/sbin/cryptsetup", "luksUUID", loop_dev], timeout=30).stdout.strip().lower()
        if observed_uuid != meta["luksUuid"]:
            fail("Encrypted workspace LUKS2 UUID mismatch")
        if not os.path.lexists(mapper_dev):
            run_with_stdin_bytes(
                ["/sbin/cryptsetup", "luksOpen", "--key-file", "-", loop_dev, mapper_name],
                bytes(dek),
                timeout=60,
            )
            opened_mapper = True
        if not mount_path.exists():
            os.mkdir(mount_path, 0o700)
        if not is_mountpoint(mount_path):
            run(["/bin/mount", "-o", "nodev,nosuid", str(mapper_dev), str(mount_path)], timeout=30)
        return meta
    except BaseException:
        if is_mountpoint(mount_path):
            run(["/bin/umount", str(mount_path)], check=False, timeout=30)
        if opened_mapper or os.path.lexists(mapper_dev):
            run(["/sbin/cryptsetup", "luksClose", mapper_name], check=False, timeout=30)
        if loop_dev:
            run(["/sbin/losetup", "-d", loop_dev], check=False, timeout=30)
        raise
    finally:
        zeroize_bytearray(dek)


def encrypted_workspace_close(request, *, shred_image=False, remove_meta=False):
    sandbox_id = request["sandboxId"]
    image_path, mount_path, meta_path, mapper_name = encrypted_paths(sandbox_id)
    mapper_dev = Path("/dev/mapper") / mapper_name
    if is_mountpoint(mount_path):
        run(["/bin/umount", str(mount_path)], timeout=30)
    if os.path.lexists(mapper_dev):
        run(["/sbin/cryptsetup", "luksClose", mapper_name], timeout=30)
    for loop_dev in attached_loop_devices(image_path):
        run(["/sbin/losetup", "-d", loop_dev], timeout=30)
    if shred_image and os.path.lexists(image_path):
        shred_and_unlink_file(image_path)
    if remove_meta:
        if os.path.lexists(mount_path):
            os.rmdir(mount_path)
        if os.path.lexists(meta_path):
            os.unlink(meta_path)
    elif shred_image:
        meta = read_encrypted_meta(sandbox_id, required=False)
        if meta is not None and not meta.get("shredded"):
            meta["shredded"] = True
            write_encrypted_meta(sandbox_id, meta)
    if (is_mountpoint(mount_path)
            or os.path.lexists(mapper_dev)
            or attached_loop_devices(image_path)
            or (shred_image and os.path.lexists(image_path))
            or (remove_meta and (os.path.lexists(meta_path) or os.path.lexists(mount_path)))):
        fail("Encrypted workspace teardown is unconfirmed")


def has_orphaned_encrypted_resources(sandbox_id):
    image_path, mount_path, meta_path, mapper_name = encrypted_paths(sandbox_id)
    mapper_dev = Path("/dev/mapper") / mapper_name
    return any(os.path.lexists(path) for path in (image_path, mount_path, meta_path, mapper_dev))


def run_bounded(argv, *, timeout, limit):
    process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, start_new_session=True)
    selector = selectors.DefaultSelector()
    streams = {process.stdout: bytearray(), process.stderr: bytearray()}
    for stream in streams:
        selector.register(stream, selectors.EVENT_READ)
    deadline = time.monotonic() + timeout
    timed_out = False
    timed_out_at = None
    while selector.get_map() or process.poll() is None:
        now = time.monotonic()
        if not timed_out and now >= deadline:
            timed_out = True
            timed_out_at = now
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        events = selector.select(0.05) if selector.get_map() else []
        for key, _ in events:
            chunk = os.read(key.fileobj.fileno(), 8192)
            if not chunk:
                selector.unregister(key.fileobj)
                continue
            target = streams[key.fileobj]
            if len(target) < limit:
                target.extend(chunk[:limit - len(target)])
        if timed_out and now >= timed_out_at + 2:
            for stream in list(selector.get_map().values()):
                selector.unregister(stream.fileobj)
                stream.fileobj.close()
            break
        if timed_out and process.poll() is not None and not selector.get_map():
            break
    selector.close()
    try:
        returncode = process.wait(timeout=1)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        returncode = process.wait(timeout=1)
    stdout = bytes(streams[process.stdout]).decode(errors="replace")
    stderr = bytes(streams[process.stderr]).decode(errors="replace")
    for stream in streams:
        stream.close()
    if timed_out:
        raise subprocess.TimeoutExpired(argv, timeout, output=stdout, stderr=stderr)
    return subprocess.CompletedProcess(argv, returncode, stdout, stderr)


def docker(*args, check=True, timeout=120, capture_limit=None):
    argv = ["/usr/bin/docker", *args]
    result = run_bounded(argv, timeout=timeout, limit=capture_limit) if capture_limit else run(
        argv, check=False, timeout=timeout)
    if check and result.returncode != 0:
        raise subprocess.CalledProcessError(result.returncode, argv, result.stdout, result.stderr)
    return result


def prepare_image(*, local_only=False):
    try:
        fd = os.open(OFFLINE_IMAGE_CONFIG, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        if not local_only:
            docker("pull", "--platform", "linux/amd64", IMAGE, timeout=300)
            return ()
    else:
        with os.fdopen(fd, "rb") as config:
            info = os.fstat(config.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022
                    or config.read(len(IMAGE) + 2) not in (IMAGE.encode(), (IMAGE + "\n").encode())):
                fail("The gVisor offline image setting must be root-owned and name the exact pinned image")

    result = docker("image", "inspect", IMAGE, check=False)
    if result.returncode != 0:
        fail("The pinned gVisor offline image is not available locally")
    _, digest = IMAGE.split("@")
    try:
        [image] = json.loads(result.stdout)
        repo_digests = image["RepoDigests"]
        verified = (image["Os"] == "linux" and image["Architecture"] == "amd64"
                    and isinstance(repo_digests, list)
                    and any(f"{repo}@{digest}" in repo_digests
                            for repo in ("python", "library/python", "docker.io/library/python")))
    except (ValueError, TypeError, KeyError):
        verified = False
    if not verified:
        fail("The local gVisor offline image does not match the pinned digest and linux/amd64 platform")
    return ("--pull=never", "--platform", "linux/amd64")


def claude_terminal_config_matches(config):
    if not isinstance(config, dict):
        return False
    healthcheck = config.get("Healthcheck")
    return (config.get("Entrypoint") == CLAUDE_TERMINAL_ENTRYPOINT
            and config.get("Cmd") in (None, [])
            and isinstance(healthcheck, dict) and healthcheck.get("Test") == CLAUDE_TERMINAL_HEALTHCHECK
            and not config.get("Volumes") and not config.get("ExposedPorts"))


def verify_claude_terminal_image(image_id):
    try:
        fd = os.open(CLAUDE_TERMINAL_IMAGE_CONFIG, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as config:
            info = os.fstat(config.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o600
                    or config.read(len(image_id) + 2) not in (image_id.encode(), (image_id + "\n").encode())):
                fail("The Claude terminal workload image is not admitted on this host")
    except OSError:
        fail("The Claude terminal workload image is not admitted on this host")
    result = docker("image", "inspect", image_id, check=False)
    if result.returncode != 0:
        fail("The pinned Claude terminal workload image is not available locally")
    try:
        [image] = json.loads(result.stdout)
        verified = (image["Id"] == image_id and image["Os"] == "linux" and image["Architecture"] == "amd64"
                    and claude_terminal_config_matches(image["Config"]))
    except (KeyError, TypeError, ValueError):
        verified = False
    if not verified:
        fail("The local Claude terminal workload image does not match the pinned image contract")


def valid_cpu_overcommit_ratio(value):
    return (isinstance(value, (int, float)) and not isinstance(value, bool)
            and math.isfinite(value)
            and MIN_CPU_OVERCOMMIT_RATIO <= value <= MAX_CPU_OVERCOMMIT_RATIO
            and round(value * 4) == value * 4)


def canonical_cpu_overcommit_ratio(value):
    ratio = round(float(value) * 4) / 4
    return int(ratio) if ratio.is_integer() else ratio


def host_cpu_overcommit_ceiling():
    try:
        fd = os.open(CPU_OVERCOMMIT_MAX_CONFIG, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return MAX_CPU_OVERCOMMIT_RATIO
    except OSError:
        fail("The gVisor host CPU overcommit ceiling could not be read")
    with os.fdopen(fd, "rb") as config:
        info = os.fstat(config.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
            fail("The gVisor host CPU overcommit ceiling must be root-owned with mode 0600")
        raw = config.read(33)
    if len(raw) > 32:
        fail("The gVisor host CPU overcommit ceiling is invalid")
    try:
        text = raw.decode("ascii").strip()
        if not re.fullmatch(r"\d+(?:\.\d{1,2})?", text):
            raise ValueError
        ceiling = float(text)
    except (UnicodeDecodeError, ValueError):
        fail("The gVisor host CPU overcommit ceiling is invalid")
    if not valid_cpu_overcommit_ratio(ceiling):
        fail("The gVisor host CPU overcommit ceiling is out of bounds")
    return ceiling


def resolve_cpu_overcommit_ratio(request):
    ratio = request.get("cpuOvercommitRatio", MIN_CPU_OVERCOMMIT_RATIO)
    if not valid_cpu_overcommit_ratio(ratio):
        fail("Invalid gVisor CPU overcommit ratio")
    if float(ratio) > host_cpu_overcommit_ceiling():
        fail("Requested gVisor CPU overcommit ratio exceeds this host's configured ceiling")
    return canonical_cpu_overcommit_ratio(ratio)


def cpu_shares_for(cpu):
    # Proportional fair-share weight (1 vCPU = 1024 shares, mapped by Docker to
    # cgroup v2 cpu.weight) so a busy sandbox cannot starve siblings under CPU overcommit.
    return max(2, min(262144, round(float(cpu) * 1024)))


def valid_encryption(encryption, operation):
    if not isinstance(encryption, dict):
        fail("Invalid gVisor encryption configuration")
    allowed_keys = {"mode", "workspaceSizeMb", "dekBase64", "allowDirectExec"}
    if set(encryption) - allowed_keys:
        fail("Invalid gVisor encryption configuration")
    mode = encryption.get("mode")
    if mode not in ENCRYPTED_MODES:
        fail("Invalid gVisor encryption mode")
    if operation == "create":
        size_mb = encryption.get("workspaceSizeMb")
        if (type(size_mb) is not int
                or not (MIN_ENCRYPTED_WORKSPACE_MB <= size_mb <= MAX_ENCRYPTED_WORKSPACE_MB)):
            fail("Invalid encrypted workspace size")
        if "allowDirectExec" in encryption and type(encryption["allowDirectExec"]) is not bool:
            fail("Invalid encrypted workspace exec policy")
    else:
        if "workspaceSizeMb" in encryption or "allowDirectExec" in encryption:
            fail("Invalid encrypted workspace field for operation")
    if mode == "ephemeral-shred":
        if "dekBase64" in encryption:
            fail("Ephemeral encrypted sandboxes generate keys in guest RAM and do not accept a DEK")
    elif operation in {"create", "start"}:
        dek_b64 = encryption.get("dekBase64")
        if not isinstance(dek_b64, str) or not DEK_BASE64_RE.fullmatch(dek_b64):
            fail("Encrypted loopback workspace requires a valid 512-bit DEK")
        try:
            if len(base64.b64decode(dek_b64, validate=True)) != 64:
                raise ValueError
        except (binascii.Error, ValueError):
            fail("Encrypted loopback workspace requires a valid 512-bit DEK")
    elif "dekBase64" in encryption:
        fail("Encrypted workspace key material is only permitted on create or start")


def valid_input(document):
    if not isinstance(document, dict) or set(document) - {
        "operation", "ownerHash", "computerId", "sandboxId", "cpu", "memoryMb", "hostMemoryReserveMb",
        "cpuOvercommitRatio", "argv", "requireDiskAdmission", "workload", "tier", "encryption",
    }:
        fail("Invalid gVisor computer request")
    operation = document.get("operation")
    if operation not in {"create", "status", "start", "stop", "resize", "exec", "delete", "update",
                         "tier-checkpoint", "tier-restore", "tier-retire"}:
        fail("Invalid gVisor computer operation")
    if "encryption" in document:
        if operation not in {"create", "status", "start", "stop", "resize", "delete", "update"}:
            fail("Invalid gVisor encryption operation scope")
        if "tier" in document:
            fail("Encrypted loopback workspaces do not support tier handoff")
        if document.get("requireDiskAdmission"):
            fail("Encrypted loopback workspaces use bounded sparse LUKS2 allocation instead of XFS volume admission")
        valid_encryption(document["encryption"], operation)
    if "workload" in document:
        workload = document["workload"]
        if (not isinstance(workload, dict) or set(workload) != {"kind", "image"}
                or workload["kind"] != "claude-terminal" or not isinstance(workload["image"], str)
                or not re.fullmatch(r"sha256:[0-9a-f]{64}", workload["image"])):
            fail("Invalid gVisor workload")
        if operation == "update":
            fail("Update is not supported for the Claude terminal workload")
    if "requireDiskAdmission" in document and (document["requireDiskAdmission"] is not True
                                               or operation not in {"create", "start"}):
        fail("Invalid gVisor disk admission scope")
    if "cpuOvercommitRatio" in document:
        if operation not in {"create", "start", "resize", "update", "tier-restore"}:
            fail("Invalid gVisor CPU overcommit ratio scope")
        if not valid_cpu_overcommit_ratio(document["cpuOvercommitRatio"]):
            fail("Invalid gVisor CPU overcommit ratio")
    for key in ("computerId", "sandboxId"):
        if not isinstance(document.get(key), str) or not UUID.fullmatch(document[key]):
            fail("Invalid gVisor computer identity")
    if not isinstance(document.get("ownerHash"), str) or not DIGEST.fullmatch(document["ownerHash"]):
        fail("Invalid gVisor owner identity")
    if operation in {"create", "resize", "tier-restore"}:
        cpu = document.get("cpu")
        memory = document.get("memoryMb")
        if not isinstance(cpu, (int, float)) or isinstance(cpu, bool) or not math.isfinite(cpu) or cpu < 0.5 or cpu > 32:
            fail("Invalid gVisor CPU limit")
        if not isinstance(memory, int) or isinstance(memory, bool) or memory < 512 or memory > 131072:
            fail("Invalid gVisor memory limit")
    if operation in {"create", "start", "resize", "update", "tier-restore"}:
        reserve = document.get("hostMemoryReserveMb")
        if not isinstance(reserve, int) or isinstance(reserve, bool) or reserve < 512 or reserve > 1048576:
            fail("Invalid gVisor host memory reserve")
    if operation == "exec":
        argv = document.get("argv")
        if (not isinstance(argv, list) or not argv or len(argv) > 32
                or any(not isinstance(arg, str) or not arg or len(arg.encode()) > 4096 or "\x00" in arg for arg in argv)
                or sum(len(arg.encode()) for arg in argv) > 16384):
            fail("Invalid gVisor command")
    if operation in {"tier-checkpoint", "tier-restore", "tier-retire"}:
        tier = document.get("tier")
        fields = {"generation", "logicalSandboxId", "runtime", "helperSha"}
        digests = ("runtime", "helperSha")
        if operation != "tier-retire":
            fields.update(("key", "codecSha"))
            digests += ("key", "codecSha")
        if operation == "tier-restore":
            fields.add("receipt")
        if (not isinstance(tier, dict) or tier.keys() != fields
                or any(not isinstance(tier[k], str) or not UUID.fullmatch(tier[k])
                       for k in ("generation", "logicalSandboxId"))
                or any(not isinstance(tier[k], str) or not DIGEST.fullmatch(tier[k]) for k in digests)
                or (operation == "tier-restore" and
                    (not isinstance(tier["receipt"], dict) or tier["logicalSandboxId"] == document["sandboxId"]))):
            fail("Invalid gVisor tier request")
    elif "tier" in document:
        fail("Invalid gVisor tier scope")
    return document


def names(request):
    suffix = request["sandboxId"]
    return PREFIX + suffix, PREFIX + "workspace-" + suffix, PREFIX + "net-" + suffix


def bridge_name(request):
    """Deterministic <=15-char Linux bridge name matched by the host egress guard (`hgv-+`)."""
    return "hgv-" + hashlib.sha256(request["sandboxId"].encode("ascii")).hexdigest()[:11]


def expected_labels(request, *, encryption_meta=None):
    labels = {
        f"{LABEL}.adapter": VERSION,
        f"{LABEL}.owner": request["ownerHash"],
        f"{LABEL}.computer": request["computerId"],
        f"{LABEL}.sandbox": request["sandboxId"],
    }
    if workload := request.get("workload"):
        labels[f"{LABEL}.workload"] = workload["kind"]
        labels[f"{LABEL}.workload-image"] = workload["image"]
    if encryption_meta is not None:
        labels[f"{LABEL}.encryption-mode"] = encryption_meta["mode"]
        labels[f"{LABEL}.luks-uuid"] = encryption_meta["luksUuid"]
        labels[f"{LABEL}.direct-exec"] = "allowed" if encryption_meta.get("allowDirectExec") else "disabled"
    return labels


def helper_name(request):
    return names(request)[0] + "-workspace-init"


def expected_helper_labels(request):
    return {**expected_labels(request), f"{LABEL}.role": "workspace-init"}


def container_encryption_labels(labels):
    mode = labels.get(f"{LABEL}.encryption-mode")
    luks_uuid = labels.get(f"{LABEL}.luks-uuid")
    direct_exec = labels.get(f"{LABEL}.direct-exec")
    present = [v is not None for v in (mode, luks_uuid, direct_exec)]
    if not any(present):
        return None
    if not all(present):
        return False
    if (mode not in ENCRYPTED_MODES
            or not isinstance(luks_uuid, str) or not UUID.fullmatch(luks_uuid)
            or direct_exec not in {"disabled", "allowed"}):
        return False
    return {"mode": mode, "luksUuid": luks_uuid, "allowDirectExec": direct_exec == "allowed"}


def owned_labels(labels, request, *, check_encryption=False):
    """This sandbox's identity, created by any admitted adapter release."""
    expected = expected_labels(request)
    enc = container_encryption_labels(labels)
    if enc is False:
        return False
    if check_encryption:
        req_enc = request.get("encryption")
        if req_enc is not None:
            if enc is None or enc["mode"] != req_enc["mode"]:
                return False
    elif enc is not None:
        return False
    return (labels.get(f"{LABEL}.adapter") in ADMITTED_VERSIONS
            and ("workload" in request
                 or not {f"{LABEL}.workload", f"{LABEL}.workload-image"}.intersection(labels))
            and all(labels.get(key) == value for key, value in expected.items() if key != f"{LABEL}.adapter"))


def previous_name(request):
    return names(request)[0] + "-previous"


def capability_set(values):
    """Return Docker capability names in their canonical prefix-free form."""
    if values is None:
        return set()
    if not isinstance(values, list):
        raise ValueError("invalid Docker capability evidence")
    capabilities = set()
    for value in values:
        if not isinstance(value, str) or not re.fullmatch(r"(?:CAP_)?[A-Z][A-Z0-9_]*", value):
            raise ValueError("invalid Docker capability evidence")
        capabilities.add(value[4:] if value.startswith("CAP_") else value)
    return capabilities


def has_nocopy_workspace_mount(host, volume):
    mounts = host.get("Mounts")
    if not isinstance(mounts, list) or len(mounts) != 1:
        return False
    mount = mounts[0]
    options = mount.get("VolumeOptions")
    return (mount.get("Type") == "volume"
            and mount.get("Source") == volume
            and mount.get("Target") == "/workspace"
            and isinstance(options, dict)
            and options.get("NoCopy") is True)


def host_resolver_source():
    try:
        source = RESOLV_CONF.resolve(strict=True)
        if source == RESOLVED_STUB:
            source = RESOLVED_UPSTREAM
        if source not in RESOLVER_SOURCES:
            return None
        fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as conf:
            info = os.fstat(conf.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022
                    or not info.st_mode & stat.S_IROTH):
                return None
            data = conf.read(16385)
        if len(data) > 16384:
            return None
        servers = []
        for line in data.decode("ascii").splitlines():
            fields = line.partition("#")[0].partition(";")[0].split()
            if fields and fields[0] == "nameserver":
                if len(fields) != 2 or "%" in fields[1]:
                    return None
                servers.append(ipaddress.ip_address(fields[1]))
        if servers and all(not (server.is_loopback or server.is_unspecified or server.is_multicast)
                           for server in servers):
            return source
    except (OSError, ValueError, RuntimeError):
        return None
    return None


def has_encrypted_workspace_mount(host, mounts, mount_path):
    settings = host.get("Mounts")
    workspace = [mount for mount in mounts if mount.get("Destination") == "/workspace"]
    workspace_settings = [mount for mount in settings if mount.get("Target") == "/workspace"]
    if len(workspace) != 1 or len(workspace_settings) != 1:
        return False
    mount = workspace[0]
    config = workspace_settings[0]
    expected_source = str(mount_path)
    return (mount.get("Type") == "bind" and mount.get("Source") == expected_source
            and mount.get("Destination") == "/workspace" and mount.get("RW") is True
            and mount.get("Propagation") == "rprivate"
            and config.get("Type") == "bind" and config.get("Source") == expected_source
            and config.get("Target") == "/workspace" and config.get("ReadOnly") is not True
            and config.get("BindOptions") in ({"NonRecursive": True},
                                              {"NonRecursive": True, "Propagation": "rprivate"}))


def has_sandbox_mounts(host, mounts, volume, allow_resolver, *, encrypted_mount=None):
    settings = host.get("Mounts")
    if not isinstance(settings, list) or len(settings) != len(mounts):
        return False
    if encrypted_mount is not None:
        if not has_encrypted_workspace_mount(host, mounts, encrypted_mount):
            return False
    else:
        workspace = [mount for mount in mounts if mount.get("Destination") == "/workspace"]
        workspace_settings = [mount for mount in settings if mount.get("Target") == "/workspace"]
        if (not has_nocopy_workspace_mount({"Mounts": workspace_settings}, volume)
                or len(workspace) != 1 or workspace[0].get("Type") != "volume"
                or workspace[0].get("Name") != volume or workspace[0].get("RW") is not True):
            return False
    if len(mounts) == 1:
        return True
    if not allow_resolver or len(mounts) != 2:
        return False
    mount = next(mount for mount in mounts if mount.get("Destination") != "/workspace")
    config = next(mount for mount in settings if mount.get("Target") != "/workspace")
    return (mount.get("Type") == "bind" and mount.get("Destination") == str(RESOLV_CONF)
            and mount.get("Source") in tuple(map(str, RESOLVER_SOURCES))
            and mount.get("RW") is False and mount.get("Propagation") == "rprivate"
            and config.get("Type") == "bind" and config.get("Source") == mount.get("Source")
            and config.get("Target") == str(RESOLV_CONF) and config.get("ReadOnly") is True
            and config.get("BindOptions") in ({"NonRecursive": True},
                                              {"NonRecursive": True, "Propagation": "rprivate"}))


def inspect_container(name, request, *, required=True):
    result = docker("inspect", name, check=False)
    if result.returncode != 0:
        listed = docker("ps", "-a", "--filter", f"name=^/{name}$", "--format", "{{.Names}}", check=False)
        if listed.returncode != 0 or listed.stdout.strip():
            fail("The gVisor computer could not be inspected")
        if required:
            fail("The gVisor computer was not found")
        return None
    try:
        item = json.loads(result.stdout)[0]
        config = item["Config"]
        labels = config["Labels"] or {}
        if not owned_labels(labels, request, check_encryption=True):
            fail("The gVisor computer identity did not match")
        enc = container_encryption_labels(labels)
        encrypted_mount = encrypted_paths(request["sandboxId"])[1] if enc else None
        host = item["HostConfig"]
        _, volume, network = names(request)
        ports = item.get("NetworkSettings", {}).get("Ports") or {}
        mounts = item.get("Mounts") or []
        workload = request.get("workload")
        image_matches = (config.get("Image") in ADMITTED_IMAGES if workload is None else
                         config.get("Image") == item.get("Image") == workload["image"]
                         and claude_terminal_config_matches(config))
        if (host.get("Runtime") != "runsc" or host.get("Privileged") is not False
                or host.get("ReadonlyRootfs") is not True or host.get("NetworkMode") != network
                or (host.get("Binds") or []) or (host.get("Devices") or [])
                or (host.get("DeviceCgroupRules") or []) or capability_set(host.get("CapAdd"))
                or (host.get("PortBindings") or {}) or ports
                or host.get("PidMode") not in {"", None} or host.get("UsernsMode") not in {"", None}
                or host.get("IpcMode") not in {"", "private", None} or host.get("UTSMode") not in {"", None}
                or host.get("CgroupnsMode") not in {"", "private", None}
                or config.get("User") != "65534:65534" or not image_matches
                or float(host.get("NanoCpus", 0)) <= 0 or int(host.get("Memory", 0)) <= 0
                or (int(host.get("CpuShares") or 0) != 0 and not (2 <= int(host.get("CpuShares") or 0) <= 262144))
                or int(host.get("MemorySwap", 0)) != int(host.get("Memory", 0))
                or int(host.get("PidsLimit", 0)) != 256
                or capability_set(host.get("CapDrop")) != {"ALL"}
                or not any(value.startswith("no-new-privileges") for value in (host.get("SecurityOpt") or []))
                or (host.get("Tmpfs") or {}).get("/tmp") != "rw,noexec,nosuid,nodev,size=128m"
                or not has_sandbox_mounts(host, mounts, volume, allow_resolver=workload is None,
                                          encrypted_mount=encrypted_mount)):
            fail("The gVisor computer isolation evidence did not match")
        return item
    except (KeyError, IndexError, TypeError, ValueError, json.JSONDecodeError):
        fail("The gVisor computer evidence was invalid")


def inspect_helper(request, *, required=False):
    name = helper_name(request)
    result = docker("inspect", name, check=False)
    if result.returncode != 0:
        listed = docker("ps", "-a", "--filter", f"name=^/{name}$", "--format", "{{.Names}}", check=False)
        if listed.returncode != 0 or listed.stdout.strip():
            fail("The gVisor workspace helper could not be inspected")
        if required:
            fail("The gVisor workspace helper was not found")
        return None
    try:
        item = json.loads(result.stdout)[0]
        labels = item["Config"]["Labels"] or {}
        host = item["HostConfig"]
        _, volume, _ = names(request)
        mounts = item.get("Mounts") or []
        expected = expected_helper_labels(request)
        if (set(labels) != set(expected) or not owned_labels(labels, request)
                or labels.get(f"{LABEL}.role") != expected[f"{LABEL}.role"]
                or host.get("Runtime") != "runsc" or host.get("Privileged") is not False
                or host.get("ReadonlyRootfs") is not True or host.get("NetworkMode") != "none"
                or (host.get("Binds") or []) or (host.get("Devices") or [])
                or (host.get("DeviceCgroupRules") or []) or (host.get("PortBindings") or {})
                or capability_set(host.get("CapDrop")) != {"ALL"}
                or capability_set(host.get("CapAdd")) != {"CHOWN"}
                or not any(value.startswith("no-new-privileges") for value in (host.get("SecurityOpt") or []))
                or int(host.get("NanoCpus", 0)) != 500_000_000
                or int(host.get("Memory", 0)) != 128 * 1024 * 1024
                or int(host.get("MemorySwap", 0)) != 128 * 1024 * 1024
                or int(host.get("PidsLimit", 0)) != 32
                or item["Config"].get("Image") != IMAGE
                or item["Config"].get("Cmd") != ["/bin/chown", "65534:65534", "/workspace"]
                or len(mounts) != 1 or mounts[0].get("Type") != "volume"
                or mounts[0].get("Name") != volume or mounts[0].get("Destination") != "/workspace"
                or mounts[0].get("RW") is not True):
            fail("The gVisor workspace helper identity did not match")
        return item
    except (KeyError, IndexError, TypeError, ValueError, json.JSONDecodeError):
        fail("The gVisor workspace helper evidence was invalid")


def require_helper_absent(request):
    if inspect_helper(request, required=False) is not None:
        fail("The gVisor computer has an orphaned workspace helper")


def inspect_resource(kind, name, request, *, required=False):
    result = docker(kind, "inspect", name, check=False)
    if result.returncode != 0:
        listed = docker(kind, "ls", "--filter", f"name=^{name}$", "--format", "{{.Name}}", check=False)
        if listed.returncode != 0 or listed.stdout.strip():
            fail("The gVisor computer resource could not be inspected")
        if required:
            fail("The gVisor computer resource was not found")
        return False
    try:
        item = json.loads(result.stdout)[0]
        labels = item.get("Labels") or item.get("Config", {}).get("Labels") or {}
        if not owned_labels(labels, request):
            fail("The gVisor computer resource identity did not match")
        return True
    except (IndexError, TypeError, json.JSONDecodeError):
        fail("The gVisor computer resource evidence was invalid")


def host_capacity(exclude_name=None):
    cpu_total = os.cpu_count() or 0
    memory_total = 0
    memory_available = 0
    with open("/proc/meminfo", encoding="ascii") as stream:
        for line in stream:
            if line.startswith("MemTotal:"):
                memory_total = int(line.split()[1]) // 1024
            elif line.startswith("MemAvailable:"):
                memory_available = int(line.split()[1]) // 1024
    if cpu_total < 1 or memory_total < 1024:
        fail("Host capacity is unavailable")
    committed_cpu = 0.0
    committed_memory = 0
    listed = docker("ps", "--format", "{{.Names}}")
    for name in listed.stdout.splitlines():
        if not name or name == exclude_name:
            continue
        try:
            item = json.loads(docker("inspect", name).stdout)[0]
            cpu_limit = float(item["HostConfig"].get("NanoCpus", 0)) / 1_000_000_000
            memory_limit = int(item["HostConfig"].get("Memory", 0)) // (1024 * 1024)
            if cpu_limit <= 0 or memory_limit <= 0:
                fail("Every existing Docker workload needs explicit CPU and memory limits before gVisor admission")
            committed_cpu += cpu_limit
            committed_memory += memory_limit
        except (KeyError, IndexError, TypeError, ValueError, json.JSONDecodeError):
            fail("Existing gVisor capacity evidence was invalid")
    return cpu_total, memory_total, memory_available, committed_cpu, committed_memory


def admit(name, cpu, memory, host_memory_reserve, cpu_overcommit_ratio=MIN_CPU_OVERCOMMIT_RATIO):
    if not valid_cpu_overcommit_ratio(cpu_overcommit_ratio):
        fail("Invalid gVisor CPU overcommit ratio")
    if float(cpu_overcommit_ratio) > host_cpu_overcommit_ceiling():
        fail("Requested gVisor CPU overcommit ratio exceeds this host's configured ceiling")
    total_cpu, total_memory, available_memory, used_cpu, used_memory = host_capacity(name)
    # Per-sandbox CPU and memory limits remain hard cgroup ceilings (--cpus,
    # --memory, --memory-swap). Host CPU admission allows bounded overcommit
    # (1.0x-4.0x) with proportional --cpu-shares fair scheduling, while RAM
    # stays strictly 1:1 with host reserve and live headroom (zero RAM overcommit).
    total_cpu_milli = total_cpu * 1000
    used_cpu_milli = round(used_cpu * 1000)
    req_cpu_milli = round(float(cpu) * 1000)
    ratio_milli = round(float(cpu_overcommit_ratio) * 1000)
    allowed_cpu_milli = (total_cpu_milli * ratio_milli) // 1000
    allowed_memory = max(0, total_memory - host_memory_reserve)
    live_memory_headroom = max(0, available_memory - host_memory_reserve)
    if (req_cpu_milli > total_cpu_milli
            or used_cpu_milli + req_cpu_milli > allowed_cpu_milli
            or used_memory + memory > allowed_memory
            or memory > live_memory_headroom):
        fail("The connected host does not have enough uncommitted capacity")


def storage_budget(values, available, operation):
    if (set(values) != {"recovery", "outstanding", "workspace", "setup", "restart"}
            or any(type(amount) is not int or amount < 0 for amount in values.values())
            or values["recovery"] <= 0 or type(available) is not int or available < 0):
        raise ValueError("Invalid storage budget")
    increment = values["workspace"] + values["setup"] if operation == "create" else values["restart"]
    return available >= values["recovery"] + values["outstanding"] + increment


def check_storage(sample, operation, observations=None):
    if (type(sample["version"]) is not int or sample["version"] != 1
            or sample["backing"] not in {"fixed", "thin"}
            or not isinstance(sample["filesystems"], list) or not sample["filesystems"]
            or not isinstance(sample["pools"], list)
            or bool(sample["pools"]) != (sample["backing"] == "thin")):
        raise ValueError("Invalid storage topology")
    devices, pools, checks = set(), set(), []
    for filesystem in sample["filesystems"]:
        path = Path(filesystem["path"])
        if not path.is_absolute() or not path.is_dir():
            raise ValueError("Invalid storage root")
        device = path.stat().st_dev
        if device in devices:
            raise ValueError("Duplicate storage filesystem")
        devices.add(device)
        reading = os.statvfs(path)
        capacity = (reading.f_bavail * reading.f_frsize, reading.f_favail)
        if observations is not None:
            prior_device, before = observations.setdefault(str(path), (device, capacity))
            if prior_device != device:
                raise ValueError("Storage mount changed while checking admission")
            capacity = tuple(min(prior, fresh) for prior, fresh in zip(before, capacity))
        checks.append(storage_budget(filesystem["bytes"], capacity[0], operation))
        checks.append(storage_budget(filesystem["inodes"], capacity[1], operation))
    if operation == "create" and any(sum(fs[dimension]["workspace"] for fs in sample["filesystems"]) <= 0
                                     for dimension in ("bytes", "inodes")):
        raise ValueError("Missing enforced workspace budget")
    for pool in sample["pools"]:
        identity = pool["identity"]
        if (not isinstance(identity, str) or not identity or identity in pools or pool["writable"] is not True):
            raise ValueError("Invalid thin pool")
        pools.add(identity)
        for dimension in ("data", "metadata"):
            checks.append(storage_budget(pool[dimension]["budget"], pool[dimension]["available"], operation))
    return all(checks)


def workspace_quota(sample, request):
    fd = os.open(XFS_WORKSPACE_HELPER, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(source.fileno())
        code = source.read(65537)
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022
            or len(code) > 65536 or hashlib.sha256(code).hexdigest() != XFS_WORKSPACE_SHA256):
        raise ValueError("XFS workspace helper identity did not match")
    module = ModuleType("hivra_pinned_xfs_workspace")
    sys.modules[module.__name__] = module
    exec(compile(code, str(XFS_WORKSPACE_HELPER), "exec"), module.__dict__)
    policy = module.Policy(**sample["xfsWorkspace"], adapter_versions=ADMITTED_VERSIONS)
    endpoint = json.loads(docker("context", "inspect", "--format", "{{json .Endpoints.docker.Host}}").stdout)
    if endpoint != "unix://" + policy.docker_socket or os.environ.get("DOCKER_HOST", endpoint) != endpoint:
        raise ValueError("Docker CLI and XFS proof must use the same local daemon")
    quota = module.XFSWorkspaceQuotas(policy)
    workspace = module.Workspace(request["sandboxId"], request["computerId"], request["ownerHash"])
    if request["operation"] == "create":
        quota.probe_create(workspace)
    else:
        quota.verify(workspace)
    listed = docker("volume", "ls", "--format", "{{.Name}}").stdout.splitlines()
    volumes = [name for name in listed if name.startswith(PREFIX + "workspace-")]
    retained = []
    for name in volumes:
        [item] = json.loads(docker("volume", "inspect", name).stdout)
        labels = item["Labels"]
        saved = module.Workspace(labels[f"{LABEL}.sandbox"], labels[f"{LABEL}.computer"], labels[f"{LABEL}.owner"])
        if saved.name != name:
            raise ValueError("Managed workspace inventory identity did not match")
        retained.append(saved)
    commitments = [proof for proof in quota.commitments(retained) if not tier_cold_workspace(proof.workspace)]
    device = Path(policy.xfs_mount).stat().st_dev
    [domain] = [row for row in sample["filesystems"] if Path(row["path"]).stat().st_dev == device]
    expected = {"bytes": (policy.hard_bytes, sum(p.outstanding_bytes for p in commitments)),
                "inodes": (policy.hard_inodes, sum(p.outstanding_inodes for p in commitments))}
    for name, (limit, committed) in expected.items():
        if domain[name]["workspace"] != limit:
            raise ValueError("Quota envelope did not match live enforced commitments")
        domain[name]["outstanding"] += committed
    return quota, workspace


def tier_cold_workspace(workspace):
    fence = TIER_ROOT / ("fenced-" + workspace.sandbox_id)
    if not os.path.lexists(fence):
        return False
    saved = json.loads(tier_file(fence))
    request = {"sandboxId": workspace.sandbox_id, "ownerHash": workspace.owner_hash, "computerId": workspace.computer_id}
    if any(saved.get(field) != value for field, value in request.items()):
        raise ValueError("Cold workspace fence identity changed")
    name, volume, _ = names(request)
    current = inspect_container(name, request, required=False)
    if current is None or current["State"]["Status"] != "exited" or current["State"]["Running"]:
        return False
    return (current["HostConfig"]["RestartPolicy"]["Name"] in {"no", ""}
            and docker("ps", "-q", "--filter", f"volume={volume}").stdout == "")


def disk_admission(request):
    try:
        for path, kind in ((STORAGE_ADMISSION_PROBE.parent, stat.S_ISDIR), (STORAGE_ADMISSION_PROBE, stat.S_ISREG)):
            info = path.lstat()
            if not kind(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
                raise ValueError("Unsafe storage probe")
        result = run_bounded([str(STORAGE_ADMISSION_PROBE), request["operation"], *names(request)],
                             timeout=8, limit=32768)
        if result.returncode != 0:
            raise ValueError("Storage probe failed")
        sample = json.loads(result.stdout)
        observations = {}
        check_storage(sample, request["operation"], observations)
        quota = workspace_quota(sample, request)
        if check_storage(sample, request["operation"], observations):
            return quota
        code = "disk_capacity"
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, IndexError, AttributeError, RuntimeError):
        code = "disk_unverified"
    disk_denial(request, code)
    return False


def disk_denial(request, code):
    denial = {key: request[key] for key in ("operation", "computerId", "sandboxId")}
    print("HIVRA_GVISOR_ADMISSION_V1 " + json.dumps({**denial, "version": 1, "code": code},
                                                     separators=(",", ":")), flush=True)


def initialize_workspace(request, volume, pull_options=()):
    helper = helper_name(request)
    helper_labels = expected_helper_labels(request)
    helper_label_args = [value for pair in helper_labels.items()
                         for value in ("--label", f"{pair[0]}={pair[1]}")]
    docker("run", *pull_options, "--name", helper, "--runtime=runsc", "--network=none",
           "--cap-drop=ALL", "--cap-add=CHOWN", "--security-opt=no-new-privileges",
           "--read-only", "--pids-limit", "32", "--cpus", "0.5",
           "--memory", "128m", "--memory-swap", "128m", *helper_label_args,
           "--mount", f"type=volume,src={volume},dst=/workspace", IMAGE,
           "/bin/chown", "65534:65534", "/workspace")
    inspect_helper(request, required=True)
    docker("rm", helper)
    require_helper_absent(request)


def tier_file(path, expected=None):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(source.fileno())
        payload = source.read(262145)
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077
            or len(payload) > 262144 or (expected and hashlib.sha256(payload).hexdigest() != expected)):
        raise ValueError("Invalid tier file")
    return payload


def dispatch_tier(request):
    for path in (TIER_ROOT.parent, TIER_ROOT):
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
            fail("Invalid gVisor tier host configuration")
    modules = {}
    fields = [("handoff", "helperSha")]
    if request["operation"] != "tier-retire":
        fields.append(("generation", "codecSha"))
    for name, digest in fields:
        path = TIER_ROOT / (name + ".py")
        module = ModuleType("hivra_tier_" + name)
        sys.modules[module.__name__] = module
        exec(compile(tier_file(path, request["tier"][digest]), str(path), "exec"), module.__dict__)
        modules[name] = module
    modules["handoff"].dispatch(sys.modules[__name__], modules.get("generation"), request)


def dispatch_tier_guard(request):
    operation = request["operation"]
    retired = os.path.lexists(TIER_ROOT / ("retired-" + request["sandboxId"]))
    if operation in {"tier-checkpoint", "tier-restore", "tier-retire"}:
        if has_orphaned_encrypted_resources(request["sandboxId"]):
            fail("Encrypted loopback workspaces do not support tier handoff")
        if retired and operation != "tier-retire":
            fail("This local sandbox generation is retired")
        dispatch_tier(request)
        return True
    if retired or os.path.lexists(TIER_ROOT / ("fenced-" + request["sandboxId"])):
        if operation == "status":
            status(request)
            return True
        fail("This local sandbox generation is fenced")
    return False


def create_container(request, cpu, memory, name=None, *, pull_options=(), encryption_meta=None):
    """The sandbox container: this release's labels and IMAGE, the owned
    network and the existing workspace volume (or encrypted LUKS2 bind mount),
    never copied into."""
    default_name, volume, network = names(request)
    labels = expected_labels(request, encryption_meta=encryption_meta)
    label_args = [value for pair in labels.items() for value in ("--label", f"{pair[0]}={pair[1]}")]
    workload = request.get("workload")
    resolver = host_resolver_source() if workload is None else None
    resolver_mount = ("--mount", f"type=bind,src={resolver},dst={RESOLV_CONF},readonly,bind-recursive=disabled") if resolver else ()
    if encryption_meta is not None:
        mount_path = encrypted_paths(request["sandboxId"])[1]
        workspace_mount = f"type=bind,src={mount_path},dst=/workspace,bind-propagation=rprivate,bind-recursive=disabled"
    else:
        workspace_mount = f"type=volume,src={volume},dst=/workspace,volume-nocopy"
    if workload is not None:
        pull_options = ("--pull=never", "--platform", "linux/amd64")
        command = (workload["image"],)
    else:
        command = (IMAGE, "/bin/sh", "-c", "trap 'exit 0' TERM INT; while :; do sleep 3600; done")
    docker("create", *pull_options, "--name", name or default_name, "--runtime=runsc", "--init", "--read-only",
           "--user", "65534:65534", "--cap-drop=ALL", "--security-opt=no-new-privileges",
           "--pids-limit", "256", "--cpus", str(cpu), "--cpu-shares", str(cpu_shares_for(cpu)),
           "--memory", f"{memory}m", "--memory-swap", f"{memory}m", "--network", network,
           "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=128m",
           "--mount", workspace_mount,
           *resolver_mount,
           "--workdir", "/workspace", *label_args, *command)


def recover_update(request):
    """Settle an update that was interrupted between its two renames: keep a
    complete new container, or put the previous one back. Nothing else may
    run on a sandbox while a previous container is still set aside."""
    name, _, network = names(request)
    previous = inspect_container(previous_name(request), request, required=False)
    if previous is None:
        return
    if inspect_container(name, request, required=False) is not None:
        docker("rm", "-f", previous_name(request))
    else:
        if not inspect_resource("network", network, request):
            labels = expected_labels(request)
            label_args = [value for pair in labels.items() for value in ("--label", f"{pair[0]}={pair[1]}")]
            docker("network", "create", "--driver", "bridge",
                   "--opt", f"com.docker.network.bridge.name={bridge_name(request)}",
                   *label_args, network)
        attached_networks = (previous.get("NetworkSettings") or {}).get("Networks")
        if not isinstance(attached_networks, dict) or network not in attached_networks:
            docker("network", "connect", network, previous_name(request))
        docker("rename", previous_name(request), name)
    if inspect_container(previous_name(request), request, required=False) is not None:
        fail("An interrupted gVisor update could not be settled")


def network_has_guarded_bridge(network, request):
    result = docker("network", "inspect", network, check=False)
    if result.returncode != 0:
        return False
    try:
        item = json.loads(result.stdout)[0]
        options = item.get("Options") or {}
        return options.get("com.docker.network.bridge.name") == bridge_name(request)
    except (IndexError, TypeError, json.JSONDecodeError):
        return False


def update(request):
    """Recreate the sandbox container on this release's IMAGE, keeping its
    /workspace volume (or encrypted LUKS2 bind mount), network, limits and
    running state. Legacy networks without the `hgv-` bridge prefix are
    migrated in place during Update. The previous container is set aside, not
    removed, until the new one passes the same isolation checks; any failure
    puts it back as it was."""
    name, volume, network = names(request)
    require_helper_absent(request)
    item = inspect_container(name, request)
    enc = container_encryption_labels((item.get("Config") or {}).get("Labels") or {})
    encryption_meta = None
    if enc:
        encryption_meta = read_encrypted_meta(request["sandboxId"], required=True)
        if encryption_meta["luksUuid"] != enc["luksUuid"] or encryption_meta["mode"] != enc["mode"]:
            fail("Encrypted workspace identity did not match")
        if encryption_meta.get("shredded"):
            fail("Ephemeral encrypted sandboxes cannot be updated after stop")
    else:
        inspect_resource("volume", volume, request, required=True)
    inspect_resource("network", network, request, required=True)
    running = bool(item["State"].get("Running"))
    cpu = float(item["HostConfig"]["NanoCpus"]) / 1_000_000_000
    memory = int(item["HostConfig"]["Memory"]) // (1024 * 1024)
    ratio = resolve_cpu_overcommit_ratio(request)
    if running:
        admit(name, cpu, memory, int(request["hostMemoryReserveMb"]), ratio)
    pull_options = prepare_image()
    if running:
        docker("stop", "--time", "20", name)
    docker("rename", name, previous_name(request))
    try:
        if not network_has_guarded_bridge(network, request):
            labels = expected_labels(request)
            label_args = [value for pair in labels.items() for value in ("--label", f"{pair[0]}={pair[1]}")]
            docker("network", "disconnect", network, previous_name(request))
            docker("network", "rm", network)
            docker("network", "create", "--driver", "bridge",
                   "--opt", f"com.docker.network.bridge.name={bridge_name(request)}",
                   *label_args, network)
        create_container(request, cpu, memory, pull_options=pull_options, encryption_meta=encryption_meta)
        if running:
            docker("start", name)
        inspect_container(name, request)
    except BaseException:
        docker("rm", "-f", name, check=False)
        recover_update(request)
        if running:
            docker("start", name, check=False)
        raise
    docker("rm", "-f", previous_name(request))
    return status(request)


def create(request, *, pull_options=None, workspace_policy=None, prepare_workspace=None, before_start=None, emit=True):
    name, volume, network = names(request)
    if inspect_container(name, request, required=False):
        return status(request, emit=emit)
    stale_helper = inspect_helper(request, required=False)
    if stale_helper is not None:
        docker("rm", "-f", helper_name(request))
        require_helper_absent(request)
    cpu, memory = float(request["cpu"]), int(request["memoryMb"])
    admit(name, cpu, memory, int(request["hostMemoryReserveMb"]), resolve_cpu_overcommit_ratio(request))
    labels = expected_labels(request)
    label_args = [value for pair in labels.items() for value in ("--label", f"{pair[0]}={pair[1]}")]
    use_encryption = "encryption" in request
    created_volume = False
    created_network = False
    created_encrypted = False
    encryption_meta = None
    try:
        if pull_options is None:
            pull_options = prepare_image(local_only=True) if "workload" in request else prepare_image()
        if use_encryption:
            if inspect_resource("volume", volume, request):
                fail("Cannot create encrypted sandbox when an unencrypted workspace volume already exists")
            encryption_meta = encrypted_workspace_create(request)
            created_encrypted = True
        else:
            if has_orphaned_encrypted_resources(request["sandboxId"]):
                fail("Cannot create unencrypted sandbox when encrypted workspace resources exist")
            if not inspect_resource("volume", volume, request):
                docker("volume", "create", *label_args, volume)
                created_volume = True
            if workspace_policy is not None:
                quota, workspace = workspace_policy
                quota.acquire(workspace)
        if not inspect_resource("network", network, request):
            docker("network", "create", "--driver", "bridge",
                   "--opt", f"com.docker.network.bridge.name={bridge_name(request)}",
                   *label_args, network)
            created_network = True
        if not use_encryption:
            initialize_workspace(request, volume, pull_options)
        if prepare_workspace:
            prepare_workspace()
        create_container(request, cpu, memory, pull_options=pull_options, encryption_meta=encryption_meta)
        if "workload" in request:
            inspect_container(name, request)
        if before_start:
            before_start()
        docker("start", name)
        return status(request, emit=emit)
    except BaseException:
        if before_start and os.path.lexists(TIER_ROOT / ("ready-" + request["sandboxId"])):
            raise
        owned_helper = inspect_helper(request, required=False)
        if owned_helper is not None:
            docker("rm", "-f", helper_name(request), check=False)
        owned_container = inspect_container(name, request, required=False)
        if owned_container is not None:
            docker("rm", "-f", name, check=False)
        if created_network:
            docker("network", "rm", network, check=False)
        if created_volume:
            docker("volume", "rm", volume, check=False)
        if created_encrypted:
            try:
                encrypted_workspace_close(request, shred_image=True, remove_meta=True)
            except (OSError, subprocess.SubprocessError, SystemExit):
                pass
        raise


def status(request, *, emit=True):
    name, volume, network = names(request)
    require_helper_absent(request)
    item = inspect_container(name, request, required=False)
    if item is None:
        if (inspect_resource("volume", volume, request)
                or inspect_resource("network", network, request)
                or has_orphaned_encrypted_resources(request["sandboxId"])):
            fail("The gVisor computer has orphaned owned resources")
        result = {"version": 1, "computerId": request["computerId"],
                  "sandboxId": request["sandboxId"], "state": "absent"}
        if emit:
            print("HIVRA_GVISOR_V1 " + json.dumps(result, sort_keys=True, separators=(",", ":")), flush=True)
        return result
    enc = container_encryption_labels((item.get("Config") or {}).get("Labels") or {})
    encrypted_meta = None
    if enc:
        encrypted_meta = read_encrypted_meta(request["sandboxId"], required=True)
        if (encrypted_meta["ownerHash"] != request["ownerHash"]
                or encrypted_meta["computerId"] != request["computerId"]
                or encrypted_meta["luksUuid"] != enc["luksUuid"]
                or encrypted_meta["mode"] != enc["mode"]):
            fail("Encrypted workspace metadata did not match container labels")
    else:
        inspect_resource("volume", volume, request, required=True)
    inspect_resource("network", network, request, required=True)
    state = item["State"]
    config = item["HostConfig"]
    result = {
        "version": 1, "adapterVersion": VERSION, "computerId": request["computerId"],
        "sandboxId": request["sandboxId"], "state": "running" if state.get("Running") else "stopped",
        "isolationDriver": "gvisor-runsc", "isolationClass": "application-kernel",
        "outerHostBoundary": "operator-owned-host", "runtime": config.get("Runtime"),
        "cpu": float(config.get("NanoCpus", 0)) / 1_000_000_000,
        "memoryMb": int(config.get("Memory", 0)) // (1024 * 1024),
        "image": item["Config"]["Image"],
        "workspace": f"luks2:{encrypted_meta['luksUuid']}" if encrypted_meta else volume,
        "network": network,
        "publicPorts": [], "reservationEqualsMaximum": True,
    }
    if encrypted_meta is not None:
        result["encryption"] = {
            "mode": encrypted_meta["mode"],
            "luksUuid": encrypted_meta["luksUuid"],
            "encryptedAtRest": True,
            "directExecDisabled": not enc["allowDirectExec"],
            "shredded": bool(encrypted_meta.get("shredded", False)),
        }
    if (request.get("operation") in {"create", "start", "resize", "update", "tier-restore"}
            and "cpuOvercommitRatio" in request):
        result["cpuOvercommitRatio"] = resolve_cpu_overcommit_ratio(request)
    if workload := request.get("workload"):
        result["workload"] = workload
        result["workloadReady"] = (state.get("Running") is True
                                   and (state.get("Health") or {}).get("Status") == "healthy")
    if emit:
        print("HIVRA_GVISOR_V1 " + json.dumps(result, sort_keys=True, separators=(",", ":")), flush=True)
    return result


def execute(request):
    name, _, _ = names(request)
    require_helper_absent(request)
    item = inspect_container(name, request)
    enc = container_encryption_labels((item.get("Config") or {}).get("Labels") or {})
    if enc and not enc["allowDirectExec"]:
        fail("Direct host exec is disabled for encrypted sandboxes; use a scoped break-glass grant via hivra-accessd")
    if not item["State"].get("Running"):
        fail("Start this gVisor computer before opening its terminal")
    result = docker(
        "exec", "--user", "65534:65534", "--workdir", "/workspace", name,
        "/usr/local/bin/python3", "-I", "-B", "-c", GUEST_EXEC_WRAPPER,
        str(EXEC_OUTPUT_LIMIT), "60", *request["argv"],
        check=False, timeout=70, capture_limit=EXEC_ENVELOPE_LIMIT,
    )
    if result.returncode != 0:
        fail("The gVisor terminal command supervisor failed")
    try:
        envelope = json.loads(result.stdout)
        if set(envelope) != {"exitCode", "stdoutB64", "stderrB64"}:
            raise ValueError
        exit_code = envelope["exitCode"]
        if not isinstance(exit_code, int) or isinstance(exit_code, bool) or not 0 <= exit_code <= 255:
            raise ValueError
        stdout_bytes = base64.b64decode(envelope["stdoutB64"], validate=True)
        stderr_bytes = base64.b64decode(envelope["stderrB64"], validate=True)
        if len(stdout_bytes) > EXEC_OUTPUT_LIMIT or len(stderr_bytes) > EXEC_OUTPUT_LIMIT:
            raise ValueError
    except (TypeError, ValueError, KeyError, json.JSONDecodeError):
        fail("The gVisor terminal command evidence was invalid")
    receipt = {
        "exitCode": exit_code,
        "stdout": stdout_bytes.decode(errors="replace"),
        "stderr": stderr_bytes.decode(errors="replace"),
    }
    print("HIVRA_GVISOR_EXEC_V1 " + json.dumps(receipt, separators=(",", ":")), flush=True)
    return receipt


def delete(request, *, emit=True):
    name, volume, network = names(request)
    if inspect_container(previous_name(request), request, required=False) is not None:
        docker("rm", "-f", previous_name(request))
    item = inspect_container(name, request, required=False)
    helper = inspect_helper(request, required=False)
    volume_exists = inspect_resource("volume", volume, request)
    network_exists = inspect_resource("network", network, request)
    encrypted_exists = has_orphaned_encrypted_resources(request["sandboxId"])
    if helper:
        docker("rm", "-f", helper_name(request))
    if item:
        docker("rm", "-f", name)
    if network_exists:
        docker("network", "rm", network)
    if volume_exists:
        docker("volume", "rm", volume)
    if encrypted_exists:
        meta = read_encrypted_meta(request["sandboxId"], required=False)
        if meta is not None:
            if (meta.get("ownerHash") != request["ownerHash"]
                    or meta.get("computerId") != request["computerId"]):
                fail("Encrypted workspace ownership mismatch")
        elif item is None:
            fail("Refusing to shred orphaned encrypted workspace without verified ownership metadata")
        encrypted_workspace_close(request, shred_image=True, remove_meta=True)
    if (inspect_container(name, request, required=False)
            or inspect_helper(request, required=False)
            or inspect_resource("network", network, request)
            or inspect_resource("volume", volume, request)
            or has_orphaned_encrypted_resources(request["sandboxId"])):
        fail("gVisor computer deletion is unconfirmed")
    result = {"version": 1, "computerId": request["computerId"],
              "sandboxId": request["sandboxId"], "state": "absent"}
    if emit:
        print("HIVRA_GVISOR_V1 " + json.dumps(result, separators=(",", ":")), flush=True)
    return result


def main():
    if os.geteuid() != 0 or os.uname().sysname != "Linux" or os.uname().machine != "x86_64":
        fail("Unsupported gVisor host")
    try:
        request = valid_input(json.load(sys.stdin))
    except (json.JSONDecodeError, UnicodeDecodeError):
        fail("Invalid gVisor computer request")
    Path("/run/lock").mkdir(parents=True, exist_ok=True)
    operation = request.get("operation", "")
    read_only_op = operation in {"exec", "status"}
    with open("/run/lock/hivra-gvisor-adapter.lock", "a+", encoding="ascii") as lock:
        fcntl.flock(lock, fcntl.LOCK_SH if read_only_op else fcntl.LOCK_EX)
        if dispatch_tier_guard(request):
            return
        name, volume, network = names(request)
        pull_options = None
        workspace_policy = None
        if "workload" in request and operation in {"create", "start"}:
            verify_claude_terminal_image(request["workload"]["image"])
        if request.get("requireDiskAdmission"):
            current = inspect_container(name, request, required=operation == "start")
            if current is not None and (operation == "create" or current["State"].get("Running")):
                status(request)
                return
            if inspect_container(previous_name(request), request, required=False) is not None:
                fail("Finish the pending gVisor update before attempting managed storage admission")
            if operation == "create":
                if (inspect_helper(request, required=False) is not None
                        or inspect_resource("volume", volume, request) or inspect_resource("network", network, request)):
                    fail("Reconcile the existing gVisor resources before attempting managed storage admission")
                try:
                    pull_options = prepare_image(local_only=True)
                except (SystemExit, OSError, subprocess.SubprocessError):
                    disk_denial(request, "disk_unverified")
                    return
            else:
                inspect_resource("volume", volume, request, required=True)
                inspect_resource("network", network, request, required=True)
                require_helper_absent(request)
            workspace_policy = disk_admission(request)
            if not workspace_policy:
                return
        if operation != "delete":
            if read_only_op:
                if inspect_container(previous_name(request), request, required=False) is not None:
                    fcntl.flock(lock, fcntl.LOCK_EX)
                    recover_update(request)
            else:
                recover_update(request)
        if operation == "create":
            create(request, pull_options=pull_options, workspace_policy=workspace_policy)
        elif operation == "status":
            status(request)
        elif operation == "start":
            require_helper_absent(request)
            item = inspect_container(name, request)
            enc = container_encryption_labels((item.get("Config") or {}).get("Labels") or {})
            if not enc and "workload" in request and not request.get("requireDiskAdmission"):
                inspect_resource("volume", volume, request, required=True)
                inspect_resource("network", network, request, required=True)
            if enc:
                inspect_resource("network", network, request, required=True)
                if item["State"].get("Running"):
                    status(request)
                    return
            admit(name, float(item["HostConfig"]["NanoCpus"]) / 1_000_000_000,
                  int(item["HostConfig"]["Memory"]) // (1024 * 1024), int(request["hostMemoryReserveMb"]),
                  resolve_cpu_overcommit_ratio(request))
            opened_encrypted = False
            if enc:
                encrypted_workspace_open(request)
                opened_encrypted = True
            try:
                docker("start", name)
            except BaseException:
                if opened_encrypted:
                    try:
                        encrypted_workspace_close(request, shred_image=False, remove_meta=False)
                    except (OSError, subprocess.SubprocessError, SystemExit):
                        pass
                raise
            status(request)
        elif operation == "stop":
            require_helper_absent(request)
            item = inspect_container(name, request)
            enc = container_encryption_labels((item.get("Config") or {}).get("Labels") or {})
            if not enc and "workload" in request:
                inspect_resource("volume", volume, request, required=True)
                inspect_resource("network", network, request, required=True)
            docker("stop", "--time", "20", name)
            if enc:
                encrypted_workspace_close(
                    request,
                    shred_image=(enc["mode"] == "ephemeral-shred"),
                    remove_meta=False,
                )
            status(request)
        elif operation == "resize":
            require_helper_absent(request)
            inspect_container(name, request)
            cpu, memory = float(request["cpu"]), int(request["memoryMb"])
            admit(name, cpu, memory, int(request["hostMemoryReserveMb"]), resolve_cpu_overcommit_ratio(request))
            docker("update", "--cpus", str(cpu), "--cpu-shares", str(cpu_shares_for(cpu)),
                   "--memory", f"{memory}m", "--memory-swap", f"{memory}m", name)
            status(request)
        elif operation == "exec":
            execute(request)
        elif operation == "delete":
            delete(request)
        elif operation == "update":
            update(request)


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, RuntimeError):
        fail()
