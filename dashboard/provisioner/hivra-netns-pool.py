#!/usr/bin/env python3
"""Pre-built recycled network namespace slot pool for Hivra sandboxes.

Inspired by jasmine-sandbox's recycled netns pool: pre-builds isolated Linux
network namespaces with deterministic /30 subnets in 10.251.0.0/16 and per-slot
nftables egress/ingress/NAT isolation so acquire() is an O(1) pool pop with zero
ip/nft subprocess calls on the hot path.
"""

from __future__ import annotations

import argparse
import dataclasses
import fcntl
import json
import os
import re
import signal
import subprocess
import sys
import time
from typing import Callable, Optional, Sequence

POOL_MAX_SLOTS = 16000
DEFAULT_STATE_DIR = "/run/hivra-netns-pool"
OWNER_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\Z")
STATE_VERSION = 1
DEFAULT_CMD_TIMEOUT_SECONDS = 30

CommandRunner = Callable[[Sequence[str], Optional[str], bool], subprocess.CompletedProcess]


def default_runner(
    argv: Sequence[str],
    stdin_text: Optional[str] = None,
    check: bool = True,
) -> subprocess.CompletedProcess:
    return subprocess.run(
        list(argv),
        input=stdin_text,
        text=True,
        capture_output=True,
        check=check,
        timeout=DEFAULT_CMD_TIMEOUT_SECONDS,
    )


@dataclasses.dataclass(frozen=True)
class SlotNetwork:
    slot_id: int
    cidr: str
    host_ip: str
    guest_ip: str
    netns: str
    veth_host: str
    veth_guest: str
    nft_table: str

    def to_dict(self) -> dict:
        return dataclasses.asdict(self)


def validate_slot_id(slot_id: int) -> int:
    if not isinstance(slot_id, int) or isinstance(slot_id, bool):
        raise ValueError("slot_id must be an integer")
    if slot_id < 0 or slot_id >= POOL_MAX_SLOTS:
        raise ValueError(f"slot_id must be in range 0..{POOL_MAX_SLOTS - 1}")
    return slot_id


def validate_non_negative_count(value: int, label: str) -> int:
    if not isinstance(value, int) or isinstance(value, bool):
        raise ValueError(f"{label} must be an integer")
    if value < 0 or value > POOL_MAX_SLOTS:
        raise ValueError(f"{label} must be in range 0..{POOL_MAX_SLOTS}")
    return value


def validate_owner_id(owner_id: str) -> str:
    if not isinstance(owner_id, str) or not OWNER_ID_RE.match(owner_id):
        raise ValueError("owner_id must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$")
    return owner_id


def compute_slot_network(slot_id: int) -> SlotNetwork:
    sid = validate_slot_id(slot_id)
    offset = sid * 4
    octet3 = offset // 256
    octet4 = offset % 256
    return SlotNetwork(
        slot_id=sid,
        cidr=f"10.251.{octet3}.{octet4}/30",
        host_ip=f"10.251.{octet3}.{octet4 + 1}",
        guest_ip=f"10.251.{octet3}.{octet4 + 2}",
        netns=f"hivra-slot-{sid}",
        veth_host=f"hvsh{sid}",
        veth_guest=f"hvsg{sid}",
        nft_table=f"hivra_slot_{sid}",
    )


def render_slot_nft_ruleset(slot: SlotNetwork) -> str:
    """Build per-slot inet nftables ruleset with anti-spoofing, IPv6 drop, SSRF/lateral isolation, and NAT."""
    return f"""table inet {slot.nft_table} {{
    chain forward_egress {{
        type filter hook forward priority -10; policy accept;
        iifname "{slot.veth_host}" meta nfproto ipv6 drop
        iifname "{slot.veth_host}" ip saddr != {slot.guest_ip} drop
        iifname "{slot.veth_host}" ip daddr {{ 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/4, 240.0.0.0/4 }} drop
        oifname "{slot.veth_host}" ip saddr 10.251.0.0/16 drop
        iifname "{slot.veth_host}" ct state established,related accept
    }}
    chain host_input {{
        type filter hook input priority -10; policy accept;
        iifname "{slot.veth_host}" meta nfproto ipv6 drop
        iifname "{slot.veth_host}" ct state established,related accept
        iifname "{slot.veth_host}" drop
    }}
    chain postrouting {{
        type nat hook postrouting priority srcnat; policy accept;
        ip saddr {slot.guest_ip} oifname != "{slot.veth_host}" masquerade
    }}
}}
"""


class NetnsSlotPool:
    def __init__(
        self,
        state_dir: str = DEFAULT_STATE_DIR,
        runner: CommandRunner = default_runner,
        now_fn: Callable[[], float] = time.time,
        kill_fn: Callable[[int, int], None] = os.kill,
    ) -> None:
        self.state_dir = state_dir
        self.runner = runner
        self.now_fn = now_fn
        self.kill_fn = kill_fn
        self.state_path = os.path.join(state_dir, "state.json")
        self.lock_path = os.path.join(state_dir, "pool.lock")

    def _ensure_state_dir(self) -> None:
        os.makedirs(self.state_dir, mode=0o700, exist_ok=True)
        try:
            os.chmod(self.state_dir, 0o700)
        except OSError:
            pass

    def _with_lock(self, fn: Callable[[dict], dict], save: bool = True) -> dict:
        self._ensure_state_dir()
        fd = os.open(self.lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            state = self._load_state()
            result = fn(state)
            if save:
                self._save_state(state)
            return result
        finally:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            finally:
                os.close(fd)

    def _load_state(self) -> dict:
        if not os.path.exists(self.state_path):
            return {"version": STATE_VERSION, "free": [], "active": {}}
        try:
            with open(self.state_path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
        except (OSError, json.JSONDecodeError) as exc:
            raise RuntimeError(f"corrupt netns pool state file: {exc}") from exc
        if not isinstance(data, dict):
            raise RuntimeError("corrupt netns pool state: root must be a JSON object")
        raw_free = data.get("free", [])
        raw_active = data.get("active", {})
        if not isinstance(raw_free, list) or not isinstance(raw_active, dict):
            raise RuntimeError("corrupt netns pool state: free must be list and active must be object")
        free_list = [validate_slot_id(x) for x in raw_free]
        active_map: dict[str, dict] = {}
        for k, v in raw_active.items():
            sid = validate_slot_id(int(k))
            if not isinstance(v, dict):
                raise RuntimeError(f"corrupt netns pool state: active entry {k} must be object")
            active_map[str(sid)] = v
        return {"version": STATE_VERSION, "free": free_list, "active": active_map}

    def _save_state(self, state: dict) -> None:
        tmp_path = f"{self.state_path}.tmp.{os.getpid()}"
        fd = os.open(tmp_path, os.O_CREAT | os.O_WRONLY | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(state, fh, sort_keys=True)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_path, self.state_path)
        except Exception:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise

    def _allocate_next_slot_id(self, state: dict) -> int:
        used = set(state["free"]) | {int(k) for k in state["active"].keys()}
        for candidate in range(POOL_MAX_SLOTS):
            if candidate not in used:
                return candidate
        raise RuntimeError("netns slot pool exhausted")

    def _run_best_effort(self, argv: Sequence[str], stdin_text: Optional[str] = None) -> bool:
        try:
            proc = self.runner(argv, stdin_text, False)
            rc = getattr(proc, "returncode", 0)
            if rc == 0:
                return True
            if argv and argv[0] == "conntrack" and rc == 1:
                stderr = (getattr(proc, "stderr", "") or "").lower()
                if "0 flow entries" in stderr:
                    return True
            return False
        except (FileNotFoundError, OSError, subprocess.SubprocessError):
            return False

    def _provision_slot(self, slot: SlotNetwork) -> None:
        try:
            self._run_best_effort(["nft", "delete", "table", "inet", slot.nft_table])
            self.runner(["ip", "netns", "add", slot.netns], None, True)
            self.runner(
                ["ip", "link", "add", slot.veth_host, "type", "veth", "peer", "name", slot.veth_guest],
                None,
                True,
            )
            self.runner(["ip", "link", "set", slot.veth_guest, "netns", slot.netns], None, True)
            self.runner(["ip", "addr", "add", f"{slot.host_ip}/30", "dev", slot.veth_host], None, True)
            self.runner(["ip", "link", "set", slot.veth_host, "up"], None, True)
            self._run_best_effort(
                ["ip", "netns", "exec", slot.netns, "sysctl", "-qw", "net.ipv6.conf.all.disable_ipv6=1"]
            )
            self.runner(["ip", "netns", "exec", slot.netns, "ip", "link", "set", "lo", "up"], None, True)
            self.runner(
                ["ip", "netns", "exec", slot.netns, "ip", "addr", "add", f"{slot.guest_ip}/30", "dev", slot.veth_guest],
                None,
                True,
            )
            self.runner(
                ["ip", "netns", "exec", slot.netns, "ip", "link", "set", slot.veth_guest, "up"],
                None,
                True,
            )
            self.runner(
                ["ip", "netns", "exec", slot.netns, "ip", "route", "add", "default", "via", slot.host_ip],
                None,
                True,
            )
            self.runner(["nft", "-f", "-"], render_slot_nft_ruleset(slot), True)
        except Exception:
            self._destroy_slot(slot)
            raise

    def _flush_conntrack(self, slot: SlotNetwork) -> bool:
        ok_src = self._run_best_effort(["conntrack", "-D", "-s", slot.guest_ip])
        ok_dst = self._run_best_effort(["conntrack", "-D", "-d", slot.guest_ip])
        return ok_src and ok_dst

    def _sanitize_recycled_slot(self, slot: SlotNetwork) -> tuple[bool, bool]:
        pids_cleared = True
        try:
            for attempt in range(5):
                proc = self.runner(["ip", "netns", "pids", slot.netns], None, False)
                stdout = getattr(proc, "stdout", "") or ""
                pids = [int(tok) for tok in stdout.split() if tok.isdigit()]
                if not pids:
                    pids_cleared = True
                    break
                pids_cleared = False
                for pid in pids:
                    try:
                        self.kill_fn(pid, signal.SIGKILL)
                    except OSError:
                        pass
                if attempt < 4:
                    time.sleep(0.02)
        except (FileNotFoundError, OSError, subprocess.SubprocessError):
            pids_cleared = False
        self._run_best_effort(["ip", "netns", "exec", slot.netns, "ip", "neigh", "flush", "all"])
        return self._flush_conntrack(slot), pids_cleared

    def _destroy_slot(self, slot: SlotNetwork) -> None:
        self._flush_conntrack(slot)
        self._run_best_effort(["nft", "delete", "table", "inet", slot.nft_table])
        self._run_best_effort(["ip", "link", "del", slot.veth_host])
        self._run_best_effort(["ip", "netns", "del", slot.netns])

    def warm(self, min_free: int) -> dict:
        target = validate_non_negative_count(min_free, "min_free")

        def _op(state: dict) -> dict:
            created: list[int] = []
            try:
                while len(state["free"]) < target:
                    sid = self._allocate_next_slot_id(state)
                    slot = compute_slot_network(sid)
                    self._provision_slot(slot)
                    state["free"].append(sid)
                    created.append(sid)
            except Exception:
                for sid in reversed(created):
                    if sid in state["free"]:
                        state["free"].remove(sid)
                    self._destroy_slot(compute_slot_network(sid))
                raise
            return {
                "ok": True,
                "action": "warm",
                "created": created,
                "freeCount": len(state["free"]),
                "activeCount": len(state["active"]),
            }

        return self._with_lock(_op)

    def acquire(self, owner_id: str) -> dict:
        clean_owner = validate_owner_id(owner_id)

        def _op(state: dict) -> dict:
            for sid_str, meta in state["active"].items():
                if meta.get("ownerId") == clean_owner:
                    slot = compute_slot_network(int(sid_str))
                    return {
                        "ok": True,
                        "action": "acquire",
                        "ownerId": clean_owner,
                        "recycled": True,
                        "alreadyAssigned": True,
                        "slot": slot.to_dict(),
                        "freeCount": len(state["free"]),
                        "activeCount": len(state["active"]),
                    }
            if state["free"]:
                sid = state["free"].pop(0)
                recycled = True
                slot = compute_slot_network(sid)
            else:
                sid = self._allocate_next_slot_id(state)
                recycled = False
                slot = compute_slot_network(sid)
                self._provision_slot(slot)
            state["active"][str(sid)] = {
                "ownerId": clean_owner,
                "acquiredAt": int(self.now_fn()),
            }
            return {
                "ok": True,
                "action": "acquire",
                "ownerId": clean_owner,
                "recycled": recycled,
                "alreadyAssigned": False,
                "slot": slot.to_dict(),
                "freeCount": len(state["free"]),
                "activeCount": len(state["active"]),
            }

        return self._with_lock(_op)

    def release(self, slot_id: int, destroy: bool = False) -> dict:
        sid = validate_slot_id(slot_id)

        def _op(state: dict) -> dict:
            key = str(sid)
            known = key in state["active"] or sid in state["free"]
            destroyed = bool(destroy)
            if not destroyed and not known:
                raise ValueError(f"slot {sid} is not active or provisioned")
            meta = state["active"].pop(key, None)
            slot = compute_slot_network(sid)
            conntrack_flushed = False
            if destroyed:
                if sid in state["free"]:
                    state["free"].remove(sid)
                self._destroy_slot(slot)
            else:
                conntrack_flushed, pids_cleared = self._sanitize_recycled_slot(slot)
                if not pids_cleared:
                    destroyed = True
                    if sid in state["free"]:
                        state["free"].remove(sid)
                    self._destroy_slot(slot)
                elif sid not in state["free"]:
                    state["free"].append(sid)
            return {
                "ok": True,
                "action": "release",
                "slotId": sid,
                "destroyed": destroyed,
                "conntrackFlushed": conntrack_flushed,
                "previousOwnerId": meta.get("ownerId") if isinstance(meta, dict) else None,
                "freeCount": len(state["free"]),
                "activeCount": len(state["active"]),
            }

        return self._with_lock(_op)

    def status(self) -> dict:
        def _op(state: dict) -> dict:
            return {
                "ok": True,
                "action": "status",
                "free": list(state["free"]),
                "active": dict(state["active"]),
                "freeCount": len(state["free"]),
                "activeCount": len(state["active"]),
            }

        return self._with_lock(_op, save=False)

    def prune(self, keep: int) -> dict:
        target = validate_non_negative_count(keep, "keep")

        def _op(state: dict) -> dict:
            destroyed: list[int] = []
            while len(state["free"]) > target:
                sid = state["free"][-1]
                self._destroy_slot(compute_slot_network(sid))
                state["free"].pop()
                destroyed.append(sid)
            return {
                "ok": True,
                "action": "prune",
                "destroyed": destroyed,
                "freeCount": len(state["free"]),
                "activeCount": len(state["active"]),
            }

        return self._with_lock(_op)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Hivra recycled netns slot pool")
    parser.add_argument("--state-dir", default=DEFAULT_STATE_DIR)
    sub = parser.add_subparsers(dest="command", required=True)

    p_warm = sub.add_parser("warm")
    p_warm.add_argument("--min", dest="min_free", type=int, required=True)

    p_acq = sub.add_parser("acquire")
    p_acq.add_argument("owner_id")

    p_rel = sub.add_parser("release")
    p_rel.add_argument("slot_id", type=int)
    p_rel.add_argument("--destroy", action="store_true")

    sub.add_parser("status")

    p_prune = sub.add_parser("prune")
    p_prune.add_argument("--keep", type=int, required=True)
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    pool = NetnsSlotPool(state_dir=args.state_dir)
    try:
        if args.command == "warm":
            out = pool.warm(args.min_free)
        elif args.command == "acquire":
            out = pool.acquire(args.owner_id)
        elif args.command == "release":
            out = pool.release(args.slot_id, destroy=args.destroy)
        elif args.command == "status":
            out = pool.status()
        elif args.command == "prune":
            out = pool.prune(args.keep)
        else:
            parser.error(f"unknown command: {args.command}")
            return 2
    except (ValueError, RuntimeError, subprocess.SubprocessError, OSError) as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}, sort_keys=True) + "\n")
        return 1
    sys.stdout.write(json.dumps(out, sort_keys=True) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
