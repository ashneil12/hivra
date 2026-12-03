// Single-pass fail-closed Python capacity admission for fast Canary wake restores.
//
// Pure (no server-only imports) so Jest executes this exact program against
// synthetic /etc/pve, /var/run/qemu-server, /proc, and pending-intent fixtures.
//
// Exit codes:
//   0  - Admitted (prints HIVRA_CAPACITY_ADMITTED ... on stdout)
//   1  - Confirmed denial (capacity wall, wake intent present, invalid/corrupt intent)
//        Caller MUST NOT fall back or retry.
//   75 - Host state outside fast-path assumptions ([PENDING] config, local LXC,
//        stale pid / dangling qmp, missing or mismatched .vmlist, allow_reduction=1,
//        or disk accounting args). Caller falls back immediately to the full
//        hivra-host-capacity-admission helper.

export const FAST_WAKE_ADMISSION_FALLBACK_EXIT = 75;

export const FAST_WAKE_ADMISSION_PROGRAM = String.raw`import json
import os
import re
import socket
import stat
import subprocess
import sys

FALLBACK = 75
INT_RE = re.compile(r"\A[0-9]+\Z")
POS_DEC_RE = re.compile(r"\A[0-9]+(?:\.[0-9]+)?\Z")
VMID_RE = re.compile(r"\A[1-9][0-9]*\Z")
UUID_RE = re.compile(r"\A[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\Z")
BIND_RE = re.compile(r"\Ahivra-bind-[0-9a-f]{32}\Z")
OP_TAG_RE = re.compile(r"\Ahivra-op-[0-9a-f]{32}\Z")
STORAGE_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._-]{0,63}\Z")
CTRL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
SECTION_RE = re.compile(r"\A\[[A-Za-z0-9:._-]+\]\Z")
LXC_STATE_RE = re.compile(r"\AState:\s+(RUNNING|STOPPED)\Z")
QEMU_RELEVANT_KEYS = frozenset((
    "template", "memory", "balloon", "cpulimit", "cores", "sockets",
    "tags", "ipconfig0", "scsi0", "delete",
))
LXC_CAPACITY_KEYS = frozenset(("memory", "cores", "cpulimit", "delete"))
VALID_INTENT_KEYS = frozenset((
    "schema_version", "operation_id", "vmid", "ip", "binding_tag",
    "binding_enforced", "floor_memory_mb", "maximum_memory_mb",
    "maximum_cpu_milli", "disk_gb", "storage",
))


def deny(message):
    sys.stderr.write(message + "\n")
    sys.exit(1)


def fallback():
    sys.exit(FALLBACK)


def parse_pos_int(text, message):
    if not INT_RE.match(text):
        deny(message)
    value = int(text)
    if value <= 0:
        deny(message)
    return value


def parse_cpu_milli(text, message):
    if not POS_DEC_RE.match(text):
        deny(message)
    value = float(text)
    if value <= 0:
        deny(message)
    return int((value * 1000.0) + 0.5)


def valid_ipv4(text):
    parts = text.split(".")
    if len(parts) != 4:
        return False
    for part in parts:
        if not INT_RE.match(part) or int(part) >= 256:
            return False
    return True


def _parse_pve_conf(raw, pending_block_keys):
    if "\r" in raw or CTRL_RE.search(raw):
        fallback()
    fields = {}
    section = None
    for line in raw.split("\n"):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("["):
            if not SECTION_RE.match(stripped):
                fallback()
            section = stripped.lower()
            continue
        in_pending = section in ("[pending]", "[pve:pending]")
        parts = stripped.split(None, 1)
        if not parts or not parts[0].endswith(":"):
            if section is None or in_pending:
                fallback()
            continue
        key = parts[0][:-1]
        if section is None:
            if key in fields:
                fallback()
            fields[key] = parts[1].strip() if len(parts) > 1 else ""
        elif in_pending and key in pending_block_keys:
            fallback()
    return fields


def parse_conf(raw):
    return _parse_pve_conf(raw, QEMU_RELEVANT_KEYS)


def parse_lxc_conf(raw):
    return _parse_pve_conf(raw, LXC_CAPACITY_KEYS)


def check_lxc_status(ctid, lxc_info_bin):
    try:
        proc = subprocess.run(
            [lxc_info_bin, "-n", ctid, "-s"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        fallback()
    if proc.returncode != 0:
        fallback()
    try:
        out = proc.stdout.decode("utf-8", "strict").strip()
    except UnicodeDecodeError:
        fallback()
    match = LXC_STATE_RE.match(out)
    if not match:
        fallback()
    return "running" if match.group(1) == "RUNNING" else "stopped"


def qemu_floor_mb(fields):
    balloon = fields.get("balloon", "")
    if INT_RE.match(balloon) and int(balloon) > 0:
        return int(balloon)
    return parse_pos_int(fields.get("memory", ""), "invalid QEMU memory floor")


def qemu_max_mb(fields):
    return parse_pos_int(fields.get("memory", ""), "invalid QEMU memory maximum")


def qemu_max_cpu_milli(fields):
    cpulimit = fields.get("cpulimit", "")
    if POS_DEC_RE.match(cpulimit) and float(cpulimit) > 0:
        return int((float(cpulimit) * 1000.0) + 0.5)
    cores_raw = fields.get("cores", "")
    sockets_raw = fields.get("sockets", "") or "1"
    if not (INT_RE.match(cores_raw) and int(cores_raw) > 0 and INT_RE.match(sockets_raw) and int(sockets_raw) > 0):
        deny("invalid QEMU CPU maximum")
    return int(cores_raw) * int(sockets_raw) * 1000


def parse_scsi_disk(scsi0):
    volume = scsi0.split(",", 1)[0]
    storage = volume.split(":", 1)[0] if ":" in volume else ""
    size_gb = 0
    for token in scsi0.split(","):
        if token.startswith("size="):
            spec = token[5:]
            if spec.endswith("G") and INT_RE.match(spec[:-1]) and int(spec[:-1]) > 0:
                size_gb = int(spec[:-1])
            elif spec.endswith("T") and INT_RE.match(spec[:-1]) and int(spec[:-1]) > 0:
                size_gb = int(spec[:-1]) * 1024
            elif spec.endswith("M") and INT_RE.match(spec[:-1]) and int(spec[:-1]) > 0:
                size_gb = int(spec[:-1]) // 1024
            break
    return storage, size_gb


def parse_ipconfig_ips(ipconfig):
    ips = []
    for token in ipconfig.split(","):
        if token.startswith("ip="):
            addr = token[3:].split("/", 1)[0]
            if addr:
                ips.append(addr)
    return ips


def check_vm_status(vmid, run_dir, proc_dir):
    pid_path = os.path.join(run_dir, f"{vmid}.pid")
    qmp_path = os.path.join(run_dir, f"{vmid}.qmp")
    try:
        pid_stat = os.lstat(pid_path)
    except FileNotFoundError:
        if os.path.lexists(qmp_path):
            fallback()
        return "stopped"
    except OSError:
        fallback()
    if not stat.S_ISREG(pid_stat.st_mode):
        fallback()
    try:
        with open(pid_path, "rb") as handle:
            pid_text = handle.read(64).decode("ascii", "strict").strip()
    except (OSError, UnicodeDecodeError):
        fallback()
    if not VMID_RE.match(pid_text):
        fallback()
    try:
        with open(os.path.join(proc_dir, pid_text, "cmdline"), "rb") as handle:
            raw = handle.read(262144)
    except OSError:
        fallback()
    if not raw or not raw.endswith(bytes([0])):
        fallback()
    argv = raw[:-1].split(bytes([0]))
    vmid_bytes = vmid.encode("ascii")
    matches = 0
    for idx in range(len(argv) - 1):
        if argv[idx] == b"-id" and argv[idx + 1] == vmid_bytes:
            matches += 1
    if matches != 1:
        fallback()
    return "active"


def parse_intent_file(path):
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
        try:
            with os.fdopen(fd, "rb") as handle:
                raw_bytes = handle.read(65537)
        except Exception:
            try:
                os.close(fd)
            except OSError:
                pass
            raise
    except OSError:
        deny("invalid pending allocation intent schema")
    if len(raw_bytes) > 65536:
        deny("invalid pending allocation intent schema")
    try:
        raw_text = raw_bytes.decode("utf-8", "strict")
    except UnicodeDecodeError:
        deny("invalid pending allocation intent schema")
    if "\r" in raw_text or CTRL_RE.search(raw_text):
        deny("invalid pending allocation intent schema")
    lines = raw_text.split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    data = {}
    for line in lines:
        if "=" not in line:
            deny("invalid pending allocation intent schema")
        parts = line.split("=")
        if len(parts) != 2 or not parts[0] or not parts[1]:
            deny("invalid pending allocation intent schema")
        key, value = parts
        if key not in VALID_INTENT_KEYS or key in data:
            deny("invalid pending allocation intent schema")
        data[key] = value
    base = ("operation_id", "vmid", "ip", "binding_tag", "binding_enforced")
    v1_extra = ("schema_version", "floor_memory_mb", "maximum_memory_mb", "maximum_cpu_milli", "disk_gb")
    has_base = all(k in data for k in base)
    is_legacy = has_base and all(k not in data for k in v1_extra)
    is_v1 = has_base and all(k in data for k in v1_extra)
    if not (is_legacy or is_v1):
        deny("invalid pending allocation intent schema")
    return data, is_v1


def main(argv):
    pve_dir = "/etc/pve"
    run_dir = "/var/run/qemu-server"
    proc_dir = "/proc"
    meminfo_path = "/proc/meminfo"
    intent_dir = "/var/lib/hivra/provision-operations"
    node_override = None
    nproc_override = None
    lxc_info_bin = "lxc-info"

    pos = []
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg in ("--pve-dir", "--run-dir", "--proc-dir", "--meminfo", "--intent-dir", "--node", "--nproc", "--lxc-info") and i + 1 < len(argv):
            val = argv[i + 1]
            if arg == "--pve-dir":
                pve_dir = val
            elif arg == "--run-dir":
                run_dir = val
            elif arg == "--proc-dir":
                proc_dir = val
            elif arg == "--meminfo":
                meminfo_path = val
            elif arg == "--intent-dir":
                intent_dir = val
            elif arg == "--node":
                node_override = val
            elif arg == "--nproc":
                nproc_override = val
            elif arg == "--lxc-info":
                lxc_info_bin = val
            i += 2
            continue
        pos.append(arg)
        i += 1

    if len(pos) == 8:
        pos.append("0")
    if len(pos) != 9:
        fallback()

    (
        target_vmid,
        req_floor_raw,
        req_max_raw,
        req_cpu_raw,
        reserve_raw,
        enforce_raw,
        cpu_density_raw,
        mem_density_raw,
        allow_reduction_raw,
    ) = pos

    if target_vmid != "-" and not INT_RE.match(target_vmid):
        deny("invalid target VMID")
    request_floor_mb = parse_pos_int(req_floor_raw, "invalid requested memory floor")
    request_max_mb = parse_pos_int(req_max_raw, "invalid requested memory maximum")
    if request_max_mb < request_floor_mb:
        deny("invalid requested memory maximum")
    request_cpu_milli = parse_cpu_milli(req_cpu_raw, "invalid requested CPU maximum")
    if not INT_RE.match(reserve_raw) or int(reserve_raw) < 512:
        deny("invalid host memory reserve")
    host_reserve_mb = int(reserve_raw)
    if enforce_raw not in ("0", "1") or allow_reduction_raw not in ("0", "1"):
        deny("invalid capacity policy")
    if allow_reduction_raw != "0":
        fallback()
    enforce_ceilings = int(enforce_raw)
    if not INT_RE.match(cpu_density_raw) or not 1000 <= int(cpu_density_raw) <= 4000:
        deny("invalid CPU density")
    cpu_density_milli = int(cpu_density_raw)
    if not INT_RE.match(mem_density_raw) or not 1000 <= int(mem_density_raw) <= 4000:
        deny("invalid memory density")
    memory_density_milli = int(mem_density_raw)

    if os.path.isdir(intent_dir):
        try:
            with os.scandir(intent_dir) as entries:
                for entry in entries:
                    if entry.name.startswith("wake-") and entry.name.endswith(".selected"):
                        deny("cannot admit capacity while a VM wake is unconfirmed")
        except OSError:
            fallback()

    try:
        host_total_mb = None
        with open(meminfo_path, "r", encoding="utf-8") as handle:
            for line in handle:
                if line.startswith("MemTotal:"):
                    parts = line.split()
                    if len(parts) >= 2 and INT_RE.match(parts[1]):
                        host_total_mb = int(parts[1]) // 1024
                    break
    except OSError:
        deny("could not measure host memory capacity")
    if host_total_mb is None or host_total_mb <= host_reserve_mb:
        deny("could not measure host memory capacity")

    if nproc_override is not None:
        if not INT_RE.match(nproc_override) or int(nproc_override) <= 0:
            deny("could not measure host CPU capacity")
        host_cpu = int(nproc_override)
    else:
        if hasattr(os, "sched_getaffinity"):
            try:
                host_cpu = len(os.sched_getaffinity(0))
            except OSError:
                host_cpu = os.cpu_count() or 0
        else:
            host_cpu = os.cpu_count() or 0
        if host_cpu <= 0:
            deny("could not measure host CPU capacity")

    if request_max_mb > host_total_mb:
        deny("requested memory maximum exceeds physical host memory")
    if request_cpu_milli > host_cpu * 1000:
        deny("requested CPU maximum exceeds physical host CPU")

    node = node_override if node_override is not None else socket.gethostname().split(".")[0]
    lxc_link = os.path.join(pve_dir, "lxc")
    try:
        expected_lxc = os.path.realpath(os.path.join(pve_dir, "nodes", node, "lxc"))
        actual_lxc = os.path.realpath(lxc_link)
    except OSError:
        fallback()
    if actual_lxc != expected_lxc:
        fallback()
    found_lxcs = set()
    try:
        with os.scandir(lxc_link) as entries:
            for entry in entries:
                if entry.name.endswith(".conf"):
                    stem = entry.name[:-5]
                    if not VMID_RE.match(stem):
                        fallback()
                    found_lxcs.add(stem)
                else:
                    fallback()
    except OSError:
        fallback()

    try:
        with open(os.path.join(pve_dir, ".vmlist"), "rb") as handle:
            vmlist_raw = handle.read(1048577)
    except OSError:
        fallback()
    if len(vmlist_raw) > 1048576:
        fallback()
    try:
        vmlist = json.loads(vmlist_raw)
    except ValueError:
        fallback()
    if not isinstance(vmlist, dict):
        fallback()
    ids = vmlist.get("ids")
    if type(vmlist.get("version")) is not int or vmlist["version"] < 0 or not isinstance(ids, dict):
        fallback()

    expected_qemus = set()
    expected_lxcs = set()
    for vmid, entry in ids.items():
        if not isinstance(entry, dict) or not isinstance(entry.get("node"), str) or entry.get("type") not in ("lxc", "qemu"):
            fallback()
        if entry["node"] == node:
            if not isinstance(vmid, str) or not VMID_RE.match(vmid):
                fallback()
            if entry["type"] == "lxc":
                expected_lxcs.add(vmid)
            else:
                expected_qemus.add(vmid)
    if found_lxcs != expected_lxcs:
        fallback()

    if target_vmid != "-" and target_vmid not in expected_qemus:
        fallback()

    conf_dir = os.path.join(pve_dir, "qemu-server")
    if not (os.path.isdir(run_dir) and os.access(run_dir, os.R_OK | os.X_OK)):
        fallback()
    found_qemus = set()
    try:
        with os.scandir(conf_dir) as entries:
            for entry in entries:
                if entry.name.endswith(".conf"):
                    stem = entry.name[:-5]
                    if not VMID_RE.match(stem):
                        fallback()
                    found_qemus.add(stem)
    except OSError:
        fallback()
    if found_qemus != expected_qemus:
        fallback()

    active_floor_mb = 0
    active_max_mb = 0
    active_max_cpu_milli = 0
    exact_intent_keys = set()
    exact_stopped_intent_keys = set()
    active_counted_intent_keys = set()
    vm_disk_storage = {}

    for vmid in sorted(expected_qemus, key=int):
        try:
            with open(os.path.join(conf_dir, f"{vmid}.conf"), "rb") as handle:
                raw_conf_bytes = handle.read(262145)
        except OSError:
            fallback()
        if len(raw_conf_bytes) > 262144:
            fallback()
        try:
            raw_conf = raw_conf_bytes.decode("utf-8", "strict")
        except UnicodeDecodeError:
            fallback()
        fields = parse_conf(raw_conf)
        if fields.get("template", "0") == "1":
            continue
        status = check_vm_status(vmid, run_dir, proc_dir)
        tags = [t for t in fields.get("tags", "").split(";") if t]
        op_tags = [t[9:] for t in tags if OP_TAG_RE.match(t)]
        bind_tags = [t for t in tags if BIND_RE.match(t)]
        ips = parse_ipconfig_ips(fields.get("ipconfig0", ""))
        scsi_storage, scsi_size_gb = parse_scsi_disk(fields.get("scsi0", ""))
        for op_hex in op_tags:
            for bind_tag in bind_tags:
                for exact_ip in ips:
                    exact_key = f"{vmid}|{op_hex}|{bind_tag}|{exact_ip}"
                    exact_intent_keys.add(exact_key)
                    if scsi_storage and STORAGE_RE.match(scsi_storage):
                        vm_disk_storage.setdefault((exact_key, scsi_storage), scsi_size_gb)
                    if status == "stopped":
                        exact_stopped_intent_keys.add(exact_key)
                    elif vmid != target_vmid:
                        active_counted_intent_keys.add(exact_key)
        if status == "stopped":
            continue
        floor = qemu_floor_mb(fields)
        maximum = qemu_max_mb(fields)
        cpu = qemu_max_cpu_milli(fields)
        if target_vmid != "-" and vmid == target_vmid:
            continue
        active_floor_mb += floor
        active_max_mb += maximum
        active_max_cpu_milli += cpu

    for ctid in sorted(expected_lxcs, key=int):
        if check_lxc_status(ctid, lxc_info_bin) != "running":
            continue
        try:
            with open(os.path.join(lxc_link, f"{ctid}.conf"), "rb") as handle:
                raw_lxc_bytes = handle.read(262145)
        except OSError:
            fallback()
        if len(raw_lxc_bytes) > 262144:
            fallback()
        try:
            raw_lxc_conf = raw_lxc_bytes.decode("utf-8", "strict")
        except UnicodeDecodeError:
            fallback()
        lxc_fields = parse_lxc_conf(raw_lxc_conf)
        lxc_mem = parse_pos_int(lxc_fields.get("memory", ""), "invalid container memory")
        lxc_cpulimit = lxc_fields.get("cpulimit", "")
        if POS_DEC_RE.match(lxc_cpulimit) and float(lxc_cpulimit) > 0:
            lxc_cpu = parse_cpu_milli(lxc_cpulimit, "invalid container CPU maximum")
        else:
            lxc_cpu = parse_cpu_milli(lxc_fields.get("cores", ""), "invalid container CPU maximum")
        active_floor_mb += lxc_mem
        active_max_mb += lxc_mem
        active_max_cpu_milli += lxc_cpu

    request_physical_mb = request_floor_mb
    pending_floor_mb = 0
    pending_max_mb = 0
    pending_cpu_milli = 0
    pending_disk_gb = 0
    intent_vmids_seen = set()
    intent_ips_seen = set()

    if os.path.isdir(intent_dir):
        try:
            intent_names = sorted(
                entry.name for entry in os.scandir(intent_dir)
                if entry.name.startswith("operation-") and entry.name.endswith(".selected")
            )
        except OSError:
            fallback()
        for name in intent_names:
            path = os.path.join(intent_dir, name)
            try:
                st = os.lstat(path)
            except OSError:
                deny("invalid pending allocation intent file type")
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                deny("invalid pending allocation intent file type")
            data, is_v1 = parse_intent_file(path)
            operation_id = data["operation_id"]
            if not UUID_RE.match(operation_id):
                deny("invalid pending allocation intent operation identity")
            intent_vmid = data["vmid"]
            if not INT_RE.match(intent_vmid) or int(intent_vmid) <= 0:
                deny("invalid pending allocation intent VMID")
            intent_ip = data["ip"]
            if not valid_ipv4(intent_ip):
                deny("invalid pending allocation intent IP")
            binding_tag = data["binding_tag"]
            if not BIND_RE.match(binding_tag):
                deny("invalid pending allocation intent binding tag")
            if data["binding_enforced"] != "1":
                deny("invalid pending allocation intent binding policy")
            if intent_vmid in intent_vmids_seen or intent_ip in intent_ips_seen:
                deny("duplicate pending allocation intent VMID or IP")
            intent_vmids_seen.add(intent_vmid)
            intent_ips_seen.add(intent_ip)

            exact_key = f"{intent_vmid}|{operation_id.replace('-', '')}|{binding_tag}|{intent_ip}"
            if exact_key in active_counted_intent_keys:
                continue
            if not is_v1 or data.get("schema_version") != "1":
                deny("legacy pending allocation intent has no safe resource envelope")
            floor = parse_pos_int(data["floor_memory_mb"], "invalid pending allocation memory floor")
            maximum = parse_pos_int(data["maximum_memory_mb"], "invalid pending allocation memory maximum")
            if maximum < floor:
                deny("invalid pending allocation memory maximum")
            cpu = parse_pos_int(data["maximum_cpu_milli"], "invalid pending allocation CPU maximum")
            disk_gb = parse_pos_int(data["disk_gb"], "invalid pending allocation disk reservation")
            intent_storage = data.get("storage", "")
            if intent_storage and not STORAGE_RE.match(intent_storage):
                deny("invalid pending allocation storage identity")

            if (
                target_vmid != "-"
                and intent_vmid == target_vmid
                and exact_key in exact_intent_keys
                and request_floor_mb >= floor
                and request_max_mb >= maximum
                and request_cpu_milli >= cpu
            ):
                if exact_key in exact_stopped_intent_keys and maximum > request_physical_mb:
                    request_physical_mb = maximum
                continue

            pending_floor_mb += floor
            pending_max_mb += maximum
            pending_cpu_milli += cpu
            committed_disk_gb = vm_disk_storage.get((exact_key, intent_storage), 0) if intent_storage else 0
            disk_remaining_gb = max(0, disk_gb - committed_disk_gb)
            pending_disk_gb += disk_remaining_gb
            active_floor_mb += maximum
            active_max_mb += maximum
            active_max_cpu_milli += cpu

    next_floor_mb = active_floor_mb + request_physical_mb + host_reserve_mb
    if next_floor_mb > host_total_mb:
        deny("active memory floors plus host reserve exceed physical memory")
    floor_headroom_mb = host_total_mb - next_floor_mb

    if enforce_ceilings == 1:
        memory_limit_mb = (host_total_mb * memory_density_milli) // 1000
        cpu_limit_milli = host_cpu * cpu_density_milli
        if active_max_mb + request_max_mb > memory_limit_mb:
            deny("active memory ceilings exceed the configured density")
        if active_max_cpu_milli + request_cpu_milli > cpu_limit_milli:
            deny("active CPU ceilings exceed the configured density")

    sys.stdout.write(
        f"HIVRA_CAPACITY_ADMITTED floor_headroom_mb={floor_headroom_mb} "
        f"active_floor_mb={active_floor_mb} active_max_mb={active_max_mb} "
        f"active_max_cpu_milli={active_max_cpu_milli} pending_floor_mb={pending_floor_mb} "
        f"pending_max_mb={pending_max_mb} pending_cpu_milli={pending_cpu_milli} "
        f"pending_disk_gb={pending_disk_gb}\n"
    )


if __name__ == "__main__":
    main(sys.argv[1:])
`;
