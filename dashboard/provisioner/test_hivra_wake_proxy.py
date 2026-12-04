"""Tests for the host wake proxy (hivra-wake-proxy.py).

Everything runs in a temporary tree: a fake QMP socket and guest agent, a
fake guest web server on loopback, temporary route, state and lock folders.
Nothing here names a real host, address or key; ticket keys are made at run
time.
"""
import asyncio
import importlib.util
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
import fcntl
import unittest
from http.client import HTTPConnection

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "hivra-wake-proxy.py"
spec = importlib.util.spec_from_file_location("hivra_wake_proxy", SCRIPT)
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)

LOGS = []
proxy.log = lambda event, **fields: LOGS.append(json.dumps(dict(fields, event=event)))

VMID = 1234
OTHER_VMID = 1235
TAG = "hivra-binding-test"
HOSTNAME = "agent-one.example.test"
OTHER_HOSTNAME = "agent-two.example.test"


class FakeQemu(object):
    """QMP on <qemu_dir>/<vmid>.qmp and a guest agent on <vmid>.qga, one thread each."""

    def __init__(self, qemu_dir, vmid, status="running"):
        self.status = status
        self.conts = 0
        self.connections = 0
        self.guest_commands = []
        self.lock = threading.Lock()
        self.qmp_path = os.path.join(qemu_dir, "%d.qmp" % vmid)
        self.qga_path = os.path.join(qemu_dir, "%d.qga" % vmid)
        self.pid_path = os.path.join(qemu_dir, "%d.pid" % vmid)
        with open(self.pid_path, "w") as handle:
            handle.write("%d\n" % os.getpid())
        self.socks = []
        for path, serve in ((self.qmp_path, self.serve_qmp), (self.qga_path, self.serve_qga)):
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.bind(path)
            sock.listen(64)
            self.socks.append(sock)
            threading.Thread(target=self.accept, args=(sock, serve), daemon=True).start()

    def close(self):
        for sock in self.socks:
            sock.close()

    def accept(self, sock, serve):
        while True:
            try:
                conn, _ = sock.accept()
            except OSError:
                return
            threading.Thread(target=serve, args=(conn,), daemon=True).start()

    @staticmethod
    def lines(conn):
        buf = b""
        while True:
            chunk = conn.recv(65536)
            if not chunk:
                return
            buf += chunk
            while b"\n" in buf:
                line, _, buf = buf.partition(b"\n")
                if line.strip():
                    yield json.loads(line)

    def serve_qmp(self, conn):
        with conn:
            with self.lock:
                self.connections += 1
            conn.sendall(b'{"QMP": {"version": {}, "capabilities": []}}\n')
            for msg in self.lines(conn):
                command, ident = msg.get("execute"), msg.get("id")
                with self.lock:
                    if command == "cont":
                        self.conts += 1
                        self.status = "running"
                    elif command == "stop":
                        self.status = "paused"
                    ret = {"status": self.status, "running": self.status == "running"} if command == "query-status" else {}
                # an async event first, which the client must skip
                conn.sendall(b'{"event": "RESUME", "timestamp": {}}\n' if command == "cont" else b"")
                conn.sendall((json.dumps({"return": ret, "id": ident}) + "\n").encode())

    def serve_qga(self, conn):
        with conn:
            for msg in self.lines(conn):
                command = msg.get("execute")
                if command == "guest-sync-delimited":
                    conn.sendall(b"\xff" + (json.dumps({"return": msg["arguments"]["id"]}) + "\n").encode())
                elif command == "guest-exec":
                    with self.lock:
                        self.guest_commands.append(msg["arguments"]["arg"][-1])
                    conn.sendall(b'{"return": {"pid": 42}}\n')
                elif command == "guest-exec-status":
                    conn.sendall(b'{"return": {"exited": true, "exitcode": 0}}\n')


class FakeGuest(object):
    """The guest forwarder on loopback: /healthz, /echo (returns the head it got), /sse, /ws, /slow."""

    def __init__(self, loop):
        self.loop = loop
        self.heads = []
        self.healthy = True
        self.release = None
        self.server = asyncio.run_coroutine_threadsafe(self.start(), loop).result(5)
        self.port = self.server.sockets[0].getsockname()[1]

    async def start(self):
        self.release = asyncio.Event()
        return await asyncio.start_server(self.handle, "127.0.0.1", 0)

    def close(self):
        async def stop():
            self.server.close()
        asyncio.run_coroutine_threadsafe(stop(), self.loop).result(5)

    async def handle(self, reader, writer):
        try:
            head = await reader.readuntil(b"\r\n\r\n")
            self.heads.append(head)
            path = head.split(b" ")[1]
            if path == b"/healthz":
                if self.healthy:
                    writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                else:
                    writer.write(b"HTTP/1.1 503 Nope\r\nContent-Length: 4\r\n\r\nnope")
            elif path == b"/echo":
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n" % len(head) + head)
            elif path == b"/chat-stream":
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\n"
                             b"Transfer-Encoding: chunked\r\nConnection: keep-alive\r\n"
                             b"Keep-Alive: timeout=5\r\n\r\n3\r\n{}\n\r\n0\r\n\r\n")
            elif path == b"/sse":
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: one\n\n")
                await writer.drain()
                await self.release.wait()
                writer.write(b"data: two\n\n")
            elif path == b"/ws":
                writer.write(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
                await writer.drain()
                while True:
                    data = await reader.read(1024)
                    if not data:
                        break
                    writer.write(b"echo:" + data)
                    await writer.drain()
            elif path == b"/auth/bootstrap":
                length = 0
                for line in head.split(b"\r\n"):
                    if line.lower().startswith(b"content-length:"):
                        length = int(line.split(b":", 1)[1])
                body = await reader.readexactly(length)
                writer.write(b"HTTP/1.1 303 See Other\r\nLocation: /\r\nContent-Length: %d\r\n\r\n" % len(body) + body)
            elif path == b"/slow":
                await asyncio.sleep(0.6)
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nslow")
            else:
                writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
            await writer.drain()
        except (OSError, asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            writer.close()


class Harness(object):
    def __init__(self, **overrides):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        dirs = {}
        for name in ("routes", "run", "fwd", "state", "qemu", "pve", "lock"):
            (root / name).mkdir()
            dirs[name] = str(root / name)
        self.dirs = dirs
        options = dict(routes_dir=dirs["routes"], run_dir=dirs["run"], fwd_dir=dirs["fwd"], state_dir=dirs["state"],
                       qemu_dir=dirs["qemu"], pve_dir=dirs["pve"], lock_dir=dirs["lock"],
                       listen=[("127.0.0.1", 0)], root_uids=(os.geteuid(),), forwarder_uid=None,
                       forwarder_user="hivra-no-such-user", allow_loopback_guests=True, head_timeout=1.0)
        options.update(overrides)
        self.cfg = proxy.Config(**options)
        self.loop = asyncio.new_event_loop()
        self.thread = threading.Thread(target=self.loop.run_forever, daemon=True)
        self.thread.start()
        self.guest = FakeGuest(self.loop)
        self.qemu = {}
        self.keys = {}
        self.helper = None
        self.forwarder = None

    def add_vm(self, vmid, hostname, status="running", tag=TAG, conf_tag=TAG):
        self.qemu[vmid] = FakeQemu(self.dirs["qemu"], vmid, status)
        self.keys[vmid] = secrets.token_hex(32)
        with open(os.path.join(self.dirs["pve"], "%d.conf" % vmid), "w") as handle:
            handle.write("name: test\ntags: other;%s\n\n[snap]\ntags: %s\n" % (conf_tag, "snapshot-only"))
        route = {"version": 1, "vmid": vmid, "hostname": hostname, "binding_tag": tag, "guest_ip": "127.0.0.1",
                 "guest_port": self.guest.port, "ticket_key": self.keys[vmid], "generation": 1,
                 "bearer_sha256": "0" * 64, "guest_mac": "02:00:00:00:00:01"}
        with open(os.path.join(self.dirs["routes"], "%d.json" % vmid), "w") as handle:
            json.dump(route, handle)

    def nap(self, vmid, pid=None):
        self.qemu[vmid].status = "paused"
        with open(self.cfg.marker_path(vmid), "w") as handle:
            handle.write("%d\n" % (os.getpid() if pid is None else pid))

    def run(self, coro, timeout=20):
        return asyncio.run_coroutine_threadsafe(coro, self.loop).result(timeout)

    def start(self):
        self.helper = proxy.Helper(self.cfg)
        self.forwarder = proxy.Forwarder(self.cfg)
        self.run(self.forwarder.start())
        self.run(self.helper.start())
        self.port = self.forwarder.bound[0][1]

    def restart_helper(self):
        self.run(self.helper.stop())
        self.helper = proxy.Helper(self.cfg)
        self.run(self.helper.start())

    def close(self):
        for service in (self.helper, self.forwarder):
            if service is not None:
                try:
                    self.run(service.stop())
                except Exception:
                    pass
        for qemu in self.qemu.values():
            qemu.close()
        self.guest.close()
        self.loop.call_soon_threadsafe(self.loop.stop)
        self.thread.join(5)
        self.loop.close()
        self.tmp.cleanup()

    def ctl(self, request, path=None, timeout=10):
        return self.run(proxy.unix_request(path or self.cfg.ctl_path, request, timeout), timeout + 5)

    def ticket(self, vmid, exp=None, nonce=None, key=None):
        return proxy.mint_ticket(key or self.keys[vmid], vmid, int(time.time()) + 60 if exp is None else exp,
                                 nonce or secrets.token_hex(12))

    def raw(self, data, timeout=10, read=True):
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=timeout)
        try:
            sock.sendall(data)
            if not read:
                return sock
            chunks = []
            while True:
                chunk = sock.recv(65536)
                if not chunk:
                    break
                chunks.append(chunk)
            return b"".join(chunks)
        finally:
            if read:
                sock.close()

    def get(self, path, host=HOSTNAME, extra=b"", method=b"GET"):
        return self.raw(method + b" " + path.encode() + b" HTTP/1.1\r\nHost: " + host.encode() + b"\r\n" + extra + b"\r\n")

    def wake(self, vmid=VMID, ticket=None, host=HOSTNAME):
        ticket = self.ticket(vmid) if ticket is None else ticket
        return self.get("/__hivra/wake", host=host, method=b"POST",
                        extra=b"X-Hivra-Wake: " + ticket.encode() + b"\r\nContent-Length: 0\r\n")


def status_of(response):
    return int(response.split(b" ", 2)[1])


def body_of(response):
    return response.partition(b"\r\n\r\n")[2]


class ProxyTestCase(unittest.TestCase):
    def setUp(self):
        self.h = Harness(**self.overrides())
        self.h.add_vm(VMID, HOSTNAME)
        self.h.start()

    def overrides(self):
        return {}

    def tearDown(self):
        self.h.close()


class RoutingTests(ProxyTestCase):
    def test_routes_by_host_header_and_strips_wake_header(self):
        response = self.h.get("/echo", host=HOSTNAME + ":443", extra=b"X-Hivra-Wake: v1.1.x.y\r\nCf-Ray: abc\r\n")
        self.assertEqual(status_of(response), 200)
        forwarded = body_of(response)
        self.assertNotIn(b"x-hivra-wake", forwarded.lower())
        self.assertIn(b"Cf-Ray: abc", forwarded)
        self.assertIn(b"Host: " + HOSTNAME.encode(), forwarded)

    def test_unknown_host_is_503_not_404(self):
        response = self.h.get("/echo", host="nobody.example.test")
        self.assertEqual(status_of(response), 503)
        self.assertEqual(self.h.guest.heads, [])

    def test_binding_mismatch_drops_route(self):
        self.h.add_vm(OTHER_VMID, OTHER_HOSTNAME, conf_tag="someone-else")
        answer = self.h.ctl({"cmd": "reload"})
        self.assertTrue(answer["ok"])
        self.assertEqual(answer["dropped"], 1)
        self.assertEqual(status_of(self.h.get("/echo", host=OTHER_HOSTNAME)), 503)
        self.assertEqual(status_of(self.h.get("/echo")), 200)

    def test_snapshot_tags_do_not_bind(self):
        self.assertEqual(proxy.conf_tags("tags: a;b\n[snap]\ntags: c\n"), ["a", "b"])

    def test_public_route_table_has_no_keys(self):
        text = Path(self.h.cfg.public_routes_path).read_text()
        self.assertIn(HOSTNAME, text)
        self.assertNotIn(self.h.keys[VMID], text)
        self.assertNotIn("ticket_key", text)
        self.assertNotIn(TAG, text)

    def test_keep_alive_request_gets_connection_close(self):
        response = self.h.get("/echo", extra=b"Connection: keep-alive\r\nKeep-Alive: timeout=5\r\n")
        forwarded = body_of(response)
        self.assertIn(b"Connection: close", forwarded)
        self.assertNotIn(b"keep-alive", forwarded.lower())

    def test_chunked_chat_response_does_not_advertise_origin_connection_reuse(self):
        connection = HTTPConnection("127.0.0.1", self.h.port, timeout=5)
        try:
            for _ in range(2):
                connection.request("POST", "/chat-stream", body=b"", headers={"Host": HOSTNAME})
                response = connection.getresponse()
                self.assertEqual(response.status, 200)
                self.assertEqual(response.getheader("Connection"), "close")
                self.assertIsNone(response.getheader("Keep-Alive"))
                self.assertTrue(response.will_close)
                self.assertEqual(response.read(), b"{}\n")
        finally:
            connection.close()
        self.assertEqual(len(self.h.guest.heads), 2)

    def test_internal_paths_are_never_forwarded(self):
        for path in ("/__hivra/other", "/__HIVRA/x", "/%5F%5Fhivra/wake2", "/__hivra"):
            self.assertEqual(status_of(self.h.get(path)), 404, path)
        self.assertEqual(status_of(self.h.get("/__hivra/wake")), 405)
        self.assertEqual(self.h.guest.heads, [])

    def test_websocket_upgrade_splices_both_ways(self):
        sock = self.h.raw(b"GET /ws HTTP/1.1\r\nHost: " + HOSTNAME.encode() +
                          b"\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n", read=False)
        try:
            head = b""
            while b"\r\n\r\n" not in head:
                head += sock.recv(4096)
            self.assertTrue(head.startswith(b"HTTP/1.1 101"))
            self.assertIn(b"Connection: Upgrade\r\n", head)
            sock.sendall(b"hello")
            self.assertEqual(sock.recv(4096), b"echo:hello")
            stats = self.h.ctl({"cmd": "stats", "vmid": VMID})
            self.assertEqual(stats["streams"], 1)
            self.assertFalse(self.h.ctl({"cmd": "drain", "vmid": VMID, "ms": 200})["ok"])
        finally:
            sock.close()
        self.assertIn(b"Upgrade: websocket", self.h.guest.heads[-1])

    def test_sse_streams_and_makes_drain_busy(self):
        sock = self.h.raw(b"GET /sse HTTP/1.1\r\nHost: " + HOSTNAME.encode() + b"\r\n\r\n", read=False)
        try:
            data = b""
            while b"data: one" not in data:
                data += sock.recv(4096)
            answer = self.h.ctl({"cmd": "drain", "vmid": VMID, "ms": 200})
            self.assertEqual(answer["error"], "busy")
            self.assertEqual(answer["streams"], 1)
            # A busy drain is undone at once: new requests still go through.
            self.assertEqual(status_of(self.h.get("/echo")), 200)
            self.h.loop.call_soon_threadsafe(self.h.guest.release.set)
            while b"data: two" not in data:
                data += sock.recv(4096)
        finally:
            sock.close()

    def test_header_limit(self):
        big = b"X-Pad: " + b"a" * (33 * 1024) + b"\r\n"
        self.assertEqual(status_of(self.h.get("/echo", extra=big)), 431)

    def test_slow_header_times_out(self):
        sock = self.h.raw(b"GET /echo HTTP/1.1\r\nHost: ", read=False)
        try:
            t0 = time.monotonic()
            data = sock.recv(4096)
            self.assertEqual(status_of(data), 408)
            self.assertLess(time.monotonic() - t0, 3)
        finally:
            sock.close()

    def test_malformed_requests(self):
        self.assertEqual(status_of(self.h.raw(b"GET /echo HTTP/1.1\r\n folded: x\r\nHost: a\r\n\r\n")), 400)
        self.assertEqual(status_of(self.h.raw(b"GET http://x/ HTTP/1.1\r\nHost: " + HOSTNAME.encode() + b"\r\n\r\n")), 400)
        self.assertEqual(status_of(self.h.raw(b"GET /echo HTTP/1.1\r\nHost: a\r\nHost: b\r\n\r\n")), 400)

    def test_unreachable_guest_is_503_within_a_second(self):
        self.h.guest.close()
        t0 = time.monotonic()
        self.assertEqual(status_of(self.h.get("/echo")), 503)
        self.assertLess(time.monotonic() - t0, 1.5)


class NapTests(ProxyTestCase):
    def test_napped_vm_gets_asleep_page_and_no_cont(self):
        self.h.nap(VMID)
        response = self.h.get("/echo", extra=b"Accept: text/html\r\n")
        self.assertEqual(status_of(response), 503)
        self.assertIn(b"Retry-After: 5", response)
        self.assertIn(b"text/html", response)
        self.assertEqual(self.h.qemu[VMID].conts, 0)
        self.assertEqual(self.h.guest.heads, [])

    def test_ticket_wake_resumes_and_checks_guest_health(self):
        self.h.nap(VMID)
        response = self.h.wake()
        self.assertEqual(status_of(response), 200, response)
        receipt = json.loads(body_of(response))
        self.assertEqual(receipt["vmid"], VMID)
        self.assertEqual(receipt["woke"], "nap")
        for field in ("ms", "cont_ms", "guest_ms"):
            self.assertIsInstance(receipt[field], int)
        self.assertEqual(self.h.qemu[VMID].conts, 1)
        self.assertFalse(os.path.exists(self.h.cfg.marker_path(VMID)))
        self.assertTrue(any(head.startswith(b"GET /healthz") for head in self.h.guest.heads))
        self.assertEqual(status_of(self.h.get("/echo")), 200)
        stats = self.h.ctl({"cmd": "stats", "vmid": VMID})
        self.assertEqual(stats["wakes"][-1]["from"], "ticket")
        self.assertIsNotNone(stats["last_authed_at"])
        # The background fixup sets the clock and drops :443, and never touches the guest tunnel.
        deadline = time.monotonic() + 5
        while not self.h.qemu[VMID].guest_commands and time.monotonic() < deadline:
            time.sleep(0.05)
        command = self.h.qemu[VMID].guest_commands[0]
        self.assertIn("date -s @", command)
        self.assertIn("ss -K", command)
        self.assertNotIn("hivra-cf-tunnel", command)

    def test_ticket_wake_of_awake_vm_is_already(self):
        response = self.h.wake()
        self.assertEqual(status_of(response), 200)
        self.assertEqual(json.loads(body_of(response))["woke"], "already")
        self.assertEqual(self.h.qemu[VMID].conts, 0)

    def test_unhealthy_guest_is_504(self):
        self.h.cfg.health_deadline = 0.3
        self.h.guest.healthy = False
        self.h.nap(VMID)
        self.assertEqual(status_of(self.h.wake()), 504)

    def test_bad_tickets_are_403_without_cont(self):
        self.h.nap(VMID)
        now = int(time.time())
        bad = [
            self.h.ticket(VMID, exp=now - 1),                     # expired
            self.h.ticket(VMID, exp=now + 600),                   # too far ahead
            self.h.ticket(VMID, key=secrets.token_hex(32)),        # wrong key
            "v1.%d.short.%s" % (now + 30, "0" * 64),               # malformed
        ]
        for ticket in bad:
            self.assertEqual(status_of(self.h.wake(ticket=ticket)), 403, ticket[:12])
        self.assertEqual(status_of(self.h.wake(ticket="")), 403)
        replay = self.h.ticket(VMID)
        self.assertEqual(status_of(self.h.wake(ticket=replay)), 200)
        self.h.nap(VMID)
        self.assertEqual(status_of(self.h.wake(ticket=replay)), 403)
        self.assertEqual(self.h.qemu[VMID].conts, 1)
        # Logs never carry a ticket or a key.
        joined = "\n".join(LOGS)
        self.assertNotIn(replay, joined)
        self.assertNotIn(self.h.keys[VMID], joined)
        self.assertIn("ticket_refused", joined)

    def test_bad_tickets_are_rate_limited(self):
        wrong = secrets.token_hex(32)
        codes = [status_of(self.h.wake(ticket=self.h.ticket(VMID, key=wrong))) for _ in range(proxy.BAD_TICKET_LIMIT + 2)]
        self.assertEqual(codes[:proxy.BAD_TICKET_LIMIT], [403] * proxy.BAD_TICKET_LIMIT)
        self.assertEqual(codes[-1], 429)

    def test_ticket_for_another_vm_is_refused(self):
        self.h.add_vm(OTHER_VMID, OTHER_HOSTNAME)
        self.h.ctl({"cmd": "reload"})
        self.h.nap(VMID)
        self.assertEqual(status_of(self.h.wake(ticket=self.h.ticket(OTHER_VMID), host=HOSTNAME)), 403)
        self.assertEqual(self.h.qemu[VMID].conts, 0)

    def test_paused_vm_without_marker_is_never_resumed(self):
        self.h.qemu[VMID].status = "paused"
        # A paused guest does not answer; the request is not held, it gets 503 inside a second.
        self.h.guest.close()
        t0 = time.monotonic()
        self.assertEqual(status_of(self.h.get("/echo")), 503)
        self.assertLess(time.monotonic() - t0, 1.5)
        response = self.h.wake()
        self.assertEqual(status_of(response), 503)
        self.assertEqual(json.loads(body_of(response))["error"], "not_napped")
        self.assertEqual(self.h.qemu[VMID].conts, 0)

    def test_stale_marker_with_wrong_pid_is_ignored(self):
        self.h.nap(VMID, pid=os.getpid() + 100000)
        self.assertFalse(self.h.ctl({"cmd": "status", "vmid": VMID})["napped"])
        response = self.h.wake()
        self.assertEqual(status_of(response), 503)
        self.assertEqual(self.h.qemu[VMID].conts, 0)
        self.assertFalse(os.path.exists(self.h.cfg.marker_path(VMID)))

    def test_fifty_parallel_wakes_one_cont(self):
        self.h.nap(VMID)
        results = []

        def one():
            results.append(status_of(self.h.wake()))

        threads = [threading.Thread(target=one) for _ in range(50)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(30)
        self.assertEqual(results, [200] * 50)
        self.assertEqual(self.h.qemu[VMID].conts, 1)

    def test_restart_keeps_markers(self):
        self.h.nap(VMID)
        self.h.restart_helper()
        self.assertTrue(self.h.ctl({"cmd": "status", "vmid": VMID})["napped"])
        self.assertEqual(status_of(self.h.wake()), 200)
        self.assertEqual(self.h.qemu[VMID].conts, 1)

    def test_wake_waits_on_vm_lock_and_loop_stays_live(self):
        self.h.cfg.vm_lock_wait = 8.0
        self.h.add_vm(OTHER_VMID, OTHER_HOSTNAME)
        self.h.ctl({"cmd": "reload"})
        self.h.nap(VMID)
        fd = os.open(os.path.join(self.h.dirs["lock"], "hivra-vm-%d.lock" % VMID), os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        result = []
        waker = threading.Thread(target=lambda: result.append(self.h.wake()))
        waker.start()
        worst = 0.0
        end = time.monotonic() + 5
        while time.monotonic() < end:
            t0 = time.monotonic()
            self.assertEqual(status_of(self.h.get("/echo", host=OTHER_HOSTNAME)), 200)
            worst = max(worst, time.monotonic() - t0)
            time.sleep(0.05)
        self.assertEqual(self.h.qemu[VMID].conts, 0)
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)
        waker.join(15)
        self.assertLess(worst, 0.5)
        self.assertEqual(status_of(result[0]), 200)
        self.assertEqual(self.h.qemu[VMID].conts, 1)

    def test_vm_lock_timeout_is_503_busy(self):
        self.h.cfg.vm_lock_wait = 0.3
        self.h.nap(VMID)
        fd = os.open(os.path.join(self.h.dirs["lock"], "hivra-vm-%d.lock" % VMID), os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            response = self.h.wake()
        finally:
            os.close(fd)
        self.assertEqual(status_of(response), 503)
        self.assertEqual(json.loads(body_of(response))["error"], "vm_busy")
        self.assertEqual(self.h.qemu[VMID].conts, 0)


class DrainTests(ProxyTestCase):
    def test_drain_rejects_new_requests_then_napped_and_undrain(self):
        answer = self.h.ctl({"cmd": "drain", "vmid": VMID, "ms": 500})
        self.assertTrue(answer["ok"])
        self.assertEqual(status_of(self.h.get("/echo")), 503)
        self.assertTrue(self.h.ctl({"cmd": "undrain", "vmid": VMID})["ok"])
        self.assertEqual(status_of(self.h.get("/echo")), 200)
        self.assertTrue(self.h.ctl({"cmd": "drain", "vmid": VMID, "ms": 500})["ok"])
        self.h.nap(VMID)
        self.assertTrue(self.h.ctl({"cmd": "napped", "vmid": VMID})["ok"])
        self.assertEqual(status_of(self.h.get("/echo")), 503)
        self.assertEqual(status_of(self.h.wake()), 200)
        self.assertEqual(status_of(self.h.get("/echo")), 200)

    def test_drain_waits_for_inflight_request(self):
        result = []
        slow = threading.Thread(target=lambda: result.append(self.h.get("/slow")))
        slow.start()
        time.sleep(0.2)
        t0 = time.monotonic()
        answer = self.h.ctl({"cmd": "drain", "vmid": VMID, "ms": 3000})
        self.assertTrue(answer["ok"])
        self.assertGreater(time.monotonic() - t0, 0.2)
        slow.join(5)
        self.assertEqual(status_of(result[0]), 200)

    def test_drain_timeout_is_busy_and_undone(self):
        slow = threading.Thread(target=lambda: self.h.get("/slow"))
        slow.start()
        time.sleep(0.2)
        answer = self.h.ctl({"cmd": "drain", "vmid": VMID, "ms": 50})
        self.assertEqual(answer["error"], "busy")
        slow.join(5)
        self.assertEqual(status_of(self.h.get("/echo")), 200)

    def test_unfinished_drain_expires(self):
        self.h.cfg.drain_lease = 0.3
        self.assertTrue(self.h.ctl({"cmd": "drain", "vmid": VMID, "ms": 100})["ok"])
        self.assertEqual(status_of(self.h.get("/echo")), 503)
        time.sleep(0.5)
        self.assertEqual(status_of(self.h.get("/echo")), 200)

    def test_health_and_stats_for_all(self):
        health = self.h.ctl({"cmd": "health"})
        self.assertTrue(health["ok"])
        self.assertTrue(health["forwarder"])
        self.h.get("/echo")
        stats = self.h.ctl({"cmd": "stats"})
        self.assertIsNotNone(stats["vms"][str(VMID)]["last_any_at"])

    def test_forwarder_down_means_drain_fails(self):
        self.h.run(self.h.forwarder.stop())
        answer = self.h.ctl({"cmd": "drain", "vmid": VMID, "ms": 100})
        self.assertEqual(answer["error"], "forwarder_down")
        self.h.forwarder = None


class PeerTests(unittest.TestCase):
    def test_stranger_is_refused(self):
        h = Harness(root_uids=(), forwarder_uid=os.geteuid() + 1)
        try:
            h.add_vm(VMID, HOSTNAME)
            h.start()
            self.assertEqual(h.ctl({"cmd": "health"}), {"ok": False, "error": "forbidden"})
            # The forwarder's socket only takes root, too.
            self.assertIsNone(h.ctl({"cmd": "stats"}, path=h.cfg.fwd_path, timeout=2))
        finally:
            h.close()

    def test_forwarder_role_is_limited(self):
        h = Harness(root_uids=(), forwarder_uid=os.geteuid())
        try:
            h.add_vm(VMID, HOSTNAME)
            h.start()
            self.assertTrue(h.ctl({"cmd": "health"})["ok"])
            for command in ("drain", "undrain", "napped", "stats", "reload"):
                self.assertEqual(h.ctl({"cmd": command, "vmid": VMID})["error"], "forbidden", command)
            # A forwarder wake needs a ticket.
            self.assertEqual(h.ctl({"cmd": "wake", "vmid": VMID})["error"], "ticket_malformed")
            self.assertTrue(h.ctl({"cmd": "wake", "vmid": VMID, "ticket": h.ticket(VMID)})["ok"])
        finally:
            h.close()


# A fixed signing vector, shared with src/lib/hivra/ingress/__tests__/host-credential.test.ts:
# both sides must sign a host call to Hivra byte for byte the same way.
VECTOR_MATERIAL = "0123456789abcdef" * 4
VECTOR_SIGNATURE = "6d5dd47b6da966cafc529097f666b90949ec3096e3fac30aa1872534dbaa65b5"


def expected_signature(material, path, host_id, generation, timestamp, nonce, body):
    """Hivra's check, written out independently of the proxy's sign_request."""
    import hashlib
    import hmac as hmac_module
    lines = ["hivra-ingress-host-request-v1", path, host_id, str(generation), str(timestamp), nonce,
             hashlib.sha256(body).hexdigest()]
    return hmac_module.new(bytes.fromhex(material), "\n".join(lines).encode(), hashlib.sha256).hexdigest()


class FakeHivra(object):
    """Hivra's two host routes on loopback: checks every signature and answers from a script of statuses."""

    def __init__(self, material, host_id="fixturehost", generation=2):
        import http.server
        self.material, self.host_id, self.generation = material, host_id, generation
        self.calls = []
        self.statuses = []
        self.answer = {"ok": True, "state": "waking", "action": "reconciled"}
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                headers = {key.lower(): value for key, value in self.headers.items()}
                good = headers.get("x-hivra-signature") == expected_signature(
                    outer.material, self.path, headers.get("x-hivra-host", ""), headers.get("x-hivra-generation", ""),
                    headers.get("x-hivra-timestamp", ""), headers.get("x-hivra-nonce", ""), body)
                outer.calls.append({"path": self.path, "headers": headers, "body": json.loads(body), "signed": good})
                status = outer.statuses.pop(0) if outer.statuses else 200
                if not good:
                    status = 401
                data = json.dumps(outer.answer if status == 200 else {"ok": False, "error": "nope"}).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.origin = "http://127.0.0.1:%d" % self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def wait_for(self, count, timeout=5.0):
        deadline = time.monotonic() + timeout
        while len(self.calls) < count and time.monotonic() < deadline:
            time.sleep(0.02)
        return self.calls


class HivraCallTests(ProxyTestCase):
    def overrides(self):
        self.cred_dir = tempfile.TemporaryDirectory()
        return {"allow_test_origin": True, "credential_path": os.path.join(self.cred_dir.name, "host-credential.json")}

    def setUp(self):
        ProxyTestCase.setUp(self)
        self.material = secrets.token_hex(32)
        self.hivra = FakeHivra(self.material)
        self.saved_backoff = proxy.REPORT_BACKOFF
        proxy.REPORT_BACKOFF = (0.01, 0.01)

    def tearDown(self):
        proxy.REPORT_BACKOFF = self.saved_backoff
        self.hivra.close()
        ProxyTestCase.tearDown(self)
        self.cred_dir.cleanup()

    def write_credential(self, **changes):
        doc = {"version": 1, "host_id": "fixturehost", "generation": 2, "credential": self.material,
               "origin": self.hivra.origin}
        doc.update(changes)
        with open(self.h.cfg.credential_path, "w") as handle:
            json.dump(doc, handle)

    def stop_vm(self, vmid=VMID):
        """The VM is not running at all (hibernated): no QMP socket."""
        qemu = self.h.qemu[vmid]
        qemu.close()
        for path in (qemu.qmp_path, qemu.qga_path):
            os.unlink(path)

    def test_nap_wake_is_reported_signed(self):
        self.write_credential()
        self.h.nap(VMID)
        self.assertEqual(status_of(self.h.wake()), 200)
        calls = self.hivra.wait_for(1)
        self.assertEqual(len(calls), 1)
        call = calls[0]
        self.assertEqual(call["path"], "/api/hivra/ingress/wake-report")
        self.assertTrue(call["signed"])
        self.assertEqual(call["headers"]["x-hivra-host"], "fixturehost")
        self.assertEqual(call["headers"]["x-hivra-generation"], "2")
        self.assertLessEqual(abs(int(call["headers"]["x-hivra-timestamp"]) - time.time()), 5)
        self.assertEqual(call["body"]["vmid"], VMID)
        self.assertEqual(call["body"]["woke"], "nap")
        self.assertEqual(call["body"]["from"], "ticket")
        # The credential never reaches a log line.
        self.assertFalse(any(self.material in line for line in LOGS))

    def test_no_credential_no_call_and_already_awake_not_reported(self):
        self.h.nap(VMID)
        self.assertEqual(status_of(self.h.wake()), 200)
        self.assertFalse(self.h.ctl({"cmd": "health"})["credential"])
        self.write_credential()
        self.assertTrue(self.h.ctl({"cmd": "health"})["credential"])
        # Already running: nothing was resumed, so there is nothing to report.
        self.assertEqual(json.loads(body_of(self.h.wake()))["woke"], "already")
        time.sleep(0.3)
        self.assertEqual(self.hivra.calls, [])

    def test_report_retries_server_errors_but_not_refusals(self):
        self.write_credential()
        self.hivra.statuses = [503, 502]
        self.h.nap(VMID)
        self.assertEqual(status_of(self.h.wake()), 200)
        self.assertEqual(len(self.hivra.wait_for(3)), 3)
        time.sleep(0.2)
        self.assertEqual(len(self.hivra.calls), 3)

        self.hivra.calls.clear()
        self.hivra.statuses = [409, 409, 409]
        self.h.nap(VMID)
        self.assertEqual(status_of(self.h.wake()), 200)
        self.hivra.wait_for(1)
        time.sleep(0.3)
        self.assertEqual(len(self.hivra.calls), 1)

    def test_a_revoked_or_wrong_credential_is_refused_by_hivra(self):
        self.write_credential(credential=secrets.token_hex(32))
        self.h.nap(VMID)
        self.assertEqual(status_of(self.h.wake()), 200)
        calls = self.hivra.wait_for(1)
        self.assertFalse(calls[0]["signed"])
        time.sleep(0.2)
        # A 401 is not retried.
        self.assertEqual(len(self.hivra.calls), 1)

    def test_ticket_for_a_vm_that_is_not_running_asks_hivra_to_wake_it(self):
        self.write_credential()
        self.stop_vm()
        response = self.h.wake()
        self.assertEqual(status_of(response), 503)
        self.assertIn(b"Retry-After: 5", response)
        self.assertEqual(json.loads(body_of(response))["error"], "waking")
        calls = self.hivra.wait_for(1)
        self.assertEqual(calls[0]["path"], "/api/hivra/ingress/wake-request")
        self.assertEqual(calls[0]["body"], {"vmid": VMID, "reason": "ticket"})
        self.assertTrue(calls[0]["signed"])

    def test_without_a_credential_a_stopped_vm_ticket_is_a_plain_503(self):
        self.stop_vm()
        response = self.h.wake()
        self.assertEqual(status_of(response), 503)
        self.assertEqual(json.loads(body_of(response))["error"], "qmp_socket_missing")
        self.assertEqual(self.hivra.calls, [])

    def test_a_bad_ticket_never_asks_hivra(self):
        self.write_credential()
        self.stop_vm()
        self.assertEqual(status_of(self.h.wake(ticket=self.h.ticket(VMID, key=secrets.token_hex(32)))), 403)
        time.sleep(0.2)
        self.assertEqual(self.hivra.calls, [])

    def test_request_command_is_throttled_per_vm(self):
        self.write_credential()
        answer = self.h.ctl({"cmd": "request", "vmid": VMID, "from": "doorbell"})
        self.assertEqual(answer, {"ok": True, "vmid": VMID, "state": "waking"})
        self.assertEqual(self.hivra.calls[0]["body"], {"vmid": VMID, "reason": "doorbell"})
        again = self.h.ctl({"cmd": "request", "vmid": VMID})
        self.assertTrue(again["throttled"])
        self.assertEqual(len(self.hivra.calls), 1)
        # An unknown reason from root is recorded as ctl.
        self.h.ctl({"cmd": "request", "vmid": OTHER_VMID, "from": "Nonsense!"})
        self.assertEqual(self.hivra.calls[1]["body"], {"vmid": OTHER_VMID, "reason": "ctl"})

    def test_request_without_credential_is_not_throttled(self):
        self.assertEqual(self.h.ctl({"cmd": "request", "vmid": VMID})["error"], "no_credential")
        self.write_credential()
        self.assertTrue(self.h.ctl({"cmd": "request", "vmid": VMID})["ok"])

    def test_forwarder_may_never_ask_hivra_for_a_wake_without_a_proof(self):
        # The internet-facing forwarder wakes only through `wake` with a ticket or owner proof.
        self.write_credential()
        for vmid in (VMID, OTHER_VMID):
            answer = self.h.run(self.h.helper.dispatch("forwarder", {"cmd": "request", "vmid": vmid}))
            self.assertEqual(answer, {"ok": False, "error": "forbidden"})
        self.assertEqual(self.hivra.calls, [])

    def test_forwarder_sends_only_signed_calls_to_hivra_paths(self):
        headers = {name: "x" for name in proxy.SIGNED_HEADERS}
        for url in (self.hivra.origin + "/elsewhere", "http://10.250.0.1/api/hivra/ingress/wake-report",
                    "https://example.test.evil/api/hivra/ingress/wake-report/x", None):
            answer = self.h.ctl({"cmd": "post", "url": url, "headers": headers, "body": "{}"}, path=self.h.cfg.fwd_path)
            self.assertEqual(answer["error"], "bad_call", url)
        extra = dict(headers, Cookie="a")
        answer = self.h.ctl({"cmd": "post", "url": self.hivra.origin + "/api/hivra/ingress/wake-report",
                             "headers": extra, "body": "{}"}, path=self.h.cfg.fwd_path)
        self.assertEqual(answer["error"], "bad_call")
        self.assertEqual(self.hivra.calls, [])

    def test_unreachable_guest_gets_a_waking_page_for_browsers_and_json_otherwise(self):
        self.h.guest.close()
        page = self.h.get("/", extra=b"Accept: text/html,*/*\r\n")
        self.assertEqual(status_of(page), 503)
        self.assertIn(b"Retry-After: 5", page)
        self.assertIn(b"http-equiv=\"refresh\"", page)
        self.assertIn(b"waking up", page)
        api = self.h.get("/api/thing", extra=b"Accept: application/json\r\n")
        self.assertEqual(status_of(api), 503)
        self.assertIn(b"Retry-After: 5", api)
        self.assertEqual(json.loads(body_of(api)), {"error": "unreachable"})


WAKE_URL = "https://dashboard.example.test/dashboard/agent/fixture"


def route_file(h, vmid):
    return os.path.join(h.dirs["routes"], "%d.json" % vmid)


def owner_secret_route(h, vmid=VMID, wake_url=WAKE_URL):
    """Give the route a bearer hash (of a secret made now) and a wake URL; returns the secret."""
    import hashlib
    secret = secrets.token_hex(32)
    with open(route_file(h, vmid)) as handle:
        route = json.load(handle)
    route["bearer_sha256"] = hashlib.sha256(secret.encode()).hexdigest()
    if wake_url is None:
        route.pop("wake_url", None)
    else:
        route["wake_url"] = wake_url
    with open(route_file(h, vmid), "w") as handle:
        json.dump(route, handle)
    assert h.ctl({"cmd": "reload"})["ok"]
    return secret


BACKGROUND = b"X-Hivra-Background: 1\r\n"


def bearer(secret):
    return b"Authorization: Bearer " + secret.encode() + b"\r\n"


def bootstrap_request(h, secret, host=HOSTNAME, accept=b"text/html"):
    body = b"token=" + secret.encode() + b"&destination=%2F"
    return h.raw(b"POST /auth/bootstrap HTTP/1.1\r\nHost: " + host.encode() +
                 b"\r\nAccept: " + accept + b"\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: " +
                 str(len(body)).encode() + b"\r\n\r\n" + body)


def wait_until(check, timeout=3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(0.02)
    return check()


class ClientWakeTests(ProxyTestCase):
    def setUp(self):
        ProxyTestCase.setUp(self)
        self.secret = owner_secret_route(self.h)

    def set_level(self, level):
        self.assertEqual(self.h.ctl({"cmd": "client-wake", "level": level}), {"ok": True, "client_wake": level})

    def cases(self):
        wrong = secrets.token_hex(32)
        return [
            # (name, request, wakes at ticket, wakes at auth)
            ("plain", lambda: self.h.get("/echo"), False, False),
            ("browser", lambda: self.h.get("/echo", extra=b"Accept: text/html\r\n"), False, False),
            ("forged cookie", lambda: self.h.get("/echo", extra=b"Cookie: __Host-hivra_auth=" + wrong.encode() + b"\r\n"),
             False, False),
            ("signature header", lambda: self.h.get("/hooks/github", method=b"POST", extra=(
                b"X-Hub-Signature-256: sha256=" + wrong.encode() + b"\r\nContent-Length: 0\r\n")), False, False),
            ("telegram header", lambda: self.h.get("/telegram", method=b"POST", extra=(
                b"X-Telegram-Bot-Api-Secret-Token: " + wrong.encode() + b"\r\nContent-Length: 0\r\n")), False, False),
            ("wrong bearer", lambda: self.h.get("/echo", extra=bearer(wrong)), False, False),
            ("basic scheme", lambda: self.h.get("/echo", extra=b"Authorization: Basic " + self.secret.encode() + b"\r\n"),
             False, False),
            ("two bearers", lambda: self.h.get("/echo", extra=bearer(self.secret) + bearer(wrong)), False, False),
            ("wrong bootstrap", lambda: bootstrap_request(self.h, wrong), False, False),
            ("bearer", lambda: self.h.get("/echo", extra=bearer(self.secret)), False, True),
            ("bootstrap", lambda: bootstrap_request(self.h, self.secret), False, True),
        ]

    def test_wake_rule_table_per_level(self):
        for level in proxy.CLIENT_WAKE_LEVELS:
            self.set_level(level)
            for name, send, at_ticket, at_auth in self.cases():
                wakes = at_auth if level == "auth" else at_ticket
                self.h.nap(VMID)
                qemu = self.h.qemu[VMID]
                before = qemu.conts
                response = send()
                label = "%s at %s" % (name, level)
                self.assertEqual(qemu.conts - before, 1 if wakes else 0, label)
                if wakes:
                    self.assertIn(status_of(response), (200, 303), label)
                    self.assertFalse(os.path.exists(self.h.cfg.marker_path(VMID)), label)
                else:
                    self.assertIn(status_of(response), (302, 303, 503), label)
                    self.assertEqual(qemu.status, "paused", label)
                # A bad proof is never let near the rate limit in this table.
                self.h.forwarder.bad_proofs.clear()
            os.unlink(self.h.cfg.marker_path(VMID)) if os.path.exists(self.h.cfg.marker_path(VMID)) else None
            self.h.qemu[VMID].status = "running"

    def test_bootstrap_body_reaches_the_guest_after_the_wake(self):
        self.set_level("auth")
        self.h.nap(VMID)
        response = bootstrap_request(self.h, self.secret)
        self.assertEqual(status_of(response), 303)
        self.assertEqual(body_of(response), b"token=" + self.secret.encode() + b"&destination=%2F")
        stats = self.h.ctl({"cmd": "stats", "vmid": VMID})
        self.assertEqual(stats["wakes"][-1]["from"], "bootstrap")
        self.assertIsNotNone(stats["last_authed_at"])

    def test_bearer_wake_is_recorded_and_moves_the_idle_signal(self):
        self.set_level("auth")
        self.h.nap(VMID)
        self.assertEqual(status_of(self.h.get("/echo", extra=bearer(self.secret))), 200)
        stats = self.h.ctl({"cmd": "stats", "vmid": VMID})
        self.assertEqual(stats["wakes"][-1]["from"], "bearer")
        self.assertEqual(stats["wakes"][-1]["woke"], "nap")
        self.assertIsNotNone(stats["last_authed_at"])

    def test_forged_proofs_never_move_the_idle_signal(self):
        wrong = secrets.token_hex(32)
        for level in proxy.CLIENT_WAKE_LEVELS:
            self.set_level(level)
            # Awake: everything is forwarded, nothing counts as the owner.
            self.assertEqual(status_of(self.h.get("/echo", extra=b"Cookie: __Host-hivra_auth=" + wrong.encode() + b"\r\n")), 200)
            self.assertEqual(status_of(self.h.get("/echo", extra=b"X-Hub-Signature-256: sha256=" + wrong.encode() + b"\r\n")), 200)
            self.assertEqual(status_of(self.h.get("/echo", extra=bearer(wrong))), 200)
            self.h.nap(VMID)
            self.h.get("/echo", extra=b"Cookie: __Host-hivra_auth=" + wrong.encode() + b"\r\n")
            self.h.get("/echo", extra=bearer(wrong))
            bootstrap_request(self.h, wrong)
            os.unlink(self.h.cfg.marker_path(VMID))
            self.h.qemu[VMID].status = "running"
            self.h.forwarder.bad_proofs.clear()
            self.h.forwarder.authed_at.clear()
        time.sleep(0.2)
        stats = self.h.ctl({"cmd": "stats", "vmid": VMID})
        self.assertIsNone(stats["last_authed_at"])
        self.assertEqual(stats["wakes"], [])
        self.assertIsNotNone(stats["last_any_at"])

    def test_owner_bearer_on_an_awake_vm_moves_the_idle_signal_at_most_every_refresh(self):
        self.assertEqual(status_of(self.h.get("/echo", extra=bearer(self.secret))), 200)
        self.assertTrue(wait_until(lambda: self.h.ctl({"cmd": "stats", "vmid": VMID})["last_authed_at"] is not None))
        first = self.h.ctl({"cmd": "stats", "vmid": VMID})["last_authed_at"]
        time.sleep(0.05)
        self.assertEqual(status_of(self.h.get("/echo", extra=bearer(self.secret))), 200)
        time.sleep(0.2)
        self.assertEqual(self.h.ctl({"cmd": "stats", "vmid": VMID})["last_authed_at"], first)

    def test_background_bearer_on_an_awake_vm_is_forwarded_but_never_moves_the_idle_signal(self):
        self.set_level("auth")
        for _ in range(3):
            self.assertEqual(status_of(self.h.get("/echo", extra=bearer(self.secret) + BACKGROUND)), 200)
        time.sleep(0.2)
        stats = self.h.ctl({"cmd": "stats", "vmid": VMID})
        self.assertIsNone(stats["last_authed_at"])
        self.assertIsNotNone(stats["last_any_at"])
        # The same bearer without the header still counts as the owner's use.
        self.assertEqual(status_of(self.h.get("/echo", extra=bearer(self.secret))), 200)
        self.assertTrue(wait_until(lambda: self.h.ctl({"cmd": "stats", "vmid": VMID})["last_authed_at"] is not None))

    def test_background_bearer_never_wakes_a_napped_vm(self):
        self.set_level("auth")
        self.h.nap(VMID)
        qemu = self.h.qemu[VMID]
        before = qemu.conts
        for extra in (BACKGROUND, b"x-hivra-background:  1 \r\n"):
            self.assertEqual(status_of(self.h.get("/echo", extra=bearer(self.secret) + extra)), 503)
        self.assertEqual(qemu.conts, before)
        self.assertEqual(qemu.status, "paused")
        self.assertTrue(os.path.exists(self.h.cfg.marker_path(VMID)))
        stats = self.h.ctl({"cmd": "stats", "vmid": VMID})
        self.assertEqual(stats["wakes"], [])
        self.assertIsNone(stats["last_authed_at"])
        # An ordinary owner bearer still wakes it and moves the idle signal.
        self.assertEqual(status_of(self.h.get("/echo", extra=bearer(self.secret))), 200)
        self.assertEqual(qemu.conts, before + 1)
        stats = self.h.ctl({"cmd": "stats", "vmid": VMID})
        self.assertEqual(stats["wakes"][-1]["from"], "bearer")
        self.assertIsNotNone(stats["last_authed_at"])

    def test_background_header_needs_the_exact_value(self):
        self.set_level("auth")
        self.h.nap(VMID)
        before = self.h.qemu[VMID].conts
        # Any other value is an ordinary request, so the owner bearer still wakes it.
        self.assertEqual(status_of(self.h.get("/echo", extra=bearer(self.secret) + b"X-Hivra-Background: 0\r\n")), 200)
        self.assertEqual(self.h.qemu[VMID].conts, before + 1)

    def test_browser_on_a_napped_vm_is_sent_to_the_wake_url(self):
        self.h.nap(VMID)
        response = self.h.get("/", extra=b"Accept: text/html,application/xhtml+xml\r\n")
        self.assertEqual(status_of(response), 302)
        self.assertIn(b"Location: " + WAKE_URL.encode() + b"\r\n", response)
        self.assertIn(b"Cache-Control: no-store", response)
        self.assertEqual(status_of(bootstrap_request(self.h, secrets.token_hex(32))), 303)
        api = self.h.get("/api/meta", extra=b"Accept: application/json\r\n")
        self.assertEqual(status_of(api), 503)
        self.assertEqual(json.loads(body_of(api))["error"], "asleep")
        self.assertEqual(self.h.qemu[VMID].conts, 0)

    def test_without_a_wake_url_a_browser_gets_the_asleep_page(self):
        owner_secret_route(self.h, wake_url=None)
        self.h.nap(VMID)
        response = self.h.get("/", extra=b"Accept: text/html\r\n")
        self.assertEqual(status_of(response), 503)
        self.assertIn(b"text/html", response)

    def test_public_route_table_carries_wake_url_but_no_bearer_hash(self):
        import hashlib
        text = Path(self.h.cfg.public_routes_path).read_text()
        self.assertIn(WAKE_URL, text)
        self.assertNotIn("bearer_sha256", text)
        self.assertNotIn(hashlib.sha256(self.secret.encode()).hexdigest(), text)

    def test_level_survives_a_helper_restart_and_bad_levels_are_refused(self):
        self.assertEqual(self.h.ctl({"cmd": "client-wake"}), {"ok": True, "client_wake": "ticket"})
        self.assertEqual(self.h.ctl({"cmd": "client-wake", "level": "cookie"})["error"], "bad_level")
        self.set_level("auth")
        self.h.restart_helper()
        self.assertEqual(self.h.ctl({"cmd": "health"})["client_wake"], "auth")
        with open(self.h.cfg.client_wake_file, "w") as handle:
            handle.write("{not json")
        self.h.restart_helper()
        self.assertEqual(self.h.ctl({"cmd": "client-wake"})["client_wake"], "ticket")

    def test_ctl_cli_sets_level_and_napped_disarm(self):
        self.assertEqual(proxy.ctl_main(["client-wake", "auth"], self.h.cfg), 0)
        self.assertEqual(self.h.helper.client_wake, "auth")
        self.assertEqual(proxy.ctl_main(["client-wake", "everything"], self.h.cfg), 2)
        self.h.nap(VMID)
        self.assertEqual(proxy.ctl_main(["napped", str(VMID), "server-disarm"], self.h.cfg), 0)
        self.assertTrue(proxy.disarm_required(self.h.cfg, VMID))
        self.assertEqual(proxy.ctl_main(["napped", str(VMID)], self.h.cfg), 0)
        self.assertFalse(proxy.disarm_required(self.h.cfg, VMID))
        self.assertEqual(proxy.ctl_main(["napped", str(VMID), "elsewhere"], self.h.cfg), 2)

    def test_a_vm_resumed_outside_the_wake_script_is_not_napped(self):
        # A manual resume, or a wake that could not remove the marker: QEMU runs, the marker still holds its pid.
        self.h.nap(VMID)
        self.assertTrue(self.h.ctl({"cmd": "status", "vmid": VMID})["napped"])
        self.h.qemu[VMID].status = "running"
        self.assertFalse(self.h.ctl({"cmd": "status", "vmid": VMID})["napped"])
        self.assertFalse(os.path.exists(self.h.cfg.marker_path(VMID)))
        self.assertEqual(status_of(self.h.get("/echo")), 200)

    def test_repeated_bad_proofs_stop_reaching_the_helper(self):
        self.set_level("auth")
        self.h.nap(VMID)
        junk = b"Cf-Connecting-Ip: 192.0.2.10\r\n"
        for _ in range(proxy.BAD_PROOF_LIMIT):
            self.h.get("/echo", extra=junk + bearer(secrets.token_hex(32)))
        limited = proxy.Request.__new__(proxy.Request)
        limited.headers = [("cf-connecting-ip", "192.0.2.10")]
        self.assertTrue(self.h.forwarder.proof_limited(VMID, limited))
        response = self.h.get("/echo", extra=junk + bearer(self.secret))
        self.assertEqual(status_of(response), 503)
        self.assertEqual(self.h.qemu[VMID].conts, 0)
        # Another client (the owner) is not locked out by someone else's junk: its proof still wakes the VM.
        owner = self.h.get("/echo", extra=b"Cf-Connecting-Ip: 198.51.100.7\r\n" + bearer(self.secret))
        self.assertNotEqual(status_of(owner), 503)
        self.assertEqual(self.h.qemu[VMID].conts, 1)
        self.h.nap(VMID)
        # Tickets have their own limit: the server still wakes it.
        self.assertEqual(status_of(self.h.wake()), 200)

    def test_route_without_a_bearer_hash_never_client_wakes(self):
        with open(route_file(self.h, VMID)) as handle:
            route = json.load(handle)
        route.pop("bearer_sha256")
        with open(route_file(self.h, VMID), "w") as handle:
            json.dump(route, handle)
        self.assertTrue(self.h.ctl({"cmd": "reload"})["ok"])
        self.set_level("auth")
        self.h.nap(VMID)
        self.assertEqual(status_of(self.h.get("/echo", extra=bearer(self.secret))), 503)
        self.assertEqual(self.h.qemu[VMID].conts, 0)

    def test_paused_vm_without_marker_is_not_resumed_by_a_client(self):
        self.set_level("auth")
        self.h.qemu[VMID].status = "paused"
        # A paused guest does not answer: no marker means no wake, and 503 inside a second.
        self.h.guest.close()
        t0 = time.monotonic()
        response = self.h.get("/echo", extra=bearer(self.secret))
        self.assertEqual(status_of(response), 503)
        self.assertLess(time.monotonic() - t0, 1.5)
        self.assertEqual(self.h.qemu[VMID].conts, 0)


class ClientWakeDisarmTests(HivraCallTests):
    def setUp(self):
        HivraCallTests.setUp(self)
        self.secret = owner_secret_route(self.h)
        self.assertTrue(self.h.ctl({"cmd": "client-wake", "level": "auth"})["ok"])

    def nap_armed(self):
        self.h.nap(VMID)
        self.assertTrue(self.h.ctl({"cmd": "napped", "vmid": VMID, "disarm": "server"})["ok"])

    def test_armed_nap_sends_client_wakes_to_hivra(self):
        self.write_credential()
        self.nap_armed()
        response = self.h.get("/echo", extra=bearer(self.secret) + b"Accept: text/html\r\n")
        self.assertEqual(status_of(response), 503)
        self.assertIn(b"Retry-After: 5", response)
        self.assertIn(b"waking up", response)
        self.assertEqual(self.h.qemu[VMID].conts, 0)
        calls = self.hivra.wait_for(1)
        self.assertEqual(calls[0]["path"], "/api/hivra/ingress/wake-request")
        self.assertEqual(calls[0]["body"], {"vmid": VMID, "reason": "client"})
        self.assertTrue(calls[0]["signed"])

    def test_owner_request_for_a_stopped_vm_asks_hivra_to_wake_it(self):
        self.write_credential()
        self.stop_vm()
        self.h.guest.close()
        response = self.h.get("/echo", extra=bearer(self.secret))
        self.assertEqual(status_of(response), 503)
        calls = self.hivra.wait_for(1)
        self.assertEqual(calls[0]["path"], "/api/hivra/ingress/wake-request")
        self.assertEqual(calls[0]["body"], {"vmid": VMID, "reason": "client"})

    def test_anonymous_request_for_a_stopped_vm_asks_nothing(self):
        self.write_credential()
        self.stop_vm()
        self.h.guest.close()
        self.assertEqual(status_of(self.h.get("/echo", extra=b"Cookie: __Host-hivra_auth=x\r\n")), 503)
        self.assertEqual(status_of(self.h.get("/echo", extra=bearer(secrets.token_hex(32)))), 503)
        time.sleep(0.3)
        self.assertEqual(self.hivra.calls, [])

    def test_armed_nap_without_a_credential_never_resumes_locally(self):
        self.nap_armed()
        response = self.h.get("/echo", extra=bearer(self.secret))
        self.assertEqual(status_of(response), 503)
        self.assertEqual(self.h.qemu[VMID].conts, 0)
        self.assertEqual(self.hivra.calls, [])

    def test_ticket_still_wakes_an_armed_nap_and_clears_it(self):
        self.nap_armed()
        self.assertEqual(status_of(self.h.wake()), 200)
        self.assertFalse(os.path.exists(self.h.cfg.disarm_path(VMID)))

    def test_disarm_from_an_earlier_qemu_is_ignored(self):
        self.h.nap(VMID)
        with open(self.h.cfg.disarm_path(VMID), "w") as handle:
            handle.write("%d\n" % (os.getpid() + 100000))
        self.assertFalse(proxy.disarm_required(self.h.cfg, VMID))
        self.assertEqual(status_of(self.h.get("/echo", extra=bearer(self.secret))), 200)
        self.assertEqual(self.h.qemu[VMID].conts, 1)

    def test_a_plain_napped_clears_an_earlier_disarm(self):
        self.nap_armed()
        self.assertTrue(self.h.ctl({"cmd": "napped", "vmid": VMID})["ok"])
        self.assertFalse(os.path.exists(self.h.cfg.disarm_path(VMID)))

    def test_disarm_needs_the_marker(self):
        answer = self.h.ctl({"cmd": "napped", "vmid": VMID, "disarm": "server"})
        self.assertEqual(answer["error"], "disarm_unwritable")
        self.assertEqual(self.h.ctl({"cmd": "napped", "vmid": VMID, "disarm": "maybe"})["error"], "bad_disarm")


class UnitTests(unittest.TestCase):
    def test_signing_vector_matches_hivra(self):
        credential = {"host_id": "fixturehost", "generation": 3, "credential": VECTOR_MATERIAL}
        body = b'{"from":"ticket","vmid":1234}'
        signature = proxy.sign_request(credential, "/api/hivra/ingress/wake-report", body, 1700000000, "nonce-0123456789ab")
        self.assertEqual(signature, VECTOR_SIGNATURE)
        self.assertEqual(signature, expected_signature(VECTOR_MATERIAL, "/api/hivra/ingress/wake-report", "fixturehost", 3,
                                                       1700000000, "nonce-0123456789ab", body))

    def test_credential_document_is_checked(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = proxy.Config(credential_path=os.path.join(tmp, "c.json"))
            self.assertIsNone(proxy.load_credential(cfg))
            good = {"version": 1, "host_id": "fixturehost", "generation": 1, "credential": "ab" * 32,
                    "origin": "https://app.example.test"}
            for change in ({}, {"origin": "http://app.example.test"}, {"origin": "http://127.0.0.1:9"},
                           {"origin": "https://app.example.test/path"}, {"generation": 0}, {"generation": True},
                           {"credential": "AB" * 32}, {"host_id": "Bad Host"}, {"version": 2}, {"extra": 1}):
                with open(cfg.credential_path, "w") as handle:
                    json.dump(dict(good, **change), handle)
                loaded = proxy.load_credential(cfg)
                if change:
                    self.assertIsNone(loaded, change)
                else:
                    self.assertEqual(loaded, good)
            os.unlink(cfg.credential_path)
            os.symlink(os.path.join(tmp, "elsewhere"), cfg.credential_path)
            self.assertIsNone(proxy.load_credential(cfg))

    def test_ticket_round_trip(self):
        key = secrets.token_hex(32)
        now = int(time.time())
        ticket = proxy.mint_ticket(key, VMID, now + 60, "nonce-abcdefghijkl")
        self.assertEqual(proxy.check_ticket(ticket, key, VMID, now)[:2], (True, "ok"))
        self.assertEqual(proxy.check_ticket(ticket, key, OTHER_VMID, now)[1], "bad_mac")
        self.assertEqual(proxy.check_ticket(ticket, key, VMID, now + 61)[1], "expired")
        replay = proxy.ReplaySet(limit=2)
        self.assertEqual(replay.claim(VMID, "a", now + 10, now), "ok")
        self.assertEqual(replay.claim(VMID, "a", now + 10, now), "replayed")
        self.assertEqual(replay.claim(VMID, "b", now + 10, now), "ok")
        self.assertEqual(replay.claim(VMID, "c", now + 10, now), "replay_full")

    def test_route_validation(self):
        cfg = proxy.Config(allow_loopback_guests=False)
        good = {"vmid": 300, "hostname": "a.example.test", "binding_tag": TAG, "guest_ip": "10.251.2.3",
                "ticket_key": "ab" * 32}
        self.assertEqual(proxy.parse_route(cfg, good, 300)["guest_port"], 18080)
        for field, value in (("guest_ip", "127.0.0.1"), ("guest_ip", "8.8.8.8"), ("guest_ip", "10.0.0.x"),
                             ("hostname", "Bad Host"), ("ticket_key", "short"), ("binding_tag", "a b"), ("vmid", 301)):
            with self.assertRaises(ValueError):
                proxy.parse_route(cfg, dict(good, **{field: value}), 300)
        self.assertIsNone(proxy.parse_route(cfg, good, 300)["wake_url"])
        self.assertEqual(proxy.parse_route(cfg, dict(good, wake_url=WAKE_URL), 300)["wake_url"], WAKE_URL)
        for field, value in (("bearer_sha256", "AB" * 32), ("bearer_sha256", "ab"), ("wake_url", "http://a.example.test/x"),
                             ("wake_url", "https://user@a.example.test/"), ("wake_url", "https://a.example.test/?next=x"),
                             ("wake_url", "https://a.example.test/#x"), ("wake_url", 5)):
            with self.assertRaises(ValueError):
                proxy.parse_route(cfg, dict(good, **{field: value}), 300)

    def test_proof_parsing(self):
        request = proxy.parse_request_head(b"GET / HTTP/1.1\r\nHost: a.example.test\r\nAuthorization: bearer  abc\r\n\r\n")
        self.assertEqual(proxy.bearer_proof(request), {"kind": "bearer", "token": "abc"})
        self.assertIsNone(proxy.bootstrap_proof(b"destination=%2F"))
        self.assertEqual(proxy.bootstrap_proof(b"token=a%2Bb&token=c"), {"kind": "bootstrap", "token": "a+b"})
        for head in (b"POST /auth/bootstrap HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n",
                     b"POST /auth/bootstrap HTTP/1.1\r\nHost: a\r\nContent-Length: 16385\r\n\r\n",
                     b"POST /auth/bootstrap HTTP/1.1\r\nHost: a\r\nContent-Length: 5\r\nExpect: 100-continue\r\n\r\n",
                     b"GET /auth/bootstrap HTTP/1.1\r\nHost: a\r\nContent-Length: 5\r\n\r\n",
                     b"POST /auth/bootstrap2 HTTP/1.1\r\nHost: a\r\nContent-Length: 5\r\n\r\n"):
            self.assertFalse(proxy.bootstrap_candidate(proxy.parse_request_head(head)), head)
        self.assertTrue(proxy.bootstrap_candidate(proxy.parse_request_head(
            b"POST /auth/bootstrap?x=1 HTTP/1.1\r\nHost: a\r\nContent-Length: 16384\r\n\r\n")))

    def test_ctl_cli_unreachable_exit_code(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = proxy.Config(run_dir=tmp)
            self.assertEqual(proxy.ctl_main(["health"], cfg), 2)
            self.assertEqual(proxy.ctl_main(["bogus"], cfg), 2)

    def test_script_compiles_and_has_no_nul_or_host_specifics(self):
        raw = SCRIPT.read_bytes()
        self.assertNotIn(b"\x00", raw)
        compile(raw, str(SCRIPT), "exec")
        result = subprocess.run([sys.executable, "-I", "-B", str(SCRIPT)], capture_output=True)
        self.assertEqual(result.returncode, 2)

    def test_units_keep_token_out_of_argv_and_use_http2(self):
        unit = (HERE / "hivra-cf-template.service").read_text()
        exec_start = [line for line in unit.splitlines() if line.startswith("ExecStart=")]
        self.assertEqual(exec_start, ["ExecStart=/usr/local/bin/hivra-cloudflared tunnel --no-autoupdate --protocol http2 run"])
        self.assertIn("EnvironmentFile=/etc/hivra/ingress/%i.env", unit)
        self.assertNotIn("--token", unit)
        proxy_unit = (HERE / "hivra-wake-proxy.service").read_text()
        self.assertIn("User=hivra-ingress", proxy_unit)
        self.assertIn("CapabilityBoundingSet=\n", proxy_unit)
        helper_unit = (HERE / "hivra-wake-helper.service").read_text()
        self.assertIn("RestrictAddressFamilies=AF_UNIX\n", helper_unit)
        tmpfiles = (HERE / "hivra-ingress.tmpfiles.conf").read_text()
        for directory in ("/run/hivra-ingress ", "/run/hivra-ingress-fwd ", "/run/hivra-ingress-state ", "/etc/hivra/ingress/routes "):
            self.assertIn("d " + directory, tmpfiles)



class ApplyPinsTests(unittest.TestCase):
    """The boot unit puts every computer's ARP/IP pin back before the proxy or a host connector serves it."""

    def test_applies_each_chain_then_its_neighbour_entry_and_skips_anything_unsafe(self):
        with tempfile.TemporaryDirectory() as pins:
            def write(name, text, mode=0o600):
                path = os.path.join(pins, name)
                with open(path, "w") as handle:
                    handle.write(text)
                os.chmod(path, mode)
                return path
            write("4321.neigh", "10.250.20.57 bc:24:11:aa:bb:cc vmbr9\n")
            write("4321.nft", "add table bridge t\n")
            write("4322.nft", "add table bridge t\n", 0o666)
            write("4323.neigh", "10.250.20.58 not-a-mac vmbr9\n")
            write("notes.txt", "ignored\n")
            calls = []
            applied, failed = proxy.apply_pins(pins, run=lambda args: calls.append(args) or 0, owner_uid=os.geteuid())
            self.assertEqual(applied, ["4321.nft", "4321.neigh"])
            self.assertEqual(sorted(failed), ["4322.nft", "4323.neigh"])
            self.assertEqual(calls[0], ["nft", "-f", os.path.join(pins, "4321.nft")])
            self.assertEqual(calls[1], ["ip", "neigh", "replace", "10.250.20.57", "lladdr", "bc:24:11:aa:bb:cc",
                                        "dev", "vmbr9", "nud", "permanent"])
            self.assertEqual(len(calls), 2)
            # A command that fails is reported, and the rest still run.
            applied, failed = proxy.apply_pins(pins, run=lambda args: 1, owner_uid=os.geteuid())
            self.assertEqual(applied, [])
            self.assertIn("4321.nft", failed)

    def test_no_pins_directory_is_nothing_to_do(self):
        self.assertEqual(proxy.apply_pins("/nonexistent/hivra-pins", run=lambda args: 0), ([], []))

if __name__ == "__main__":
    unittest.main()
