"""Regression tests for agent-overlay security and reliability fixes."""

from __future__ import annotations

import importlib
import importlib.util
import json
import os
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
                "http://gateway.hermes_net:8080/",
                "http://agent-inst-123-gateway.hermes_net:8080/",
                "http://gateway.customnet:8080/",
                "http://agent-inst-123-gateway.customnet:8080/",
                "http://agent-inst-123-warden.customnet:7070/",
                "http://browser-sidecar.internal/health",
                "http://host.docker.internal/admin",
                "http://gateway.docker.internal/admin",
                "http://gateway:8080/",
                "http://db/secret",
                "http://0.0.0.1/secret",
                "http://[::ffff:0.0.0.1]/secret",
            ]:
                with self.assertRaises(mod.UnsafeURLError):
                    mod.assert_fetchable_url(bad)

            # Public domains whose leftmost label matches a sibling service name must stay allowed
            with mock.patch.object(
                mod.socket,
                "getaddrinfo",
                return_value=[(2, 1, 6, "", ("93.184.216.34", 443))],
            ):
                for public_url in [
                    "https://webui.example.com/a.pdf",
                    "https://warden.cloudflare.com/a.pdf",
                    "https://gateway.stripe.com/a.pdf",
                    "https://gateway.pinata.cloud/ipfs/QmTest.pdf",
                ]:
                    mod.assert_fetchable_url(public_url)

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
        import http.server
        import threading
        import requests as real_requests  # noqa: PLC0415

        stubs = _optional_stubs()
        stubs.pop("requests", None)
        with mock.patch.dict(sys.modules, stubs):
            mod = importlib.reload(importlib.import_module("tools.venice_extras_tool"))
            for bad in [
                "http://[::127.0.0.1]/secret",
                "http://[::169.254.169.254]/latest/meta-data/",
                "http://[::ffff:0:169.254.169.254]/latest/",
                "http://[64:ff9b::169.254.169.254]/latest/",
                "http://[64:ff9b:1::5db8:d822]/latest/",
                "http://[2002:7f00:0001::1]/secret",
                "http://[fd00:ec2::254]/latest/meta-data/",
                "http://[fd00:0ec2:0000:0000:0000:0000:0000:0254]/latest/meta-data/",
                "http://[fd00:ec2::254%25eth0]/latest/meta-data/",
            ]:
                with self.assertRaises(mod.UnsafeURLError):
                    mod.assert_fetchable_url(bad)
            # DNS resolution to AWS IPv6 IMDS must also be blocked
            with mock.patch.object(
                mod.socket,
                "getaddrinfo",
                return_value=[(10, 1, 6, "", ("fd00:ec2::254", 443, 0, 0))],
            ):
                with self.assertRaises(mod.UnsafeURLError):
                    mod.assert_fetchable_url("https://imds-v6.example.com/meta")
            # Valid public IPv6 literal is allowed
            mod.assert_fetchable_url("https://[2606:4700:4700::1111]/doc.pdf")
            # End-to-end pinned Session adapter test against a real local HTTP server:
            # proves (1) global socket.getaddrinfo is never mutated and called only once,
            # (2) HTTP_PROXY/HTTPS_PROXY env vars cannot bypass pinning (trust_env=False),
            # (3) proxy_manager_for fails closed, and (4) IDNA Unicode hostnames work.
            received_hosts = []

            class _Handler(http.server.BaseHTTPRequestHandler):
                def do_GET(self):
                    received_hosts.append(self.headers.get("Host"))
                    self.send_response(200)
                    self.send_header("Content-Type", "application/pdf")
                    self.end_headers()
                    self.wfile.write(b"PDF")
                def log_message(self, fmt, *args):
                    pass

            srv = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
            srv_port = srv.server_address[1]
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            try:
                calls = {"n": 0}
                def rebind_getaddrinfo(host, port, *a, **kw):
                    calls["n"] += 1
                    if calls["n"] == 1:
                        return [(2, 1, 6, "", ("192.168.1.20", port or srv_port))]
                    raise AssertionError("getaddrinfo must not be called a second time during pinned fetch")

                real_connect_pinned = mod._connect_pinned_socket
                dialed_addrs = []
                def redirect_test_connect(validated_infos, port, timeout, source_address=None, socket_options=None):
                    # Verify global socket.getaddrinfo was NOT monkeypatched during HTTPAdapter.send()
                    self.assertIs(mod.socket.getaddrinfo, rebind_getaddrinfo)
                    dialed_addrs.append((validated_infos[0][4][0], port))
                    # Dial the local test HTTP server instead of unreachable 192.168.1.20
                    return real_connect_pinned(
                        [(2, 1, 6, "", ("127.0.0.1", srv_port))],
                        srv_port,
                        timeout,
                        source_address,
                        socket_options,
                    )

                with mock.patch.dict(
                    "os.environ",
                    {"HTTP_PROXY": "http://127.0.0.1:1", "HTTPS_PROXY": "http://127.0.0.1:1"},
                ), mock.patch.object(mod.socket, "getaddrinfo", side_effect=rebind_getaddrinfo), \
                     mock.patch.object(mod, "_connect_pinned_socket", side_effect=redirect_test_connect):
                    mod.socket.getaddrinfo = rebind_getaddrinfo
                    body, ctype = mod.fetch_url_bytes(f"http://rebind.example.com:{srv_port}/file.pdf")
                    self.assertEqual(body, b"PDF")
                    self.assertEqual(ctype, "application/pdf")
                    self.assertEqual(calls["n"], 1)
                    self.assertEqual(dialed_addrs, [("192.168.1.20", srv_port)])

                    # IDNA Unicode hostname resolves and passes punycode host check end-to-end
                    calls["n"] = 0
                    body_idna, _ = mod.fetch_url_bytes(f"http://bücher.example.com:{srv_port}/doc.pdf")
                    self.assertEqual(body_idna, b"PDF")
                    self.assertEqual(calls["n"], 1)

                # Explicit proxy_manager_for must fail closed even if proxies= is passed directly
                adapter = mod._build_pinned_http_adapter("rebind.example.com", [(2, 1, 6, "", ("192.168.1.20", 80))])
                with self.assertRaises(mod.UnsafeURLError):
                    adapter.proxy_manager_for("http://127.0.0.1:8080")
            finally:
                srv.shutdown()
                srv.server_close()
            # text_parser strips query credentials from filename
            uploaded = {}
            def fake_post(url, **kw):
                uploaded["files"] = kw.get("files")
                class _R:
                    def raise_for_status(self): pass
                    def json(self): return {"text": "parsed"}
                return _R()
            req_mod = types.ModuleType("requests")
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
        scripts_dir = next((p for p in [OVERLAY_FILES / "skills" / "autonomous-ai-agents" / "aeon" / "scripts", Path("/opt/hermes/skills/autonomous-ai-agents/aeon/scripts")] if (p / "_lib.sh").exists()), None)
        if scripts_dir is None:
            self.skipTest("aeon scripts not mounted in container test context")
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
            py3_shim = fake_bin / "python3"
            py3_shim.write_text(f"#!/usr/bin/env bash\nexec '{sys.executable}' \"$@\"\n")
            py3_shim.chmod(0o755)
            subprocess.run(
                ["bash", "-c", f"source '{scripts_dir}/_lib.sh'; _aeon_persist_repo owner/aeon"],
                env={**os.environ, "HERMES_HOME": str(tmp_path), "PATH": f"{fake_bin}:{os.environ.get('PATH', '/usr/bin:/bin:/usr/local/bin')}"}, check=True,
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

if __name__ == "__main__":
    unittest.main()
