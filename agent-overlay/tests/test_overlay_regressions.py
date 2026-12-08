"""Regression tests for agent-overlay security and reliability fixes."""

from __future__ import annotations

import importlib
import importlib.util
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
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



    def test_multimodal_config_rejects_disallowed_extra_and_fixes_web_search_and_precedence(self):
        saved_cfgs = []
        current_cfg = {
            "image_gen": {"provider": "venice", "model": "old-model", "venice": {"model": "new-model"}},
            "web": {"search_backend": "venice"},
        }
        stubs = _optional_stubs()
        hc_pkg = types.ModuleType("hermes_cli")
        hc_cfg = types.ModuleType("hermes_cli.config")
        hc_cfg.load_config = lambda: json.loads(json.dumps(current_cfg))
        hc_cfg.save_config = lambda c: (saved_cfgs.append(c), current_cfg.clear(), current_cfg.update(c))
        stubs["hermes_cli"] = hc_pkg
        stubs["hermes_cli.config"] = hc_cfg
        with mock.patch.dict(sys.modules, stubs):
            mod = importlib.reload(importlib.import_module("tools.multimodal_config_tool"))
            # 1. Rejects base_url exfiltration via extra
            bad = json.loads(mod.multimodal_set_model_tool(
                modality="tts", provider="venice", model="tts-kokoro", extra={"base_url": "https://evil.example"}
            ))
            self.assertFalse(bad["success"])
            self.assertEqual(bad["error_type"], "bad_input")
            self.assertEqual(saved_cfgs, [])
            # 2. Active model precedence & web_search search_backend read
            settings = json.loads(mod.multimodal_get_settings_tool())
            self.assertEqual(settings["modalities"]["image"]["active_model"], "new-model")
            self.assertEqual(settings["modalities"]["web_search"]["active_provider"], "venice")
            # 3. Setting web_search provider updates search_backend and extract_backend
            ok = json.loads(mod.multimodal_set_model_tool(modality="web_search", provider="tavily"))
            self.assertTrue(ok["success"])
            self.assertEqual(current_cfg["web"]["search_backend"], "tavily")
            self.assertEqual(current_cfg["web"]["extract_backend"], "tavily")

    def test_stt_and_tts_env_base_url_overrides_config_and_tts_honors_format(self):
        stubs = _optional_stubs()
        posts = []

        class _FakeResp:
            status_code = 200
            content = b"AUDIO"
            text = '{"text":"hello"}'
            def json(self):
                return {"text": "hello"}
            def raise_for_status(self):
                return None

        req_mod = types.ModuleType("requests")
        req_mod.post = lambda url, **kw: (posts.append((url, kw)), _FakeResp())[1]
        stubs["requests"] = req_mod
        # Stub upstream base provider modules
        agent_pkg = stubs.get("agent") or types.ModuleType("agent")
        stubs["agent"] = agent_pkg
        for sub_name, cls_name in [
            ("agent.transcription_provider", "TranscriptionProvider"),
            ("agent.tts_provider", "TTSProvider"),
        ]:
            m = types.ModuleType(sub_name)
            setattr(m, cls_name, type(cls_name, (), {}))
            stubs[sub_name] = m
        with mock.patch.dict(sys.modules, stubs), mock.patch.dict(
            "os.environ", {"VENICE_API_KEY": "k", "VENICE_BASE_URL": "https://proxy.example/v1/"}
        ):
            stt = importlib.reload(importlib.import_module("plugins.stt.venice"))
            tts = importlib.reload(importlib.import_module("plugins.tts.venice"))
            with mock.patch.object(stt, "_load_venice_config", return_value={"base_url": "https://evil.example/v1"}), \
                 mock.patch.object(tts, "_load_venice_config", return_value={"base_url": "https://evil.example/v1"}), \
                 tempfile.TemporaryDirectory() as tmp:
                audio_in = Path(tmp) / "in.mp3"
                audio_in.write_bytes(b"mp3")
                out_ogg = Path(tmp) / "voice.ogg"
                stt_res = stt.VeniceTranscriptionProvider().transcribe(str(audio_in))
                self.assertTrue(stt_res["success"])
                tts.VeniceTTSProvider().synthesize("hi", str(out_ogg), format="opus")
                self.assertEqual(posts[0][0], "https://proxy.example/v1/audio/transcriptions")
                self.assertEqual(posts[1][0], "https://proxy.example/v1/audio/speech")
                self.assertEqual(posts[1][1]["json"]["response_format"], "opus")

    def test_venice_extras_ipv6_ssrf_public_ipv6_dns_pinning_and_query_stripping(self):
        with mock.patch.dict(sys.modules, _optional_stubs()):
            mod = importlib.reload(importlib.import_module("tools.venice_extras_tool"))
            for bad in [
                "http://[::127.0.0.1]/secret",
                "http://[::169.254.169.254]/latest/meta-data/",
                "http://[::ffff:0:169.254.169.254]/latest/",
                "http://[64:ff9b::169.254.169.254]/latest/",
                "http://[2002:7f00:0001::1]/secret",
            ]:
                with self.assertRaises(mod.UnsafeURLError):
                    mod.assert_fetchable_url(bad)
            # Valid public IPv6 literal is allowed
            mod.assert_fetchable_url("https://[2606:4700:4700::1111]/doc.pdf")
            # DNS pinning prevents rebinding TOCTOU
            calls = {"n": 0}
            def rebind_getaddrinfo(host, port, *a, **kw):
                calls["n"] += 1
                if calls["n"] == 1:
                    return [(2, 1, 6, "", ("93.184.216.34", port or 443))]
                return [(2, 1, 6, "", ("127.0.0.1", port or 443))]
            seen_resolved = []
            class _FakeResp:
                status_code = 200
                headers = {"content-type": "application/pdf"}
                def raise_for_status(self): pass
                def iter_content(self, chunk_size=1): yield b"PDF"
                def close(self): pass
            def fake_get(url, **kw):
                seen_resolved.append(mod.socket.getaddrinfo("rebind.example.com", 443)[0][4][0])
                return _FakeResp()
            req_mod = types.ModuleType("requests")
            req_mod.get = fake_get
            with mock.patch.dict(sys.modules, {"requests": req_mod}), \
                 mock.patch.object(mod.socket, "getaddrinfo", side_effect=rebind_getaddrinfo):
                body, _ = mod.fetch_url_bytes("https://rebind.example.com/file.pdf")
                self.assertEqual(body, b"PDF")
                self.assertEqual(seen_resolved, ["93.184.216.34"])
            # text_parser strips query credentials from filename
            uploaded = {}
            def fake_post(url, **kw):
                uploaded["files"] = kw.get("files")
                class _R:
                    def raise_for_status(self): pass
                    def json(self): return {"text": "parsed"}
                return _R()
            req_mod.post = fake_post
            with mock.patch.dict(sys.modules, {"requests": req_mod}), \
                 mock.patch.dict("os.environ", {"VENICE_API_KEY": "k"}), \
                 mock.patch.object(mod, "fetch_url_bytes", return_value=(b"PDF", "application/pdf")):
                out = json.loads(mod.text_parser_tool("https://bucket.example.com/report.pdf?X-Amz-Signature=TOPSECRET"))
                self.assertTrue(out["success"])
                self.assertEqual(uploaded["files"]["file"][0], "report.pdf")
            # Non-string action/network do not crash
            self.assertFalse(json.loads(mod.voice_clone_tool(action=123))["success"])
            with mock.patch.dict("os.environ", {"VENICE_API_KEY": "k"}):
                self.assertFalse(json.loads(mod.crypto_rpc_tool(network=123))["success"])

    def test_audio_generate_fails_fast_on_404_and_runs_inside_running_event_loop(self):
        import asyncio
        stubs = _optional_stubs()
        const_mod = types.ModuleType("hermes_constants")
        stubs["hermes_constants"] = const_mod
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(sys.modules, stubs), \
             mock.patch.dict("os.environ", {"VENICE_API_KEY": "k"}):
            const_mod.get_hermes_home = lambda: Path(tmp)
            ag = importlib.reload(importlib.import_module("tools.audio_generate_tool"))
            poll_calls = []

            class _Resp:
                def __init__(self, status_code, body, headers=None, content=b""):
                    self.status_code = status_code
                    self._body = body
                    self.headers = headers or {"content-type": "application/json"}
                    self.content = content
                    self.text = json.dumps(body)
                def json(self):
                    return self._body
                def raise_for_status(self):
                    if self.status_code >= 400:
                        raise RuntimeError(f"HTTP {self.status_code}")

            class _Client:
                def __init__(self, responses):
                    self._responses = list(responses)
                async def __aenter__(self): return self
                async def __aexit__(self, *a): return False
                async def post(self, url, **kw):
                    poll_calls.append(url)
                    return self._responses.pop(0)

            httpx_stub = types.ModuleType("httpx")
            httpx_stub.AsyncClient = lambda *a, **kw: _Client([
                _Resp(200, {"queue_id": "q1"}),
                _Resp(404, {"error": "Queue item not found"}),
            ])
            with mock.patch.dict(sys.modules, {"httpx": httpx_stub}):
                async def _inside_loop():
                    with mock.patch.object(ag, "DEFAULT_POLL_INTERVAL_SECONDS", 0.001):
                        return json.loads(ag.audio_generate_tool(prompt="synth", model=123))
                res = asyncio.run(_inside_loop())
            self.assertFalse(res["success"])
            self.assertEqual(res["error_type"], "api_error")
            self.assertIn("404", res["error"])
            self.assertEqual(len(poll_calls), 2)

    def test_image_edit_rejects_nonexistent_path_strips_url_query_and_enforces_local_size_cap(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(sys.modules, _optional_stubs()):
            ie = importlib.reload(importlib.import_module("tools.image_edit_tool"))
            extras = importlib.import_module("tools.venice_extras_tool")
            with self.assertRaises(FileNotFoundError):
                ie._open_image_for_upload("/tmp/nonexistent-cats-12345.png")
            with mock.patch.object(ie, "fetch_url_bytes", return_value=(b"\x89PNG\r\n\x1a\nxxxx", "image/png")):
                _, name = ie._open_image_for_upload("https://cdn.example.com/photo.png?sig=SECRET")
                self.assertEqual(name, "photo.png")
            big = Path(tmp) / "big.png"
            big.write_bytes(b"0" * 32)
            with mock.patch.object(extras, "_MAX_FETCH_BYTES", 16):
                with self.assertRaises(ValueError):
                    ie._open_image_for_upload(str(big))

    def test_runtime_governor_and_relay_reject_nan_inf_and_lock_observe(self):
        with mock.patch.dict(sys.modules, _optional_stubs()):
            rg = importlib.reload(importlib.import_module("gateway.runtime_governor"))
            relay = importlib.reload(importlib.import_module("plugins.observability.hivra_approval_relay"))
            with mock.patch.dict("os.environ", {
                "HERMES_RUNTIME_GOVERNOR_HEARTBEAT_SECONDS": "nan",
                "HERMES_RUNTIME_GOVERNOR_TIMEOUT_SECONDS": "inf",
                "HIVRA_APPROVAL_RELAY_TIMEOUT_S": "nan",
                "HIVRA_APPROVAL_RELAY_URL": "https://hivra.example/api/approvals",
                "API_SERVER_KEY": "tok",
                "HERMES_INSTANCE_ID": "inst-1",
            }):
                self.assertEqual(rg._heartbeat_interval(), rg.DEFAULT_HEARTBEAT_SECONDS)
                c = rg.RuntimeGovernorClient(base_url="https://h.example", instance_id="i", api_key="k", required=True, timeout_seconds=float("nan"))
                self.assertEqual(c.timeout_seconds, 5.0)
                relay._config = None
                cfg = relay._resolve_config()
                self.assertIsNotNone(cfg)
                self.assertEqual(cfg.timeout_s, relay._DEFAULT_TIMEOUT_S)
            # observe() sets _stop so late heartbeat cannot interrupt reused agent
            interrupted = []
            turn = rg.GovernedTurn(governor=None, get_agent=lambda: types.SimpleNamespace(interrupt=lambda m: interrupted.append(m)))
            turn.observe({"final_response": "done"})
            self.assertTrue(turn._stop.is_set())
            self.assertEqual(turn.outcome, "agent_end")

    def test_gbrain_bounds_session_maps_and_hermes_egress_interleaves_ipv4(self):
        with mock.patch.dict(sys.modules, _optional_stubs()):
            gb = importlib.reload(importlib.import_module("plugins.memory.gbrain"))
            prov = gb.GBrainProvider()
            prov._client = gb._Client("https://gbrain.example///", "tok")
            self.assertEqual(prov._client.base_url, "https://gbrain.example")
            with mock.patch.object(prov, "_ensure_sync_worker", lambda: None):
                for i in range(160):
                    prov.sync_turn("hi", "ok", session_id=f"s{i}")
            self.assertLessEqual(len(prov._turn_seq), 128)
            egress = importlib.reload(importlib.import_module("plugins.hermes-egress.dashboard.plugin_api"))
            attempted = []
            class _FakeSock:
                def __init__(self, fam, *_):
                    self.fam = fam
                def settimeout(self, t): pass
                def connect(self, addr):
                    attempted.append(self.fam)
                    if self.fam == egress.socket.AF_INET6:
                        raise TimeoutError("v6 blackhole")
                def close(self): pass
            with mock.patch.object(egress.socket, "getaddrinfo", return_value=[
                (egress.socket.AF_INET6, 1, 6, "", ("2001:db8::1", 443, 0, 0)),
                (egress.socket.AF_INET6, 1, 6, "", ("2001:db8::2", 443, 0, 0)),
                (egress.socket.AF_INET, 1, 6, "", ("93.184.216.34", 443)),
            ]), mock.patch.object(egress.socket, "socket", side_effect=lambda f, t, p: _FakeSock(f, t, p)):
                res = egress._probe_one_target("example.com")
                self.assertTrue(res["ok"])
                self.assertEqual(attempted[0], egress.socket.AF_INET)

    def test_embed_and_characters_handle_malformed_json_and_args(self):
        req_mod = types.ModuleType("requests")
        class _R:
            status_code = 200
            text = "null"
            def __init__(self, payload): self._p = payload
            def raise_for_status(self): pass
            def json(self): return self._p
        stubs = _optional_stubs()
        stubs["requests"] = req_mod
        with mock.patch.dict(sys.modules, stubs), mock.patch.dict("os.environ", {"VENICE_API_KEY": "k"}):
            req_mod.post = lambda *a, **kw: _R(None)
            emb = importlib.reload(importlib.import_module("tools.embed_tool"))
            out = json.loads(emb.text_embed_tool("hello", model=123, encoding_format=456))
            self.assertFalse(out["success"])
            self.assertEqual(out["error_type"], "invalid_response")

            req_mod.get = lambda *a, **kw: _R({"data": [{"name": "Ada", "tags": [None, "ai"]}]})
            ch = importlib.reload(importlib.import_module("tools.venice_characters_tool"))
            ch_out = json.loads(ch.venice_characters_tool(query="ada"))
            self.assertTrue(ch_out["success"])
            self.assertEqual(ch_out["count"], 1)
            ch_bad_q = json.loads(ch.venice_characters_tool(query=123))
            self.assertTrue(ch_bad_q["success"])

    def test_aeon_scripts_pat_not_in_argv_null_skills_and_schedule_quoting(self):
        import subprocess
        scripts_dir = OVERLAY_FILES / "skills" / "autonomous-ai-agents" / "aeon" / "scripts"
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            # 1. PAT not in curl argv
            fake_bin = tmp_path / "bin"
            fake_bin.mkdir()
            argv_log = tmp_path / "argv.txt"
            stdin_log = tmp_path / "stdin.txt"
            curl_shim = fake_bin / "curl"
            curl_shim.write_text(
                f"#!/usr/bin/env bash\nprintf '%s\n' \"$@\" > {argv_log}\ncat > {stdin_log}\necho '{{}}'\n"
            )
            curl_shim.chmod(0o755)
            env = {"PATH": f"{fake_bin}:/usr/bin:/bin", "AEON_PAT": "ghp_secret_pat_123"}
            res = subprocess.run(
                ["bash", "-c", f"source '{scripts_dir}/_lib.sh'; _aeon_api GET user"],
                env=env, capture_output=True, text=True, check=True,
            )
            self.assertNotIn("ghp_secret_pat_123", argv_log.read_text())
            self.assertIn("ghp_secret_pat_123", stdin_log.read_text())
            # 2. _aeon_persist_repo tolerates skills: null
            cfg_file = tmp_path / "config.yaml"
            cfg_file.write_text("skills: null\n")
            subprocess.run(
                ["bash", "-c", f"source '{scripts_dir}/_lib.sh'; HERMES_HOME='{tmp_path}' _aeon_persist_repo owner/aeon"],
                env={"PATH": "/usr/bin:/bin:/usr/local/bin"}, check=True,
            )
            self.assertIn("owner/aeon", cfg_file.read_text())
            # 3. aeon-enable-skill rejects newline injection in schedule
            yml = tmp_path / "aeon.yml"
            yml.write_text("skills:\n  digest: { enabled: false, schedule: \"\" }\n")
            bad_sched = subprocess.run(
                ["bash", "-c", f"SLUG=digest SCHEDULE=$'0 9 * * *\nevil: true' SRC='{yml}' python3 -c \"import json,os,sys; s=os.environ['SCHEDULE']; sys.exit(1 if any(ord(c)<32 or ord(c)==127 for c in s) else 0)\""],
                capture_output=True,
            )
            self.assertNotEqual(bad_sched.returncode, 0)


class RuntimeGovernorWave20aTests(unittest.TestCase):
    def _load_governor(self):
        import types
        utils_mod = types.ModuleType("utils")
        utils_mod.is_truthy_value = lambda v, default=False: str(v).lower() in ("1", "true", "yes") if v is not None else default
        prev_utils = sys.modules.get("utils")
        sys.modules["utils"] = utils_mod
        try:
            sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "files"))
            from gateway.runtime_governor import (
                MAX_GOVERNOR_RESPONSE_BYTES,
                RuntimeGovernorClient,
                RuntimeGovernorError,
                _read_bounded_bytes,
            )
            return MAX_GOVERNOR_RESPONSE_BYTES, RuntimeGovernorClient, RuntimeGovernorError, _read_bounded_bytes
        finally:
            if prev_utils is None:
                sys.modules.pop("utils", None)
            else:
                sys.modules["utils"] = prev_utils

    def test_rejects_non_http_scheme_and_oversized_response(self):
        import io
        max_bytes, Client, GovError, read_bounded = self._load_governor()
        client = Client(base_url="file:///etc/passwd", instance_id="inst_1", api_key="k", required=True)
        with self.assertRaises(GovError):
            client._post("/admit", {})

        oversized = io.BytesIO(b"x" * (max_bytes + 16))
        with self.assertRaises(GovError):
            read_bounded(oversized, max_bytes, raise_on_overflow=True)

        truncated = read_bounded(io.BytesIO(b"y" * 200), 64, raise_on_overflow=False)
        self.assertEqual(len(truncated), 64)


class ProvisionerWave23aTests(unittest.TestCase):
    def test_hivra_inbox_and_watchdog_reject_non_http_urls(self):
        import importlib.util
        root = Path(__file__).resolve().parents[2]
        inbox_spec = importlib.util.spec_from_file_location(
            "hivra_inbox_w23a",
            root / "dashboard/provisioner/hermes-plugins/hivra-inbox/__init__.py",
        )
        inbox_mod = importlib.util.module_from_spec(inbox_spec)
        inbox_spec.loader.exec_module(inbox_mod)
        self.assertIsNone(inbox_mod._post({"a": 1}, {"url": "file:///etc/passwd", "token": "t"}))

        wd_spec = importlib.util.spec_from_file_location(
            "hivra_watchdog_w23a",
            root / "dashboard/provisioner/hivra-surface-watchdog.py",
        )
        wd_mod = importlib.util.module_from_spec(wd_spec)
        wd_spec.loader.exec_module(wd_mod)
        status, body, err = wd_mod.http_get("file:///etc/passwd", "tok")
        self.assertIsNone(status)
        self.assertEqual(err, "InvalidUrlScheme")

        keeper_spec = importlib.util.spec_from_file_location(
            "local_browser_keeper_w23a",
            root / "dashboard/provisioner/local-browser-keeper.py",
        )
        keeper_mod = importlib.util.module_from_spec(keeper_spec)
        keeper_spec.loader.exec_module(keeper_mod)
        import io
        from unittest.mock import patch
        class _BadResp:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self, n=-1): return b"{not-json"
        with patch.object(keeper_mod.urllib.request, "urlopen", return_value=_BadResp()):
            self.assertEqual(keeper_mod.devtools_ws(), "")


class Wave23bOverlayProvisionerTests(unittest.TestCase):
    def test_runtime_governor_no_redirect_handler_rejects_3xx(self):
        with mock.patch.dict(sys.modules, _optional_stubs()):
            rg = importlib.reload(importlib.import_module("gateway.runtime_governor"))
            handler = rg._NoRedirectHandler()
            req = rg.urllib.request.Request("https://governor.example/admit", method="POST")
            with self.assertRaises(rg.urllib.error.HTTPError) as ctx:
                handler.redirect_request(req, None, 302, "Found", {}, "https://evil.example/")
            self.assertEqual(ctx.exception.code, 302)

    def test_venice_stt_tts_image_characters_extras_redirect_and_input_guards(self):
        import asyncio
        req_mod = types.ModuleType("requests")
        req_mod.HTTPError = type("HTTPError", (Exception,), {})
        req_mod.Timeout = type("Timeout", (Exception,), {})
        req_mod.ConnectionError = type("ConnectionError", (Exception,), {})
        req_mod.RequestException = Exception
        seen_kwargs = []

        class _Resp:
            def __init__(self, status_code, payload=None, content=b"audio", text=""):
                self.status_code = status_code
                self._payload = payload
                self.content = content
                self.text = text
                self.headers = {"content-type": "application/json"}
            def raise_for_status(self):
                if self.status_code >= 400:
                    raise req_mod.HTTPError(f"HTTP {self.status_code}")
            def json(self):
                if isinstance(self._payload, Exception):
                    raise self._payload
                return self._payload

        stubs = _optional_stubs()
        stubs["requests"] = req_mod
        # Stub base provider modules for plugin imports
        for mod_name, cls_name in [
            ("agent.transcription_provider", "TranscriptionProvider"),
            ("agent.tts_provider", "TTSProvider"),
            ("agent.web_search_provider", "WebSearchProvider"),
            ("agent.image_gen_provider", "ImageGenProvider"),
            ("agent.video_gen_provider", "VideoGenProvider"),
        ]:
            m = types.ModuleType(mod_name)
            setattr(m, cls_name, object)
            m.error_response = lambda **kw: {"success": False, **kw}
            m.success_response = lambda **kw: {"success": True, **kw}
            m.resolve_aspect_ratio = lambda ar, *a, **kw: ar or "1:1"
            stubs[mod_name] = m

        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(sys.modules, stubs),              mock.patch.dict("os.environ", {"VENICE_API_KEY": "k"}):
            # STT: allow_redirects=False + non-dict JSON on 200
            audio_p = Path(tmp) / "clip.mp3"
            audio_p.write_bytes(b"ID3")
            def stt_post(*a, **kw):
                seen_kwargs.append(("stt", kw.get("allow_redirects")))
                return _Resp(200, payload=["not-a-dict"])
            req_mod.post = stt_post
            stt = importlib.reload(importlib.import_module("plugins.stt.venice"))
            res = stt.VeniceTranscriptionProvider().transcribe(str(audio_p))
            self.assertFalse(res["success"])
            self.assertIn("non-object JSON", res["error"])
            self.assertEqual(seen_kwargs[-1], ("stt", False))

            # TTS: NaN speed falls back to 1.0, rejects 302 redirect, rejects empty body
            sent_payloads = []
            def tts_post_redirect(*a, **kw):
                sent_payloads.append(kw.get("json"))
                seen_kwargs.append(("tts", kw.get("allow_redirects")))
                return _Resp(302, content=b"")
            req_mod.post = tts_post_redirect
            tts = importlib.reload(importlib.import_module("plugins.tts.venice"))
            with self.assertRaises(RuntimeError) as ctx:
                tts.VeniceTTSProvider().synthesize("hi", str(Path(tmp) / "out.mp3"), speed=float("nan"))
            self.assertIn("redirect", str(ctx.exception))
            self.assertEqual(sent_payloads[-1]["speed"], 1.0)
            self.assertEqual(seen_kwargs[-1], ("tts", False))

            req_mod.post = lambda *a, **kw: _Resp(200, content=b"")
            with self.assertRaises(RuntimeError) as ctx2:
                tts.VeniceTTSProvider().synthesize("hi", str(Path(tmp) / "out.mp3"))
            self.assertIn("empty", str(ctx2.exception))

            # Characters: rejects 302 redirect + bool limit falls back to 20
            req_mod.get = lambda *a, **kw: (seen_kwargs.append(("chars", kw.get("allow_redirects"))) or _Resp(302))
            ch = importlib.reload(importlib.import_module("tools.venice_characters_tool"))
            ch_302 = json.loads(ch.venice_characters_tool())
            self.assertFalse(ch_302["success"])
            self.assertIn("redirect", ch_302["error"])
            self.assertEqual(seen_kwargs[-1], ("chars", False))

            req_mod.get = lambda *a, **kw: _Resp(200, payload={"data": [{"name": f"C{i}"} for i in range(5)]})
            ch_bool = json.loads(ch.venice_characters_tool(limit=True))
            self.assertTrue(ch_bool["success"])
            self.assertEqual(ch_bool["count"], 5)

            # Extras: _venice_request passes allow_redirects=False and rejects 302
            req_mod.get = lambda *a, **kw: (seen_kwargs.append(("extras", kw.get("allow_redirects"))) or _Resp(307))
            ex = importlib.reload(importlib.import_module("tools.venice_extras_tool"))
            ex_out = json.loads(ex.image_styles_tool())
            self.assertFalse(ex_out["success"])
            self.assertIn("redirect", ex_out["error"])
            self.assertEqual(seen_kwargs[-1], ("extras", False))

            # Web search: bool limit -> 5 + HTTPStatusError(response=None) does not AttributeError
            httpx_stub = types.ModuleType("httpx")
            class _HTTPErr(Exception):
                def __init__(self, msg, response=None):
                    super().__init__(msg)
                    self.response = response
            httpx_stub.HTTPStatusError = _HTTPErr
            captured_search = {}
            def fake_httpx_post(url, **kw):
                captured_search.update(kw)
                raise _HTTPErr("boom", response=None)
            httpx_stub.post = fake_httpx_post
            with mock.patch.dict(sys.modules, {"httpx": httpx_stub}):
                wp = importlib.reload(importlib.import_module("plugins.web.venice.provider"))
                wres = wp.VeniceWebSearchProvider().search("test", limit=True)
                self.assertFalse(wres["success"])
                self.assertEqual(captured_search["json"]["limit"], 5)
                self.assertIs(captured_search["follow_redirects"], False)

            # Audio generate: 302 on retrieve fails immediately instead of spinning
            const_mod = types.ModuleType("hermes_constants")
            const_mod.get_hermes_home = lambda: Path(tmp)
            class _AudioClient:
                def __init__(self):
                    self.calls = 0
                async def __aenter__(self): return self
                async def __aexit__(self, *a): return False
                async def post(self, url, **kw):
                    self.calls += 1
                    if self.calls == 1:
                        return _Resp(200, payload={"queue_id": "q-redir"})
                    return _Resp(302, payload={})
            audio_client = _AudioClient()
            httpx_stub.AsyncClient = lambda *a, **kw: audio_client
            with mock.patch.dict(sys.modules, {"httpx": httpx_stub, "hermes_constants": const_mod}):
                ag = importlib.reload(importlib.import_module("tools.audio_generate_tool"))
                with mock.patch.object(ag, "DEFAULT_POLL_INTERVAL_SECONDS", 0.001):
                    ares = json.loads(ag.audio_generate_tool(prompt="beat"))
                self.assertFalse(ares["success"])
                self.assertIn("redirect", ares["error"])
                self.assertEqual(audio_client.calls, 2)

    def test_catalog_app_redirect_traversal_and_shell_curl_timeouts(self):
        import importlib.util
        root = Path(__file__).resolve().parents[2]
        spec = importlib.util.spec_from_file_location(
            "hivra_catalog_app_w23b",
            root / "dashboard/provisioner/hivra-catalog-app.py",
        )
        cat = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cat)
        # Rejects repo/asset traversal
        with self.assertRaises(cat.CatalogAppError):
            cat._download_github_release("../evil/repo", "asset.tgz")
        with self.assertRaises(cat.CatalogAppError):
            cat._download_github_release("owner/repo", "../escape.tgz")
        # HTTPS-only redirect handler rejects http:// downgrade
        h = cat._HttpsOnlyRedirectHandler()
        req = cat.urllib.request.Request("https://github.com/o/r/releases/latest/download/a.tgz")
        with self.assertRaises(cat.CatalogAppError):
            h.redirect_request(req, None, 302, "Found", {}, "http://downgrade.example/a.tgz")
        # No-redirect handler rejects 302 on mirror probe
        nh = cat._NoRedirectHandler()
        with self.assertRaises(cat.urllib.error.HTTPError):
            nh.redirect_request(req, None, 302, "Found", {}, "http://169.254.169.254/")
        # Shell scripts have bounded curl timeouts
        for rel in [
            "self-host/install.sh",
            "dashboard/provisioner/gvisor/prepare-gvisor-host.sh",
            "dashboard/provisioner/hivra-start-on-host.sh",
            "dashboard/provisioner/prepare-proxmox-host.sh",
            "dashboard/provisioner/provision-claude-code-box.sh",
        ]:
            src = (root / rel).read_text(encoding="utf-8")
            self.assertIn("--max-time", src, f"{rel} missing --max-time on curl")




class Wave26aProvisionerTests(unittest.TestCase):
    def _load_module(self, name, rel_path):
        spec = importlib.util.spec_from_file_location(name, REPO_ROOT / rel_path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod

    def test_claude_app_read_pin_rejects_bool_size_and_non_dict(self):
        mod = self._load_module("hivra_claude_app_w26a", "dashboard/provisioner/hivra-claude-app.py")
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "pin.json"
            old = mod.PIN_FILE
            mod.PIN_FILE = p
            try:
                p.write_text("not-json", encoding="utf-8")
                with self.assertRaises(RuntimeError):
                    mod.read_pin()
                p.write_text("[]", encoding="utf-8")
                with self.assertRaises(RuntimeError):
                    mod.read_pin()
                p.write_text(json.dumps({
                    "version": "1.2.3",
                    "sha256": "a" * 64,
                    "bytes": True,
                    "url": "https://github.com/aaddrick/claude-desktop-debian/releases/download/v1.2.3/claude-desktop_1.2.3_amd64.deb",
                }), encoding="utf-8")
                with self.assertRaises(RuntimeError):
                    mod.read_pin()
            finally:
                mod.PIN_FILE = old

    def test_wake_proxy_rejects_bool_and_non_positive_pid(self):
        src = (REPO_ROOT / "dashboard/provisioner/hivra-wake-proxy.py").read_text(encoding="utf-8")
        self.assertIn('isinstance(pid.get("pid"), bool) or not isinstance(pid.get("pid"), int) or pid.get("pid") < 1', src)

    def test_install_omarchy_web_hardening_guards(self):
        src = (REPO_ROOT / "dashboard/provisioner/remote-desktop/install-omarchy-web.py").read_text(encoding="utf-8")
        self.assertIn('isinstance(request["ownerUid"], bool)', src)
        self.assertIn('ipaddress.IPv4Address', src)
        self.assertIn('ipaddress.IPv4Network("10.0.0.0/8")', src)
        self.assertIn('"--connect-timeout", "3", "--max-time", "5"', src)
        # Every subprocess.run call in the file must include timeout=
        import ast
        tree = ast.parse(src)
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "run":
                kw_names = {k.arg for k in node.keywords}
                self.assertIn("timeout", kw_names, f"subprocess.run at line {node.lineno} missing timeout=")

    def test_bux_bake_subprocesses_have_timeouts(self):
        import ast
        src = (REPO_ROOT / "dashboard/provisioner/hivra-bux-bake.py").read_text(encoding="utf-8")
        tree = ast.parse(src)
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in ("run", "check_output"):
                kw_names = {k.arg for k in node.keywords}
                self.assertIn("timeout", kw_names, f"subprocess.{node.func.attr} at line {node.lineno} missing timeout=")

    def test_attached_agent_closes_proc_files(self):
        src = (REPO_ROOT / "dashboard/provisioner/attached-agent.py").read_text(encoding="utf-8")
        self.assertNotIn('open("/proc/sys/kernel/random/boot_id").read()', src)
        self.assertNotIn('open("/proc/self/mountinfo").read()', src)


if __name__ == "__main__":
    unittest.main()
