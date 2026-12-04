import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest

MODULE_PATH = os.path.join(os.path.dirname(__file__), "hivra-netns-pool.py")
spec = importlib.util.spec_from_file_location("hivra_netns_pool", MODULE_PATH)
assert spec and spec.loader
mod = importlib.util.module_from_spec(spec)
sys.modules["hivra_netns_pool"] = mod
spec.loader.exec_module(mod)


class RecordingRunner:
    def __init__(self) -> None:
        self.calls: list[tuple[list[str], str | None]] = []

    def __call__(self, argv, stdin_text=None, check=True):
        self.calls.append((list(argv), stdin_text))
        return subprocess.CompletedProcess(list(argv), 0, "", "")


class TestHivraNetnsPool(unittest.TestCase):
    def test_compute_slot_network_deterministic(self) -> None:
        s0 = mod.compute_slot_network(0)
        self.assertEqual(s0.cidr, "10.251.0.0/30")
        self.assertEqual(s0.host_ip, "10.251.0.1")
        self.assertEqual(s0.guest_ip, "10.251.0.2")
        self.assertEqual(s0.netns, "hivra-slot-0")
        self.assertEqual(s0.veth_host, "hvsh0")
        self.assertEqual(s0.veth_guest, "hvsg0")
        self.assertLessEqual(len(s0.veth_host), 15)

        s64 = mod.compute_slot_network(64)
        self.assertEqual(s64.cidr, "10.251.1.0/30")
        self.assertEqual(s64.host_ip, "10.251.1.1")
        self.assertEqual(s64.guest_ip, "10.251.1.2")

        smax = mod.compute_slot_network(mod.POOL_MAX_SLOTS - 1)
        self.assertLessEqual(len(smax.veth_host), 15)
        self.assertLessEqual(len(smax.veth_guest), 15)

        with self.assertRaises(ValueError):
            mod.compute_slot_network(-1)
        with self.assertRaises(ValueError):
            mod.compute_slot_network(mod.POOL_MAX_SLOTS)

    def test_nft_ruleset_blocks_private_metadata_and_lateral(self) -> None:
        ruleset = mod.render_slot_nft_ruleset(mod.compute_slot_network(3))
        for required in [
            "table inet hivra_slot_3",
            "10.0.0.0/8",
            "100.64.0.0/10",
            "127.0.0.0/8",
            "169.254.0.0/16",
            "172.16.0.0/12",
            "192.168.0.0/16",
            "10.251.0.0/16",
            "fe80::/10",
            "chain host_input",
        ]:
            self.assertIn(required, ruleset)

    def test_warm_then_o1_acquire_has_zero_subprocess_calls(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            runner = RecordingRunner()
            pool = mod.NetnsSlotPool(state_dir=tmp, runner=runner, now_fn=lambda: 1700000000.0)

            warm_res = pool.warm(2)
            self.assertEqual(warm_res["created"], [0, 1])
            self.assertEqual(warm_res["freeCount"], 2)
            self.assertGreater(len(runner.calls), 0)

            runner.calls.clear()
            acq = pool.acquire("agent-alpha_01")
            self.assertTrue(acq["ok"])
            self.assertTrue(acq["recycled"])
            self.assertEqual(acq["slot"]["slot_id"], 0)
            self.assertEqual(runner.calls, [])

            acq_again = pool.acquire("agent-alpha_01")
            self.assertTrue(acq_again["alreadyAssigned"])
            self.assertEqual(acq_again["slot"]["slot_id"], 0)
            self.assertEqual(runner.calls, [])

    def test_release_flushes_conntrack_and_recycles_or_destroys(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            runner = RecordingRunner()
            pool = mod.NetnsSlotPool(state_dir=tmp, runner=runner)
            pool.warm(2)
            acq = pool.acquire("sandbox-1")
            sid = acq["slot"]["slot_id"]
            guest_ip = acq["slot"]["guest_ip"]

            runner.calls.clear()
            rel = pool.release(sid, destroy=False)
            self.assertTrue(rel["ok"])
            self.assertFalse(rel["destroyed"])
            self.assertEqual(rel["previousOwnerId"], "sandbox-1")
            self.assertEqual(rel["freeCount"], 2)
            cmds = [c[0] for c in runner.calls]
            self.assertIn(["conntrack", "-D", "-s", guest_ip], cmds)
            self.assertIn(["conntrack", "-D", "-d", guest_ip], cmds)
            self.assertFalse(any(cmd[0] == "ip" for cmd in cmds))

            runner.calls.clear()
            pruned = pool.prune(keep=1)
            self.assertEqual(len(pruned["destroyed"]), 1)
            self.assertEqual(pruned["freeCount"], 1)
            self.assertTrue(any(c[0][:3] == ["ip", "netns", "del"] for c in runner.calls))

    def test_rejects_invalid_owner_id(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pool = mod.NetnsSlotPool(state_dir=tmp, runner=RecordingRunner())
            for bad in ["", "../etc", "foo bar", "a;rm -rf /", "-leading"]:
                with self.assertRaises(ValueError):
                    pool.acquire(bad)


if __name__ == "__main__":
    unittest.main()
