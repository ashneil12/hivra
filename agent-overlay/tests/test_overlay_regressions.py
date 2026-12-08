"""Regression tests for agent-overlay security and reliability fixes."""

from __future__ import annotations

import importlib
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

OVERLAY_FILES = Path(__file__).resolve().parents[1] / "files"
if str(OVERLAY_FILES) not in sys.path:
    sys.path.insert(0, str(OVERLAY_FILES))


def _optional_stubs() -> dict[str, types.ModuleType]:
    stubs: dict[str, types.ModuleType] = {}
    if "utils" not in sys.modules:
        utils_mod = types.ModuleType("utils")
        utils_mod.is_truthy_value = lambda v: str(v).strip().lower() in ("1", "true", "yes", "on")
        stubs["utils"] = utils_mod
    if "agent" not in sys.modules:
        agent_pkg = types.ModuleType("agent")
        mp_mod = types.ModuleType("agent.memory_provider")

        class _MemoryProvider:
            pass

        mp_mod.MemoryProvider = _MemoryProvider
        stubs["agent"] = agent_pkg
        stubs["agent.memory_provider"] = mp_mod
    if "tools.registry" not in sys.modules:
        reg_mod = types.ModuleType("tools.registry")
        reg_mod.registry = types.SimpleNamespace(register=lambda **kw: None)
        stubs["tools.registry"] = reg_mod
    if "requests" not in sys.modules:
        stubs["requests"] = types.ModuleType("requests")
    return stubs


class TestOverlayRegressions(unittest.TestCase):
    def test_approval_relay_no_redirect_handler_blocks_3xx(self):
        mod = importlib.import_module("plugins.observability.hivra_approval_relay")
        handler = mod._NoRedirectHandler()
        self.assertIsNone(handler.redirect_request(None, None, 302, "Found", {}, "https://evil.example"))

    def test_runtime_governor_non_dict_json_raises_governor_error(self):
        with mock.patch.dict(sys.modules, _optional_stubs()):
            mod = importlib.import_module("gateway.runtime_governor")
            client = mod.RuntimeGovernorClient(
                base_url="https://hivra.example",
                instance_id="inst-1",
                api_key="secret",
                required=True,
            )

            class _FakeResp:
                status = 200

                def read(self):
                    return b"null"

                def __enter__(self):
                    return self

                def __exit__(self, *a):
                    return False

            with mock.patch("urllib.request.urlopen", return_value=_FakeResp()):
                with self.assertRaises(mod.RuntimeGovernorError):
                    client._post("/api/test", {})

    def test_runtime_governor_cutoff_exception_marks_runtime_cutoff(self):
        with mock.patch.dict(sys.modules, _optional_stubs()):
            mod = importlib.import_module("gateway.runtime_governor")

            def boom(agent, prompt, job, job_id):
                raise RuntimeError("interrupted")

            wrapped = mod.governed_cron_run(boom)
            fake_turn = mod.GovernedTurn(governor=None)
            fake_turn.cutoff = True
            with mock.patch.object(mod.GovernedTurn, "begin", return_value=fake_turn):
                with self.assertRaises(RuntimeError):
                    wrapped(types.SimpleNamespace(session_id="s1"), "hi", {}, "j1")
            self.assertEqual(fake_turn.outcome, "runtime_cutoff")

    def test_venice_extras_blocks_docker_network_ssrf_and_rpc_traversal(self):
        with mock.patch.dict(sys.modules, _optional_stubs()):
            mod = importlib.reload(importlib.import_module("tools.venice_extras_tool"))
            for bad in [
                "http://warden.hermes_net:8080/keys",
                "http://browser-sidecar.internal/health",
                "http://db/secret",
            ]:
                with self.assertRaises(mod.UnsafeURLError):
                    mod.assert_fetchable_url(bad)

            with mock.patch.dict("os.environ", {"VENICE_API_KEY": "test-key"}):
                out = json.loads(mod.crypto_rpc_tool(network="../../admin", method="eth_blockNumber"))
                self.assertFalse(out["success"])
                self.assertEqual(out["error_type"], "invalid_network")

    def test_gbrain_sse_parser_ignores_trailing_notification_and_done(self):
        with mock.patch.dict(sys.modules, _optional_stubs()):
            mod = importlib.import_module("plugins.memory.gbrain")
            sse = (
                'data: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"ok"}]}}\n\n'
                'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n'
                'data: [DONE]\n\n'
            )
            parsed = mod._Client._parse_body(sse, "text/event-stream")
            self.assertIn("result", parsed)

    def test_save_binary_helpers_sanitize_slashed_prefixes(self):
        with tempfile.TemporaryDirectory() as tmp:
            stubs = _optional_stubs()
            const_mod = types.ModuleType("hermes_constants")
            const_mod.get_hermes_home = lambda: Path(tmp)
            stubs["hermes_constants"] = const_mod
            with mock.patch.dict(sys.modules, stubs):
                ie = importlib.reload(importlib.import_module("tools.image_edit_tool"))
                saved = ie._save_binary_image(b"png", prefix="venice_org/../../evil", extension="png/..x")
                self.assertEqual(saved.parent, Path(tmp) / "cache" / "images")
                self.assertTrue(saved.exists())

                ag = importlib.reload(importlib.import_module("tools.audio_generate_tool"))
                saved_a = ag._save_binary_audio(b"mp3", prefix="venice_audio_a/b/c", ext="mp3")
                self.assertEqual(saved_a.parent, Path(tmp) / "cache" / "audio")
                self.assertTrue(saved_a.exists())


if __name__ == "__main__":
    unittest.main()
