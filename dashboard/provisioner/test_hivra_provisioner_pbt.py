"""Deterministic property-based tests for hivra-wake-proxy.py and hivra-agent-trace.py.

Uses only Python stdlib (unittest + seeded random.Random) with zero external pip
dependencies. Tests arbitrary byte-chunk splits, malformed HTTP heads/frames,
ticket/replay invariants, and adversarial transcript parsing without secret leaks.
"""
import collections
import importlib.util
import json
from pathlib import Path
import random
import unittest

HERE = Path(__file__).resolve().parent


def _load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


proxy = _load_module("hivra_wake_proxy_pbt", "hivra-wake-proxy.py")
trace = _load_module("hivra_agent_trace_pbt", "hivra-agent-trace.py")

proxy.log = lambda event, **fields: None


class _ChunkedByteStream:
    """File-like byte stream that returns deterministic seeded random chunk sizes."""

    def __init__(self, data: bytes, rng: random.Random, max_chunk: int):
        self._data = data
        self._pos = 0
        self._rng = rng
        self._max_chunk = max(1, max_chunk)

    def seek(self, offset: int):
        self._pos = offset

    def read(self, size: int = -1) -> bytes:
        if self._pos >= len(self._data):
            return b""
        cap = self._max_chunk if size < 0 else min(size, self._max_chunk)
        n = self._rng.randint(1, max(1, cap))
        out = self._data[self._pos : self._pos + n]
        self._pos += len(out)
        return out


class _WholeByteStream:
    """Reference stream that reads up to the requested size in one call."""

    def __init__(self, data: bytes):
        self._data = data
        self._pos = 0

    def seek(self, offset: int):
        self._pos = offset

    def read(self, size: int = -1) -> bytes:
        if self._pos >= len(self._data):
            return b""
        if size < 0:
            out = self._data[self._pos :]
        else:
            out = self._data[self._pos : self._pos + size]
        self._pos += len(out)
        return out


class WakeProxyPropertyTests(unittest.TestCase):
    def test_parse_request_head_never_raises_and_rejects_malformed_frames(self):
        rng = random.Random(20261204)
        alphabet = [b"\x00", b"\r", b"\n", b" ", b"\t", b":", b"/", b"*", b"A", b"z", b"0", b"-", b"\xff"]
        for _ in range(400):
            length = rng.randint(0, 120)
            raw = b"".join(rng.choice(alphabet) for _ in range(length))
            res = proxy.parse_request_head(raw)
            if b"\x00" in raw or not raw.endswith(b"\r\n\r\n"):
                self.assertIsNone(res, f"malformed head accepted: {raw!r}")

    def test_rebuild_head_strips_internal_headers_and_roundtrips(self):
        rng = random.Random(20261205)
        methods = ["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS"]
        paths = ["/", "/healthz", "/api/v1/chat?x=1", "/__hivra/wake", "/a%20b"]
        extra_header_names = [
            "X-Custom",
            "User-Agent",
            "Accept",
            "X-Hivra-Wake",
            "Keep-Alive",
            "Proxy-Connection",
        ]

        for i in range(200):
            method = rng.choice(methods)
            target = "*" if (method == "OPTIONS" and rng.random() < 0.3) else rng.choice(paths)
            version = rng.choice(["HTTP/1.1", "HTTP/1.0"])
            is_upgrade = rng.random() < 0.3
            lines = [f"{method} {target} {version}", f"Host: agent-{i % 5}.example.test"]
            if is_upgrade:
                lines.append("Connection: Upgrade")
                lines.append("Upgrade: websocket")
            else:
                lines.append("Connection: keep-alive")
            for _ in range(rng.randint(0, 6)):
                name = rng.choice(extra_header_names)
                val = f"val-{rng.randint(0, 9999)}"
                lines.append(f"{name}: {val}")
            raw = ("\r\n".join(lines) + "\r\n\r\n").encode("latin-1")

            req = proxy.parse_request_head(raw)
            self.assertIsNotNone(req, f"valid head rejected: {raw!r}")
            rebuilt = proxy.rebuild_head(req)
            self.assertTrue(rebuilt.endswith(b"\r\n\r\n"))

            reparsed = proxy.parse_request_head(rebuilt)
            self.assertIsNotNone(reparsed, f"rebuilt head failed to reparse: {rebuilt!r}")
            self.assertEqual(reparsed.method, method)
            self.assertEqual(reparsed.target, target)
            self.assertEqual(reparsed.version, version)

            rebuilt_names = [name for name, _ in reparsed.headers]
            self.assertNotIn("x-hivra-wake", rebuilt_names)
            if not req.is_upgrade:
                self.assertIn(("connection", "close"), reparsed.headers)
                self.assertNotIn("keep-alive", rebuilt_names)
                self.assertNotIn("proxy-connection", rebuilt_names)

    def test_parse_and_close_response_head_fuzz(self):
        rng = random.Random(20261206)
        for _ in range(300):
            raw = bytes(rng.getrandbits(8) for _ in range(rng.randint(0, 96)))
            status, ctype = proxy.parse_response_head(raw)
            if status is not None:
                self.assertIsInstance(status, int)
            self.assertIsInstance(ctype, str)
            closed = proxy.close_response_head(raw)
            self.assertIsInstance(closed, bytes)

        for code in (200, 204, 302, 404, 502, 503):
            head = (
                f"HTTP/1.1 {code} Reason\r\n"
                "Content-Type: text/html; charset=utf-8\r\n"
                "Connection: keep-alive\r\n"
                "Keep-Alive: timeout=5\r\n"
                "Proxy-Connection: keep-alive\r\n"
                "X-Test: ok\r\n\r\n"
            ).encode("latin-1")
            closed = proxy.close_response_head(head)
            self.assertTrue(closed.endswith(b"\r\n\r\n"))
            self.assertIn(b"Connection: close\r\n\r\n", closed)
            self.assertNotIn(b"Keep-Alive:", closed)
            self.assertNotIn(b"Proxy-Connection:", closed)
            status, ctype = proxy.parse_response_head(closed)
            self.assertEqual(status, code)
            self.assertEqual(ctype, "text/html; charset=utf-8")

    def test_ticket_integrity_and_replay_set_bounds(self):
        rng = random.Random(20261207)
        key_hex = "ab" * 32
        other_key_hex = "cd" * 32
        now = 1_800_000_000

        for i in range(150):
            vmid = rng.randint(100, 99999)
            delta = rng.randint(0, proxy.TICKET_MAX_AHEAD)
            exp = now + delta
            nonce = f"n{i:04x}{rng.getrandbits(48):012x}"
            ticket = proxy.mint_ticket(key_hex, vmid, exp, nonce)

            ok, reason, got_nonce, got_exp = proxy.check_ticket(ticket, key_hex, vmid, now)
            self.assertTrue(ok)
            self.assertEqual(reason, "ok")
            self.assertEqual(got_nonce, nonce)
            self.assertEqual(got_exp, exp)

            # Wrong key or wrong vmid must fail with bad_mac
            ok_key, reason_key, _, _ = proxy.check_ticket(ticket, other_key_hex, vmid, now)
            self.assertFalse(ok_key)
            self.assertEqual(reason_key, "bad_mac")

            ok_vm, reason_vm, _, _ = proxy.check_ticket(ticket, key_hex, vmid + 1, now)
            self.assertFalse(ok_vm)
            self.assertEqual(reason_vm, "bad_mac")

            # Single-char flip in MAC must fail
            flipped = ticket[:-1] + ("0" if ticket[-1] != "0" else "1")
            ok_flip, reason_flip, _, _ = proxy.check_ticket(flipped, key_hex, vmid, now)
            self.assertFalse(ok_flip)
            self.assertEqual(reason_flip, "bad_mac")

            # Expired ticket must fail
            ok_exp, reason_exp, _, _ = proxy.check_ticket(ticket, key_hex, vmid, exp + 1)
            self.assertFalse(ok_exp)
            self.assertEqual(reason_exp, "expired")

        # ReplaySet: idempotent rejection + strict capacity bound
        limit = 16
        replay = proxy.ReplaySet(limit=limit)
        for i in range(limit):
            nonce = f"nonce_{i:04d}"
            self.assertEqual(replay.claim(101, nonce, now + 60, now), "ok")
            self.assertEqual(replay.claim(101, nonce, now + 60, now), "replayed")
            self.assertLessEqual(len(replay.seen), limit)
        # Capacity full until expiry
        self.assertEqual(replay.claim(101, "overflow_nonce", now + 60, now), "replay_full")
        self.assertLessEqual(len(replay.seen), limit)
        # After expiry, pruned and new claim succeeds
        future = now + max(60, proxy.REPLAY_WINDOW) + 10
        self.assertEqual(replay.claim(101, "post_expiry_nonce", future + 60, future), "ok")
        self.assertLessEqual(len(replay.seen), limit)


class AgentTracePropertyTests(unittest.TestCase):
    def test_iter_lines_chunk_split_invariance_across_max_line_and_envelope(self):
        rng = random.Random(20261208)
        orig_chunk = trace.CHUNK
        orig_max_line = trace.MAX_LINE
        orig_envelope = trace.ENVELOPE
        try:
            # Shrink constants for fast, exhaustive boundary coverage across MAX_LINE and ENVELOPE
            trace.CHUNK = 32
            trace.MAX_LINE = 64
            trace.ENVELOPE = 16

            for _ in range(120):
                line_count = rng.randint(1, 10)
                lines = []
                for _ in range(line_count):
                    kind = rng.choice(["empty", "short", "at_max", "over_max", "huge"])
                    if kind == "empty":
                        body = b""
                    elif kind == "short":
                        body = bytes(rng.randint(65, 90) for _ in range(rng.randint(1, 30)))
                    elif kind == "at_max":
                        body = bytes(rng.randint(65, 90) for _ in range(trace.MAX_LINE))
                    elif kind == "over_max":
                        body = bytes(rng.randint(65, 90) for _ in range(trace.MAX_LINE + 1))
                    else:
                        body = bytes(rng.randint(65, 90) for _ in range(rng.randint(80, 220)))
                    lines.append(body)

                has_trailing_partial = rng.random() < 0.5
                trailing = b"incomplete-tail-no-newline" if has_trailing_partial else b""
                payload = b"".join(line + b"\n" for line in lines) + trailing

                # Choose an offset aligned to line 0 or a subsequent line start
                offsets = [0]
                pos = 0
                for line in lines[:-1]:
                    pos += len(line) + 1
                    offsets.append(pos)
                start_offset = rng.choice(offsets)

                ref = list(trace.iter_lines(_WholeByteStream(payload), start_offset))
                for max_chunk in (1, 2, 7, 19, 64):
                    chunked = list(
                        trace.iter_lines(_ChunkedByteStream(payload, rng, max_chunk=max_chunk), start_offset)
                    )
                    self.assertEqual(
                        chunked,
                        ref,
                        f"chunk split divergence at max_chunk={max_chunk}, offset={start_offset}",
                    )

                # Verify envelope invariants on oversized lines and non-emission of trailing partial
                expected_lines = lines[offsets.index(start_offset) :]
                self.assertEqual(len(ref), len(expected_lines))
                for (st, en, line_val, env), orig in zip(ref, expected_lines):
                    self.assertEqual(en - st, len(orig) + 1)
                    if len(orig) > trace.MAX_LINE:
                        self.assertIsNone(line_val)
                        self.assertEqual(env, (orig[: trace.ENVELOPE], orig[-trace.ENVELOPE :]))
                    else:
                        self.assertEqual(line_val, orig)
                        self.assertIsNone(env)
        finally:
            trace.CHUNK = orig_chunk
            trace.MAX_LINE = orig_max_line
            trace.ENVELOPE = orig_envelope

    def test_parsers_never_raise_or_leak_secrets_on_adversarial_records(self):
        rng = random.Random(20261209)
        secret = "TOP_SECRET_CANARY_9f8e7d6c"
        ctx = trace.Context("/tmp/fake.jsonl", None, collections.Counter())

        # Fuzz time_ns across adversarial types
        for val in (
            None,
            "",
            0,
            -1,
            10**20,
            float("nan"),
            float("inf"),
            "not-a-timestamp",
            "2026-09-20T20:00:00Z",
            "2026-09-20T20:00:00.123456+00:00",
            {"nested": secret},
            [secret],
        ):
            res = trace.time_ns(val)
            self.assertTrue(res is None or isinstance(res, int))

        codex_types = ["session_meta", "event_msg", "response_item", "unknown", None, 123]
        codex_subs = [
            "task_started",
            "task_complete",
            "turn_aborted",
            "item_completed",
            "function_call",
            "function_call_output",
            "custom_tool_call",
            "custom_tool_call_output",
            "web_search_call",
            secret,
            None,
        ]
        p_codex = {}
        emitted = []
        for i in range(250):
            rec = {
                "type": rng.choice(codex_types),
                "timestamp": rng.choice(["2026-09-20T20:00:00.000Z", 1789934400 + i, "bad", None]),
                "ordinal": rng.choice([i, -1, "bad", None]),
                "payload": rng.choice(
                    [
                        {
                            "type": rng.choice(codex_subs),
                            "session_id": rng.choice(["sess-1", "", None, 42]),
                            "turn_id": rng.choice([f"turn-{i % 4}", None, 7]),
                            "call_id": rng.choice([f"call-{i % 5}", None]),
                            "name": rng.choice(["shell", "read_file", None]),
                            "arguments": f'{{"cmd": "echo {secret}"}}',
                            "output": f"stdout: {secret}",
                            "message": f"prompt: {secret}",
                        },
                        None,
                        "not-a-dict",
                    ]
                ),
            }
            out = trace.parse_codex(rec, p_codex, ctx)
            self.assertIsInstance(out, list)
            emitted.extend(out)

        p_claude = {}
        claude_types = ["user", "assistant", "system", "progress", None]
        for i in range(250):
            rec = {
                "type": rng.choice(claude_types),
                "subtype": rng.choice(["turn_duration", None, "other"]),
                "durationMs": rng.choice([120, -5, 10**12, "bad", None]),
                "sessionId": rng.choice(["claude-sess-1", "", None]),
                "uuid": f"u-{i}",
                "promptId": f"p-{i % 4}",
                "timestamp": rng.choice(["2026-09-20T20:05:00.000Z", None, "bad"]),
                "isSidechain": rng.choice([True, False, None]),
                "message": rng.choice(
                    [
                        {
                            "id": f"msg-{i % 3}",
                            "role": rng.choice(["user", "assistant"]),
                            "content": [
                                {"type": "text", "text": f"hello {secret}"},
                                {
                                    "type": "tool_use",
                                    "id": f"tu-{i % 5}",
                                    "name": "Bash",
                                    "input": {"command": f"cat {secret}"},
                                },
                                {
                                    "type": "tool_result",
                                    "tool_use_id": f"tu-{i % 5}",
                                    "is_error": rng.choice([True, False]),
                                    "content": f"result: {secret}",
                                },
                            ],
                        },
                        None,
                        "bad",
                    ]
                ),
            }
            out = trace.parse_claude(rec, p_claude, ctx)
            self.assertIsInstance(out, list)
            emitted.extend(out)

        if emitted:
            serialized = trace.otlp_body(emitted)
            self.assertIsInstance(serialized, bytes)
            self.assertNotIn(secret.encode("utf-8"), serialized, "SECRET leaked into OTLP payload!")


import os
import tempfile


class Wave11ProvisionerRegressionTests(unittest.TestCase):
    def test_wave11_shell_hardening_invariants(self):
        prov = Path(__file__).resolve().parent
        box = (prov / "provision-claude-code-box.sh").read_text(encoding="utf-8")
        self.assertIn("websockify --web /usr/share/novnc 127.0.0.1:6080 127.0.0.1:5900", box)
        self.assertIn("Environment=HOSTNAME=127.0.0.1", box)
        self.assertIn("npm run start -- -H 127.0.0.1 -p ${AEON_PORT}", box)

        guest_upd = (prov / "hivra-guest-runtime-update.sh").read_text(encoding="utf-8")
        self.assertIn("/var/lib/hivra/runtime-update/work.XXXXXX", guest_upd)
        self.assertNotIn("/opt/bux/.hivra-runtime-update", guest_upd)

        app_upd = (prov / "hivra-agent-app-update.sh").read_text(encoding="utf-8")
        self.assertIn('npm_config_prefix="$AGENT_HOME/.npm-global"', app_upd)
        self.assertIn("sort_keys=True", app_upd)
        self.assertIn("IFS=$'\\x1f' read", app_upd)

        prep = (prov / "prepare-proxmox-host.sh").read_text(encoding="utf-8")
        self.assertIn("systemctl restart hivra-network.service", prep)

        start_sh = (prov / "hivra-start-on-host.sh").read_text(encoding="utf-8")
        self.assertLess(start_sh.index('[[ "$VMID" =~ ^[0-9]+$ ]]'), start_sh.index("$((VMID - 1000))"))
        self.assertNotIn("/tmp/cf.log", start_sh)

        upd_sh = (prov / "hivra-update-guest-runtime.sh").read_text(encoding="utf-8")
        self.assertLess(upd_sh.index('[[ "$VMID" =~ ^[0-9]+$ ]]'), upd_sh.index('mktemp "/tmp/hivra-runtime-'))

    def test_wave11_catalog_zip_bomb_rejected(self):
        import io as _io, zipfile as _zipfile
        prov = Path(__file__).resolve().parent
        spec = importlib.util.spec_from_file_location("hivra_catalog_app_w11", prov / "hivra-catalog-app.py")
        cat = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cat)
        buf = _io.BytesIO()
        with _zipfile.ZipFile(buf, "w", compression=_zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("mybin", b"A" * 2048)
        with tempfile.TemporaryDirectory() as tmp:
            orig_max = cat.MAX_ARCHIVE_BYTES
            cat.MAX_ARCHIVE_BYTES = 1024
            try:
                with self.assertRaises(cat.CatalogAppError):
                    cat._safe_extract_binary(buf.getvalue(), "rel.zip", Path(tmp), ["mybin"], os.getuid(), os.getgid())
            finally:
                cat.MAX_ARCHIVE_BYTES = orig_max

if __name__ == "__main__":
    unittest.main()
