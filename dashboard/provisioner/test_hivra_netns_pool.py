import importlib.util
import io
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

MODULE_PATH = os.path.join(os.path.dirname(__file__), "hivra-netns-pool.py")
spec = importlib.util.spec_from_file_location("hivra_netns_pool", MODULE_PATH)
assert spec and spec.loader
mod = importlib.util.module_from_spec(spec)
sys.modules["hivra_netns_pool"] = mod
spec.loader.exec_module(mod)


class RecordingRunner:
    def __init__(self, fail_on_prefix=None, missing_bins=None, pids_output="") -> None:
        self.calls: list[tuple[list[str], str | None]] = []
        self.fail_on_prefix = list(fail_on_prefix) if fail_on_prefix else None
        self.missing_bins = set(missing_bins or [])
        self.pids_output = pids_output

    def __call__(self, argv, stdin_text=None, check=True):
        cmd = list(argv)
        self.calls.append((cmd, stdin_text))
        if cmd and cmd[0] in self.missing_bins:
            raise FileNotFoundError(f"{cmd[0]} not found")
        if self.fail_on_prefix and cmd[: len(self.fail_on_prefix)] == self.fail_on_prefix:
            raise subprocess.CalledProcessError(1, cmd, stderr="injected failure")
        stdout = self.pids_output if cmd[:3] == ["ip", "netns", "pids"] else ""
        return subprocess.CompletedProcess(cmd, 0, stdout, "")


class TestHivraNetnsPool(unittest.TestCase):
    def test_compute_slot_network_deterministic(self) -> None:
        s0 = mod.compute_slot_network(0)
        self.assertEqual(s0.cidr, "10.251.0.0/30")
        self.assertEqual(s0.host_ip, "10.251.0.1")
        self.assertEqual(s0.guest_ip, "10.251.0.2")
        self.assertEqual(s0.netns, "hivra-slot-0")
        self.assertLessEqual(len(s0.veth_host), 15)

        s64 = mod.compute_slot_network(64)
        self.assertEqual(s64.cidr, "10.251.1.0/30")
        self.assertEqual(s64.host_ip, "10.251.1.1")
        self.assertEqual(s64.guest_ip, "10.251.1.2")

        with self.assertRaises(ValueError):
            mod.compute_slot_network(-1)
        with self.assertRaises(ValueError):
            mod.compute_slot_network(mod.POOL_MAX_SLOTS)

    def test_nft_ruleset_enforces_anti_spoof_ipv6_drop_reserved_cidrs_and_nat(self) -> None:
        slot = mod.compute_slot_network(3)
        ruleset = mod.render_slot_nft_ruleset(slot)
        for required in [
            "table inet hivra_slot_3",
            'iifname "hvsh3" meta nfproto ipv6 drop',
            f'iifname "hvsh3" ip saddr != {slot.guest_ip} drop',
            "0.0.0.0/8",
            "10.0.0.0/8",
            "100.64.0.0/10",
            "127.0.0.0/8",
            "169.254.0.0/16",
            "172.16.0.0/12",
            "192.0.0.0/24",
            "192.168.0.0/16",
            "198.18.0.0/15",
            "224.0.0.0/4",
            "240.0.0.0/4",
            "10.251.0.0/16",
            "chain host_input",
            "chain postrouting",
            f'ip saddr {slot.guest_ip} oifname != "hvsh3" masquerade',
        ]:
            self.assertIn(required, ruleset)
        self.assertLess(
            ruleset.index("ip daddr {"),
            ruleset.index("ct state established,related accept"),
        )

    def test_warm_then_o1_acquire_has_zero_subprocess_calls(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            runner = RecordingRunner()
            pool = mod.NetnsSlotPool(state_dir=tmp, runner=runner, now_fn=lambda: 1700000000.0)

            warm_res = pool.warm(2)
            self.assertEqual(warm_res["created"], [0, 1])
            self.assertEqual(warm_res["freeCount"], 2)

            runner.calls.clear()
            acq = pool.acquire("agent-alpha_01")
            self.assertTrue(acq["ok"])
            self.assertTrue(acq["recycled"])
            self.assertEqual(acq["slot"]["slot_id"], 0)
            self.assertEqual(runner.calls, [])

            acq_again = pool.acquire("agent-alpha_01")
            self.assertTrue(acq_again["alreadyAssigned"])
            self.assertEqual(runner.calls, [])

    def test_release_sanitizes_pids_flushes_conntrack_and_rejects_unprovisioned(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            killed: list[tuple[int, int]] = []
            runner = RecordingRunner(pids_output="4242\n")
            pool = mod.NetnsSlotPool(
                state_dir=tmp,
                runner=runner,
                kill_fn=lambda pid, sig: killed.append((pid, sig)),
            )
            pool.warm(1)
            acq = pool.acquire("sandbox-1")
            sid = acq["slot"]["slot_id"]
            guest_ip = acq["slot"]["guest_ip"]

            runner.calls.clear()
            rel = pool.release(sid, destroy=False)
            self.assertTrue(rel["ok"])
            self.assertTrue(rel["conntrackFlushed"])
            self.assertEqual(killed[0][0], 4242)
            cmds = [c[0] for c in runner.calls]
            self.assertIn(["conntrack", "-D", "-s", guest_ip], cmds)
            self.assertIn(["conntrack", "-D", "-d", guest_ip], cmds)

            with self.assertRaises(ValueError):
                pool.release(99, destroy=False)

    def test_missing_conntrack_binary_does_not_crash_release_or_destroy(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            runner = RecordingRunner(missing_bins={"conntrack"})
            pool = mod.NetnsSlotPool(state_dir=tmp, runner=runner)
            pool.warm(1)
            acq = pool.acquire("sandbox-no-ct")
            rel = pool.release(acq["slot"]["slot_id"], destroy=False)
            self.assertTrue(rel["ok"])
            self.assertFalse(rel["conntrackFlushed"])
            pruned = pool.prune(keep=0)
            self.assertEqual(pruned["destroyed"], [0])
            self.assertTrue(any(c[0][:3] == ["ip", "netns", "del"] for c in runner.calls))

    def test_partial_provision_failure_rolls_back_kernel_objects(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            runner = RecordingRunner(fail_on_prefix=["nft", "-f"])
            pool = mod.NetnsSlotPool(state_dir=tmp, runner=runner)
            with self.assertRaises(subprocess.CalledProcessError):
                pool.warm(1)
            cmds = [c[0] for c in runner.calls]
            self.assertIn(["ip", "netns", "del", "hivra-slot-0"], cmds)
            self.assertEqual(pool.status()["freeCount"], 0)

    def test_corrupt_state_fails_closed_and_cli_emits_json_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            with open(os.path.join(tmp, "state.json"), "w", encoding="utf-8") as fh:
                fh.write("{corrupt")
            pool = mod.NetnsSlotPool(state_dir=tmp, runner=RecordingRunner())
            with self.assertRaises(RuntimeError):
                pool.status()

            buf = io.StringIO()
            with mock.patch.object(sys, "stdout", buf):
                rc = mod.main(["--state-dir", tmp, "status"])
            self.assertEqual(rc, 1)
            self.assertIn('"ok": false', buf.getvalue())

    def test_rejects_invalid_owner_id_including_trailing_newline_and_bool_counts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pool = mod.NetnsSlotPool(state_dir=tmp, runner=RecordingRunner())
            for bad in ["", "../etc", "foo bar", "a;rm -rf /", "-leading", "agent-1\n"]:
                with self.assertRaises(ValueError):
                    pool.acquire(bad)
            with self.assertRaises(ValueError):
                pool.warm(True)
            with self.assertRaises(ValueError):
                pool.prune(False)


    def test_wave11_persistent_pids_destroy_slot_and_conntrack_errors_reported(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            runner = RecordingRunner(pids_output="9999\n")
            pool = mod.NetnsSlotPool(state_dir=tmp, runner=runner, kill_fn=lambda pid, sig: None)
            pool.warm(1)
            acq = pool.acquire("sandbox-sticky")
            sid = acq["slot"]["slot_id"]
            rel = pool.release(sid, destroy=False)
            self.assertTrue(rel["destroyed"])
            self.assertEqual(rel["freeCount"], 0)

        with tempfile.TemporaryDirectory() as tmp:
            def failing_ct(argv, stdin_text=None, check=True):
                cmd = list(argv)
                if cmd and cmd[0] == "conntrack":
                    return subprocess.CompletedProcess(cmd, 1, "", "Operation not permitted")
                return subprocess.CompletedProcess(cmd, 0, "", "")
            pool = mod.NetnsSlotPool(state_dir=tmp, runner=failing_ct)
            pool.warm(1)
            acq = pool.acquire("sandbox-ct-err")
            rel = pool.release(acq["slot"]["slot_id"], destroy=False)
            self.assertFalse(rel["conntrackFlushed"])

if __name__ == "__main__":
    unittest.main()
