"""SSRF guard for agent-supplied source URLs (venice text_parser, voice_clone, image_edit uploads).

The agent picks these URLs and the VM fetches them, so loopback, link-local/metadata and sibling
Hermes service names must be refused before any request leaves the VM. Network-free: DNS is
stubbed and requests.get is replaced, so these tests never touch a real host.
"""

import json

import pytest
import requests

import tools.image_edit_tool as ie
import tools.venice_extras_tool as extras_mod


BLOCKED_URLS = [
    "http://169.254.169.254/latest/meta-data/",
    "http://[fd00:ec2::254]/latest/meta-data/",
    "http://[fd00:0ec2:0:0:0:0:0:0254]/latest/meta-data/",
    "http://127.0.0.1:8789/session/start",
    "http://localhost/doc.pdf",
    "http://sub.localhost/doc.pdf",
    "http://[::1]/doc.pdf",
    "http://0.0.0.0/doc.pdf",
    "http://0.1.2.3/doc.pdf",
    "http://[::ffff:0.1.2.3]/doc.pdf",
    "http://[64:ff9b:1:0:0101:0101:5db8:d822]/doc.pdf",
    "http://[2001:0:0101:0101:0:0:feff:feff]/doc.pdf",
    "http://[::ffff:127.0.0.1]/doc.pdf",
    "http://[::ffff:169.254.169.254]/latest/",
    "http://warden:8080/",
    "http://gateway:8642/",
    "http://agent-inst-123-gateway.hermes_net:8642/",
    "http://agent-inst-123-gateway.customnet:8642/",
    "http://host.docker.internal/secret",
    "http://gateway.docker.internal/secret",
    "http://browser-sidecar:8789/health",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://169.254.169.254\\@192.168.1.1/latest/meta-data/",
    "http://127.0.0.1\\@93.184.216.34/",
    "http://user:pass@93.184.216.34/doc.pdf",
    "file:///etc/passwd",
    "ftp://example.com/file.pdf",
    "http:///no-host",
]


@pytest.mark.parametrize("url", BLOCKED_URLS)
def test_blocked_targets_are_refused_before_any_request(url, monkeypatch):
    def no_request(*a, **kw):
        raise AssertionError(f"session.get must not run for {url}")

    monkeypatch.setattr(requests.Session, "get", no_request)
    with pytest.raises(extras_mod.UnsafeURLError):
        extras_mod.assert_fetchable_url(url)


def test_name_resolving_to_loopback_is_refused(monkeypatch):
    monkeypatch.setattr(
        extras_mod.socket,
        "getaddrinfo",
        lambda host, port, **kw: [(2, 1, 6, "", ("127.0.0.1", port))],
    )
    with pytest.raises(extras_mod.UnsafeURLError):
        extras_mod.assert_fetchable_url("https://files.example.com/a.pdf")


def test_name_resolving_to_public_address_is_allowed(monkeypatch):
    monkeypatch.setattr(
        extras_mod.socket,
        "getaddrinfo",
        lambda host, port, **kw: [(2, 1, 6, "", ("93.184.216.34", port))],
    )
    for url in (
        "https://files.example.com/a.pdf",
        "https://gateway.discord.gg/v10",
        "https://gateway.ai.cloudflare.com/v1/account/gw",
        "https://gateway.ipfs.io/ipfs/QmTest",
        "https://webui.example.com/doc.pdf",
    ):
        extras_mod.assert_fetchable_url(url)


def test_rfc1918_lan_address_stays_allowed():
    # The browser sidecar allows LAN targets on purpose; keep the agent consistent with it.
    extras_mod.assert_fetchable_url("http://192.168.1.20/sample.mp3")


class _FakeResp:
    def __init__(self, status, headers=None, chunks=(b"",)):
        self.status_code = status
        self.headers = headers or {}
        self._chunks = list(chunks)
        self.closed = False

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")

    def iter_content(self, chunk_size=1):
        yield from self._chunks

    def close(self):
        self.closed = True


def test_redirect_into_metadata_is_refused(monkeypatch):
    calls = []

    def fake_get(self, url, **kw):
        calls.append(url)
        assert kw.get("allow_redirects") is False, "redirects must be followed by hand"
        return _FakeResp(302, {"location": "http://169.254.169.254/latest/meta-data/"})

    monkeypatch.setattr(extras_mod.socket, "getaddrinfo", lambda host, port, **kw: [(2, 1, 6, "", ("93.184.216.34", port))])
    monkeypatch.setattr(requests.Session, "get", fake_get)
    with pytest.raises(extras_mod.UnsafeURLError):
        extras_mod.fetch_url_bytes("https://files.example.com/a.pdf")
    assert calls == ["https://files.example.com/a.pdf"]


def test_text_parser_does_not_fetch_metadata_url(monkeypatch):
    monkeypatch.setenv("VENICE_API_KEY", "k")
    fetched = []
    monkeypatch.setattr(requests.Session, "get", lambda self, url, **kw: fetched.append(url))
    out = json.loads(extras_mod.text_parser_tool("http://169.254.169.254/latest/meta-data/"))
    assert out["success"] is False
    assert out["error_type"] == "api_error"
    assert fetched == []


def test_voice_clone_does_not_fetch_loopback_url(monkeypatch):
    monkeypatch.setenv("VENICE_API_KEY", "k")
    fetched = []
    monkeypatch.setattr(requests.Session, "get", lambda self, url, **kw: fetched.append(url))
    out = json.loads(extras_mod.voice_clone_tool(action="create", sample_url="http://127.0.0.1:8789/x.mp3"))
    assert out["success"] is False
    assert fetched == []


def test_image_edit_source_fetch_refuses_metadata_url(monkeypatch):
    fetched = []
    monkeypatch.setattr(requests.Session, "get", lambda self, url, **kw: fetched.append(url))
    with pytest.raises(ValueError):
        ie._open_image_for_upload("http://169.254.169.254/latest/meta-data/")
    assert fetched == []


def test_fetch_returns_body_and_content_type_for_public_url(monkeypatch):
    monkeypatch.setattr(extras_mod.socket, "getaddrinfo", lambda host, port, **kw: [(2, 1, 6, "", ("93.184.216.34", port))])
    monkeypatch.setattr(
        requests.Session,
        "get",
        lambda self, url, **kw: _FakeResp(200, {"content-type": "image/png"}, chunks=[b"\x89PNG", b"data"]),
    )
    body, ctype = extras_mod.fetch_url_bytes("https://files.example.com/a.png")
    assert body == b"\x89PNGdata"
    assert ctype == "image/png"


def test_fetch_caps_response_size(monkeypatch):
    monkeypatch.setattr(extras_mod, "_MAX_FETCH_BYTES", 8)
    monkeypatch.setattr(extras_mod.socket, "getaddrinfo", lambda host, port, **kw: [(2, 1, 6, "", ("93.184.216.34", port))])
    monkeypatch.setattr(
        requests.Session,
        "get",
        lambda self, url, **kw: _FakeResp(200, {}, chunks=[b"0123456789"]),
    )
    with pytest.raises(ValueError):
        extras_mod.fetch_url_bytes("https://files.example.com/big.bin")


def test_fetch_pins_dns_via_adapter_without_mutating_socket_getaddrinfo(monkeypatch):
    import urllib3.util.connection as u3_conn

    calls = {"n": 0}
    dialed = []

    def rebind_getaddrinfo(host, port, *a, **kw):
        calls["n"] += 1
        if calls["n"] == 1:
            return [(2, 1, 6, "", ("93.184.216.34", port or 80))]
        return [(2, 1, 6, "", ("127.0.0.1", port or 80))]

    monkeypatch.setattr(extras_mod.socket, "getaddrinfo", rebind_getaddrinfo)

    def fake_create_connection(address, *a, **kw):
        # Verify global socket.getaddrinfo was NEVER monkeypatched during connect
        assert extras_mod.socket.getaddrinfo is rebind_getaddrinfo
        dialed.append(address)
        raise OSError("dial_intercepted")

    monkeypatch.setattr(u3_conn, "create_connection", fake_create_connection)
    with pytest.raises(requests.exceptions.ConnectionError):
        extras_mod.fetch_url_bytes("http://rebind.example.com/file.pdf")

    assert dialed == [("93.184.216.34", 80)]
    assert calls["n"] == 1


def test_fetch_pins_https_and_idn_hosts_without_mutating_socket_getaddrinfo(monkeypatch):
    import urllib3.util.connection as u3_conn

    dialed = []

    def fake_getaddrinfo(host, port, *a, **kw):
        return [(2, 1, 6, "", ("93.184.216.34", port or 443))]

    monkeypatch.setattr(extras_mod.socket, "getaddrinfo", fake_getaddrinfo)

    def fake_create_connection(address, *a, **kw):
        assert extras_mod.socket.getaddrinfo is fake_getaddrinfo
        dialed.append(address)
        raise OSError("https_dial_intercepted")

    monkeypatch.setattr(u3_conn, "create_connection", fake_create_connection)
    with pytest.raises(requests.exceptions.ConnectionError):
        extras_mod.fetch_url_bytes("https://münchen.example/file.pdf")

    assert dialed == [("93.184.216.34", 443)]


def test_fetch_allows_non_canonical_ipv6_and_blocks_hermes_container_prefix(monkeypatch):
    import urllib3.util.connection as u3_conn

    dialed = []

    def fake_create_connection(address, *a, **kw):
        dialed.append(address)
        raise OSError("ipv6_dial_intercepted")

    monkeypatch.setattr(u3_conn, "create_connection", fake_create_connection)
    with pytest.raises(requests.exceptions.ConnectionError):
        extras_mod.fetch_url_bytes("http://[2606:4700:4700:0000:0000:0000:0000:1111]/doc.pdf")
    with pytest.raises(requests.exceptions.ConnectionError):
        extras_mod.fetch_url_bytes("http://[::ffff:192.168.1.1]/sample.mp3")
    assert dialed == [("2606:4700:4700::1111", 80), ("::ffff:c0a8:101", 80)]

    monkeypatch.setenv("HERMES_CONTAINER_PREFIX", "box-77")
    with pytest.raises(extras_mod.UnsafeURLError):
        extras_mod.assert_fetchable_url("http://box-77-gateway.customnet:8642/")
    with pytest.raises(extras_mod.UnsafeURLError):
        extras_mod.assert_fetchable_url("http://box-77.customnet:9119/")
