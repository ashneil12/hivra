"""Extra Venice-backed tools: image styles, document/text parser, voice cloning,
YouTube transcription, and music/video cost quotes.

All authenticate with ``VENICE_API_KEY`` (same key as chat/image/video/audio).
Base URL is overridable via ``VENICE_BASE_URL``. Endpoints mirror the official
Venice API (see github.com/veniceai/venice-mcp-server for the spec).
"""
from __future__ import annotations

import ipaddress
import json
import logging
import os
import socket
from pathlib import Path
import urllib.parse
from typing import Any, Dict, List, Optional, Tuple

from tools.registry import registry

logger = logging.getLogger(__name__)

DEFAULT_VENICE_BASE_URL = "https://api.venice.ai/api/v1"
_HTTP_TIMEOUT = 60
_MAX_FETCH_BYTES = 50 * 1024 * 1024
_MAX_FETCH_REDIRECTS = 5

# Agent-supplied source URLs are fetched from inside the tenant VM, so they must not reach this
# VM's own loopback, link-local/metadata addresses, or sibling Hermes services by docker name.
# Same policy as services/browser-sidecar/src/navigation-guard.ts. RFC1918 stays allowed: a
# tenant-owned LAN service may be the source.
_BLOCKED_SIBLING_SERVICES = frozenset({
    "gateway",
    "warden",
    "dashboard-sidecar",
    "autoheal",
    "official-dashboard",
    "browser-sidecar",
    "webui",
    "hermes-webui",
    "hermes-agent",
})

_COMMON_PUBLIC_TLDS = frozenset({
    "com", "org", "net", "edu", "gov", "mil", "int", "io", "ai", "app", "dev",
    "cloud", "co", "me", "info", "biz", "xyz", "site", "online", "tech", "sh",
    "gg", "tv", "fm", "so", "to", "cc", "us", "uk", "ca", "de", "fr", "nl",
    "es", "it", "jp", "kr", "au", "nz", "ch", "se", "no", "fi", "dk", "be",
    "at", "pl", "pt", "ie", "sg", "in", "br", "mx", "za", "il", "eu", "page",
    "run", "build", "tools", "systems", "services", "network", "digital",
    "example", "invalid", "test",
})

_BLOCKED_FETCH_HOSTS = _BLOCKED_SIBLING_SERVICES | frozenset({
    "169.254.169.254",
    "metadata.google.internal",
    "metadata.tencentyun.com",
    "instance-data",
    "host.docker.internal",
    "gateway.docker.internal",
})


class UnsafeURLError(ValueError):
    """An agent-supplied URL that may not be fetched from this VM."""


_IPV4_THIS_NETWORK = ipaddress.ip_network("0.0.0.0/8")
_AWS_IPV6_IMDS = ipaddress.ip_address("fd00:ec2::254")
_NAT64_WELL_KNOWN = ipaddress.ip_network("64:ff9b::/96")
_NAT64_LOCAL = ipaddress.ip_network("64:ff9b:1::/48")
_IPV4_TRANSLATED = ipaddress.ip_network("::ffff:0:0:0/96")
_IPV4_COMPATIBLE = ipaddress.ip_network("::/96")


def _normalize_host_ascii(host: str) -> str:
    clean = host.rstrip(".").lower()
    if not clean:
        return ""
    if clean.isascii():
        return clean
    try:
        return clean.encode("idna").decode("ascii").rstrip(".").lower()
    except UnicodeError:
        return clean


def _is_blocked_sibling_label(label: str) -> bool:
    if label in _BLOCKED_SIBLING_SERVICES:
        return True
    return any(
        len(label) > len(svc) + 1 and label.endswith(f"-{svc}")
        for svc in _BLOCKED_SIBLING_SERVICES
    )


def _extract_embedded_ipv4s(ip: ipaddress.IPv6Address) -> List[ipaddress.IPv4Address]:
    embedded: List[ipaddress.IPv4Address] = []
    if ip.ipv4_mapped is not None:
        embedded.append(ip.ipv4_mapped)
    if ip.sixtofour is not None:
        embedded.append(ip.sixtofour)
    if ip.teredo is not None:
        embedded.extend(ip.teredo)
    if ip in _NAT64_WELL_KNOWN or ip in _IPV4_TRANSLATED or (ip in _IPV4_COMPATIBLE and not ip.is_unspecified and not ip.is_loopback):
        embedded.append(ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF))
    if ip in _NAT64_LOCAL:
        embedded.append(ipaddress.IPv4Address((int(ip) >> 32) & 0xFFFFFFFF))
        embedded.append(ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF))
    return embedded


def _ip_is_blocked(ip: Any) -> bool:
    if isinstance(ip, ipaddress.IPv4Address):
        if ip in _IPV4_THIS_NETWORK:
            return True
    elif isinstance(ip, ipaddress.IPv6Address):
        if ip == _AWS_IPV6_IMDS or ip in _NAT64_LOCAL:
            return True
        for v4 in _extract_embedded_ipv4s(ip):
            if _ip_is_blocked(v4):
                return True
    return ip.is_loopback or ip.is_unspecified or ip.is_link_local or ip.is_multicast


def _resolve_and_validate_url(url: str) -> Tuple[str, Optional[List[Any]]]:
    """Validate *url* and return (host, validated_getaddrinfo_list_or_None)."""
    try:
        parsed = urllib.parse.urlsplit(url)
        port = parsed.port
    except ValueError as exc:
        raise UnsafeURLError("URL is malformed") from exc
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise UnsafeURLError("only http:// and https:// URLs can be fetched")
    host = _normalize_host_ascii(parsed.hostname or "")
    if not host:
        raise UnsafeURLError("URL has no host")
    try:
        literal = ipaddress.ip_address(host.split("%", 1)[0])
    except ValueError:
        literal = None
    if literal is not None:
        if host in _BLOCKED_FETCH_HOSTS or _ip_is_blocked(literal):
            raise UnsafeURLError(f"address {host} is not allowed")
        return host, None
    labels = host.split(".")
    first_label = labels[0]
    last_label = labels[-1]
    is_docker_sibling_fqdn = (
        len(labels) == 2
        and _is_blocked_sibling_label(first_label)
        and last_label not in _COMMON_PUBLIC_TLDS
    )
    if (
        host in _BLOCKED_FETCH_HOSTS
        or is_docker_sibling_fqdn
        or host == "localhost"
        or host == "ip6-localhost"
        or host.endswith(".localhost")
        or host.endswith(".internal")
        or host.endswith(".local")
        or host.endswith(".docker")
        or host.endswith(".home.arpa")
        or "_" in last_label
        or last_label.endswith("-net")
        or last_label in ("default", "bridge", "lan")
        or "." not in host
    ):
        raise UnsafeURLError(f"host {host!r} is not allowed")
    try:
        infos = socket.getaddrinfo(host, port or (443 if scheme == "https" else 80), type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise UnsafeURLError(f"could not resolve host {host!r}") from exc
    if not infos:
        raise UnsafeURLError(f"could not resolve host {host!r}")
    validated_infos: List[Any] = []
    for info in infos:
        try:
            resolved = ipaddress.ip_address(str(info[4][0]).split("%", 1)[0])
        except ValueError:
            continue
        if _ip_is_blocked(resolved):
            raise UnsafeURLError(f"host {host!r} resolves to a blocked address")
        validated_infos.append(info)
    if not validated_infos:
        raise UnsafeURLError(f"could not resolve host {host!r}")
    return host, validated_infos


def assert_fetchable_url(url: str) -> None:
    """Raise UnsafeURLError unless *url* is http(s) and its host is allowed."""
    _resolve_and_validate_url(url)


def _connect_pinned_socket(
    validated_infos: List[Any],
    port: int,
    timeout: Any,
    source_address: Any = None,
    socket_options: Any = None,
) -> socket.socket:
    """Dial one of *validated_infos* directly without re-running DNS resolution."""
    last_err: Optional[BaseException] = None
    for family, socktype, proto, _canonname, sockaddr in validated_infos:
        sock: Optional[socket.socket] = None
        try:
            sock = socket.socket(family, socktype, proto)
            if socket_options:
                for opt in socket_options:
                    sock.setsockopt(*opt)
            if timeout is not socket._GLOBAL_DEFAULT_TIMEOUT:
                sock.settimeout(timeout)
            if source_address:
                sock.bind(source_address)
            target_addr = (sockaddr[0], int(port), *sockaddr[2:])
            sock.connect(target_addr)
            return sock
        except OSError as exc:
            last_err = exc
            if sock is not None:
                sock.close()
    if last_err is not None:
        raise last_err
    raise OSError("no validated addresses available")


def _build_pinned_http_adapter(expected_host: str, validated_infos: List[Any]) -> Any:
    """Return a thread-local requests HTTPAdapter pinned to *validated_infos*.

    Avoids mutating the process-global ``socket.getaddrinfo`` while keeping
    TLS SNI, X.509 hostname verification, and HTTP Host headers bound to
    *expected_host*.
    """
    import requests.adapters
    import urllib3.connection
    import urllib3.connectionpool
    import urllib3.exceptions
    import urllib3.poolmanager

    normalized_expected = _normalize_host_ascii(expected_host)

    def _pinned_new_conn(conn_self: Any) -> socket.socket:
        conn_host = _normalize_host_ascii(str(getattr(conn_self, "host", "") or ""))
        if conn_host != normalized_expected:
            raise UnsafeURLError(f"unexpected host {conn_self.host!r} for pinned connection")
        try:
            return _connect_pinned_socket(
                validated_infos,
                conn_self.port,
                conn_self.timeout,
                getattr(conn_self, "source_address", None),
                getattr(conn_self, "socket_options", None),
            )
        except socket.timeout as exc:
            raise urllib3.exceptions.ConnectTimeoutError(
                conn_self,
                f"Connection to {conn_self.host} timed out. (connect timeout={conn_self.timeout})",
            ) from exc
        except OSError as exc:
            raise urllib3.exceptions.NewConnectionError(
                conn_self,
                f"Failed to establish a new connection: {exc}",
            ) from exc

    class _PinnedHTTPConnection(urllib3.connection.HTTPConnection):
        _new_conn = _pinned_new_conn

    class _PinnedHTTPSConnection(urllib3.connection.HTTPSConnection):
        _new_conn = _pinned_new_conn

    class _PinnedHTTPConnectionPool(urllib3.connectionpool.HTTPConnectionPool):
        ConnectionCls = _PinnedHTTPConnection

    class _PinnedHTTPSConnectionPool(urllib3.connectionpool.HTTPSConnectionPool):
        ConnectionCls = _PinnedHTTPSConnection

    class _PinnedHTTPAdapter(requests.adapters.HTTPAdapter):
        def init_poolmanager(self, connections: int, maxsize: int, block: bool = False, **pool_kwargs: Any) -> None:
            self._pool_connections = connections
            self._pool_maxsize = maxsize
            self._pool_block = block
            pm = urllib3.poolmanager.PoolManager(
                num_pools=connections,
                maxsize=maxsize,
                block=block,
                **pool_kwargs,
            )
            pm.pool_classes_by_scheme = {
                "http": _PinnedHTTPConnectionPool,
                "https": _PinnedHTTPSConnectionPool,
            }
            self.poolmanager = pm

        def proxy_manager_for(self, proxy: str, **proxy_kwargs: Any) -> Any:
            raise UnsafeURLError("proxy connections are disabled for pinned fetches")

    return _PinnedHTTPAdapter(max_retries=0)


def fetch_url_bytes(url: str, *, timeout: int = _HTTP_TIMEOUT) -> Tuple[bytes, Optional[str]]:
    """GET an agent-supplied source file. Returns (body, content-type header or None).

    Every redirect hop is re-checked against assert_fetchable_url, DNS resolution is pinned per
    request via a dedicated requests.Session adapter (no global socket.getaddrinfo mutation) to
    prevent DNS rebinding, and the body is capped at _MAX_FETCH_BYTES.
    """
    import requests

    current = url.strip()
    for _ in range(_MAX_FETCH_REDIRECTS + 1):
        validated_host, validated_infos = _resolve_and_validate_url(current)
        with requests.Session() as session:
            # Never inherit HTTP_PROXY/HTTPS_PROXY/ALL_PROXY (which would bypass
            # _PinnedHTTPAdapter) or ~/.netrc credentials for agent-supplied URLs.
            session.trust_env = False
            if validated_infos is not None:
                adapter = _build_pinned_http_adapter(validated_host, validated_infos)
                session.mount("http://", adapter)
                session.mount("https://", adapter)
            resp = session.get(current, timeout=timeout, allow_redirects=False, stream=True)
            try:
                if resp.status_code in (301, 302, 303, 307, 308):
                    location = resp.headers.get("location")
                    if not location:
                        raise ValueError(f"redirect without a Location header (HTTP {resp.status_code})")
                    current = urllib.parse.urljoin(current, location)
                    continue
                resp.raise_for_status()
                declared = resp.headers.get("content-length", "")
                if declared.isdigit() and int(declared) > _MAX_FETCH_BYTES:
                    raise ValueError(f"source file is larger than {_MAX_FETCH_BYTES // (1024 * 1024)} MB")
                body = bytearray()
                for chunk in resp.iter_content(chunk_size=64 * 1024):
                    body.extend(chunk)
                    if len(body) > _MAX_FETCH_BYTES:
                        raise ValueError(f"source file is larger than {_MAX_FETCH_BYTES // (1024 * 1024)} MB")
                return bytes(body), resp.headers.get("content-type")
            finally:
                resp.close()
    raise UnsafeURLError("too many redirects")


def _creds() -> tuple[str, str]:
    key = os.environ.get("VENICE_API_KEY", "").strip()
    base = (os.environ.get("VENICE_BASE_URL", "").strip() or DEFAULT_VENICE_BASE_URL).rstrip("/")
    return key, base


def _need_key() -> Optional[str]:
    key, _ = _creds()
    if not key:
        return json.dumps({
            "success": False,
            "error": "VENICE_API_KEY not set. Configure Venice in `hermes model` first.",
            "error_type": "missing_api_key",
        })
    return None


def check_venice_requirements() -> bool:
    key, _ = _creds()
    return bool(key)


def _venice_request(method: str, url: str, **kwargs: Any):
    import requests

    kwargs["allow_redirects"] = False
    resp = getattr(requests, method)(url, **kwargs)
    status_code = getattr(resp, "status_code", None)
    if isinstance(status_code, int) and 300 <= status_code < 400:
        raise RuntimeError(f"Venice API returned unexpected redirect ({status_code})")
    resp.raise_for_status()
    return resp


def _headers(extra: Optional[dict] = None) -> dict:
    key, _ = _creds()
    h = {"Authorization": f"Bearer {key}", "User-Agent": "hermes-agent/venice-extras"}
    if extra:
        h.update(extra)
    return h


# --------------------------------------------------------------------------- #
# image styles
# --------------------------------------------------------------------------- #
def image_styles_tool() -> str:
    """List the image style presets available for image_generate (style_preset)."""
    err = _need_key()
    if err:
        return err
    _, base = _creds()
    try:
        import requests

        resp = _venice_request("get", f"{base}/image/styles", headers=_headers(), timeout=30)
        data = resp.json()
        styles = data.get("data") if isinstance(data, dict) else data
        return json.dumps({"success": True, "styles": styles})
    except Exception as exc:  # noqa: BLE001
        logger.debug("image styles failed", exc_info=True)
        return json.dumps({"success": False, "error": f"Venice image styles failed: {exc}", "error_type": "api_error"})


# --------------------------------------------------------------------------- #
# document / text parser (PDF / DOCX / EPUB / PPTX / XLSX / …)
# --------------------------------------------------------------------------- #
def text_parser_tool(url: str) -> str:
    """Extract plain text from a document at *url* (PDF, DOCX, EPUB, PPTX, XLSX…)."""
    err = _need_key()
    if err:
        return err
    if not isinstance(url, str) or not url.strip():
        return json.dumps({"success": False, "error": "url is required", "error_type": "missing_url"})
    _, base = _creds()
    try:
        import requests

        src_bytes, src_ctype = fetch_url_bytes(url.strip(), timeout=_HTTP_TIMEOUT)
        filename = Path(urllib.parse.urlsplit(url.strip()).path).name or "document"
        ctype = (src_ctype or "application/octet-stream").split(";")[0]
        files = {"file": (filename, src_bytes, ctype)}
        resp = _venice_request("post", f"{base}/augment/text-parser", headers=_headers(), files=files, timeout=_HTTP_TIMEOUT)
        body = resp.json()
        text = body.get("text") if isinstance(body, dict) else None
        return json.dumps({"success": True, "text": text if text is not None else body, "source": url.strip()})
    except Exception as exc:  # noqa: BLE001
        logger.debug("text parser failed", exc_info=True)
        return json.dumps({"success": False, "error": f"Venice text parser failed: {exc}", "error_type": "api_error"})


# --------------------------------------------------------------------------- #
# voice cloning / voice catalog
# --------------------------------------------------------------------------- #
_VOICE_CATALOG = {
    "note": "Built-in voices across Venice TTS models. Cloned voices return as vv_<id> from action=create.",
    "kokoro (default, multilingual)": [
        "af_heart", "af_alloy", "af_aoede", "af_bella", "af_jessica", "af_kore",
        "af_nicole", "af_nova", "af_river", "af_sarah", "af_sky",
        "am_adam", "am_echo", "am_eric", "am_fenrir", "am_liam", "am_michael", "am_onyx", "am_puck",
    ],
    "orpheus (expressive, emotion tags)": ["leah", "jess", "mia", "zoe", "leo", "dan", "zac", "tara"],
    "other_models": [
        "tts-qwen3-0-6b", "tts-qwen3-1-7b", "tts-xai-v1", "tts-inworld-1-5-max",
        "tts-chatterbox-hd", "tts-elevenlabs-turbo-v2-5", "tts-minimax-speech-02-hd",
    ],
    "voice_cloning_models": ["tts-chatterbox-hd", "tts-minimax-speech-02-hd"],
}


def voice_clone_tool(action: str = "list", sample_url: Optional[str] = None, model: Optional[str] = None) -> str:
    """List built-in TTS voices (action='list') or clone a voice from a sample
    audio URL (action='create', requires sample_url + a cloning model)."""
    action = action.strip().lower() if isinstance(action, str) and action.strip() else ("list" if action is None else "")
    if action == "list":
        return json.dumps({"success": True, "voices": _VOICE_CATALOG})
    err = _need_key()
    if err:
        return err
    if action != "create":
        return json.dumps({"success": False, "error": "action must be 'list' or 'create'", "error_type": "bad_action"})
    if not sample_url or not str(sample_url).strip():
        return json.dumps({"success": False, "error": "sample_url is required for action='create'", "error_type": "missing_sample"})
    _, base = _creds()
    try:
        import requests

        src_bytes, src_ctype = fetch_url_bytes(str(sample_url).strip(), timeout=_HTTP_TIMEOUT)
        ctype = (src_ctype or "audio/mpeg").split(";")[0]
        files = {"file": ("sample", src_bytes, ctype)}
        data = {"model": model} if (model and str(model).strip()) else {}
        resp = _venice_request("post", f"{base}/audio/voices", headers=_headers(), files=files, data=data, timeout=_HTTP_TIMEOUT)
        return json.dumps({"success": True, "voice": resp.json()})
    except Exception as exc:  # noqa: BLE001
        logger.debug("voice clone failed", exc_info=True)
        return json.dumps({"success": False, "error": f"Venice voice clone failed: {exc}", "error_type": "api_error"})


# --------------------------------------------------------------------------- #
# YouTube / video transcription
# --------------------------------------------------------------------------- #
def video_transcribe_tool(url: str, response_format: Optional[str] = None) -> str:
    """Transcribe a YouTube video by URL (Venice fetches + transcribes it)."""
    err = _need_key()
    if err:
        return err
    if not isinstance(url, str) or not url.strip():
        return json.dumps({"success": False, "error": "url is required (a YouTube URL)", "error_type": "missing_url"})
    _, base = _creds()
    payload: Dict[str, Any] = {"url": url.strip()}
    if response_format and str(response_format).strip():
        payload["response_format"] = str(response_format).strip()
    try:
        import requests

        resp = _venice_request(
            "post",
            f"{base}/video/transcriptions",
            headers=_headers({"Content-Type": "application/json"}),
            json=payload,
            timeout=180,
        )
        body = resp.json() if "application/json" in resp.headers.get("content-type", "").lower() else {"text": resp.text}
        transcript = (body.get("transcript") or body.get("text")) if isinstance(body, dict) else None
        return json.dumps({"success": True, "transcript": transcript if transcript is not None else body,
                           "lang": body.get("lang") if isinstance(body, dict) else None})
    except Exception as exc:  # noqa: BLE001
        logger.debug("video transcribe failed", exc_info=True)
        return json.dumps({"success": False, "error": f"Venice video transcription failed: {exc}", "error_type": "api_error"})


# --------------------------------------------------------------------------- #
# cost quotes (music / video) - preview price before generating
# --------------------------------------------------------------------------- #
def audio_quote_tool(model: str, duration_seconds: Optional[int] = None, character_count: Optional[int] = None) -> str:
    """Get a price quote for a music/audio generation BEFORE queuing it."""
    err = _need_key()
    if err:
        return err
    if not model or not str(model).strip():
        return json.dumps({"success": False, "error": "model is required (e.g. elevenlabs-music)", "error_type": "missing_model"})
    _, base = _creds()
    payload: Dict[str, Any] = {"model": str(model).strip()}
    if isinstance(duration_seconds, int) and not isinstance(duration_seconds, bool):
        payload["duration_seconds"] = duration_seconds
    if isinstance(character_count, int) and not isinstance(character_count, bool):
        payload["character_count"] = character_count
    try:
        import requests

        resp = _venice_request("post", f"{base}/audio/quote", headers=_headers({"Content-Type": "application/json"}), json=payload, timeout=30)
        return json.dumps({"success": True, "quote": resp.json()})
    except Exception as exc:  # noqa: BLE001
        return json.dumps({"success": False, "error": f"Venice audio quote failed: {exc}", "error_type": "api_error"})


def video_quote_tool(model: str, duration: Optional[str] = None) -> str:
    """Get a price quote for a video generation BEFORE queuing it."""
    err = _need_key()
    if err:
        return err
    if not model or not str(model).strip():
        return json.dumps({"success": False, "error": "model is required (e.g. veo3.1-fast-text-to-video)", "error_type": "missing_model"})
    _, base = _creds()
    payload: Dict[str, Any] = {"model": str(model).strip()}
    if duration and str(duration).strip():
        payload["duration"] = str(duration).strip()
    try:
        import requests

        resp = _venice_request("post", f"{base}/video/quote", headers=_headers({"Content-Type": "application/json"}), json=payload, timeout=30)
        return json.dumps({"success": True, "quote": resp.json()})
    except Exception as exc:  # noqa: BLE001
        return json.dumps({"success": False, "error": f"Venice video quote failed: {exc}", "error_type": "api_error"})


# --------------------------------------------------------------------------- #
# crypto RPC - read-only on-chain awareness (EVM + others) via Venice
# --------------------------------------------------------------------------- #
# State-changing / signing methods are blocked outright: this tool is
# read-only by design. Signing a transaction needs a wallet + private key the
# agent must never hold, so "send" ships as its own follow-on once a signing
# layer exists. Until then we expose reads (balances, blocks, logs, eth_call).
_BLOCKED_RPC_METHODS = {
    "eth_sendtransaction", "eth_sendrawtransaction",
    "eth_sign", "eth_signtransaction", "eth_signtypeddata", "eth_signtypeddata_v4",
    "personal_sendtransaction", "personal_sign", "personal_unlockaccount",
    "personal_importrawkey", "personal_newaccount",
}


def crypto_rpc_tool(
    network: Optional[str] = None,
    method: Optional[str] = None,
    params: Optional[list] = None,
) -> str:
    """Read on-chain data via Venice's JSON-RPC proxy.

    ``network='list'`` enumerates supported networks; otherwise calls *method*
    (a read-only JSON-RPC method) on *network* with optional *params*.
    """
    err = _need_key()
    if err:
        return err
    _, base = _creds()
    if network is not None and not isinstance(network, str):
        return json.dumps({"success": False, "error": "network must be a string", "error_type": "invalid_network"})
    net = (network or "").strip()
    try:
        import requests

        if not net or net.lower() in ("list", "networks"):
            resp = _venice_request("get", f"{base}/crypto/rpc/networks", headers=_headers(), timeout=30)
            data = resp.json()
            if isinstance(data, dict):
                nets = data.get("networks") or data.get("data")
            else:
                nets = data
            return json.dumps({"success": True, "networks": nets})

        if not method or not str(method).strip():
            return json.dumps({
                "success": False,
                "error": "method is required (e.g. eth_blockNumber). Use network='list' to see supported networks.",
                "error_type": "missing_method",
            })
        m = str(method).strip()
        if m.lower() in _BLOCKED_RPC_METHODS:
            return json.dumps({
                "success": False,
                "error": (
                    f"'{m}' changes state / needs a signature and is disabled. This tool is "
                    "read-only (no wallet, no signing). Use read methods like eth_blockNumber, "
                    "eth_getBalance, eth_call, eth_getTransactionReceipt, eth_getLogs."
                ),
                "error_type": "write_method_blocked",
            })
        payload: Dict[str, Any] = {
            "jsonrpc": "2.0",
            "method": m,
            "params": params if isinstance(params, list) else [],
            "id": 1,
        }
        if not all(c.isalnum() or c in "-_" for c in net) or len(net) > 64:
            return json.dumps({
                "success": False,
                "error": f"Invalid network name {net!r}. Use network='list' to see supported networks.",
                "error_type": "invalid_network",
            })
        resp = _venice_request(
            "post",
            f"{base}/crypto/rpc/{urllib.parse.quote(net, safe='')}",
            headers=_headers({"Content-Type": "application/json"}),
            json=payload,
            timeout=_HTTP_TIMEOUT,
        )
        return json.dumps({"success": True, "network": net, "result": resp.json()})
    except Exception as exc:  # noqa: BLE001
        logger.debug("crypto rpc failed", exc_info=True)
        return json.dumps({"success": False, "error": f"Venice crypto RPC failed: {exc}", "error_type": "api_error"})


# --------------------------------------------------------------------------- #
# registrations
# --------------------------------------------------------------------------- #
registry.register(
    name="image_styles",
    toolset="image_gen",
    schema={
        "name": "image_styles",
        "description": "List the art-style presets available for image_generate (pass one as style_preset). Use before generating if the user wants a specific look.",
        "parameters": {"type": "object", "properties": {}},
    },
    handler=lambda args, **kw: image_styles_tool(),
    check_fn=check_venice_requirements,
    requires_env=["VENICE_API_KEY"],
    is_async=False,
    emoji="🎨",
)

registry.register(
    name="text_parser",
    toolset="web",
    schema={
        "name": "text_parser",
        "description": "Extract the full plain text from a document at a URL - PDF, DOCX, EPUB, PPTX, XLSX, etc. Use this to read documents (not HTML pages; for web pages use web_extract).",
        "parameters": {
            "type": "object",
            "properties": {"url": {"type": "string", "description": "URL of the document (PDF/DOCX/EPUB/PPTX/XLSX)."}},
            "required": ["url"],
        },
    },
    handler=lambda args, **kw: text_parser_tool(args.get("url")),
    check_fn=check_venice_requirements,
    requires_env=["VENICE_API_KEY"],
    is_async=False,
    emoji="📄",
)

registry.register(
    name="video_transcribe",
    toolset="web",
    schema={
        "name": "video_transcribe",
        "description": "Transcribe a YouTube video from its URL (returns the spoken transcript). Use to summarize or quote a YouTube video.",
        "parameters": {
            "type": "object",
            "properties": {
                "url": {"type": "string", "description": "YouTube URL, e.g. https://www.youtube.com/watch?v=..."},
                "response_format": {"type": "string", "description": "json or text (optional)."},
            },
            "required": ["url"],
        },
    },
    handler=lambda args, **kw: video_transcribe_tool(args.get("url"), args.get("response_format")),
    check_fn=check_venice_requirements,
    requires_env=["VENICE_API_KEY"],
    is_async=False,
    emoji="📺",
)

registry.register(
    name="voice_clone",
    toolset="tts",
    schema={
        "name": "voice_clone",
        "description": "List Venice TTS voices (action='list') or clone a custom voice from a sample audio URL (action='create', needs sample_url + a cloning model like tts-chatterbox-hd). The cloned voice id (vv_...) can then be used as the tts voice.",
        "parameters": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "create"], "description": "list = show voices, create = clone from sample_url."},
                "sample_url": {"type": "string", "description": "Audio sample URL (WAV/MP3/M4A) for action=create."},
                "model": {"type": "string", "description": "Cloning model for action=create (tts-chatterbox-hd or tts-minimax-speech-02-hd)."},
            },
            "required": ["action"],
        },
    },
    handler=lambda args, **kw: voice_clone_tool(args.get("action", "list"), args.get("sample_url"), args.get("model")),
    check_fn=check_venice_requirements,
    requires_env=["VENICE_API_KEY"],
    is_async=False,
    emoji="🗣️",
)

registry.register(
    name="audio_quote",
    toolset="video_gen",
    schema={
        "name": "audio_quote",
        "description": "Get a price quote for a music/audio generation BEFORE running audio_generate. Useful for budgeting.",
        "parameters": {
            "type": "object",
            "properties": {
                "model": {"type": "string", "description": "Music model id, e.g. elevenlabs-music."},
                "duration_seconds": {"type": "integer", "description": "Length in seconds (1-300)."},
                "character_count": {"type": "integer", "description": "For character-priced models."},
            },
            "required": ["model"],
        },
    },
    handler=lambda args, **kw: audio_quote_tool(args.get("model"), args.get("duration_seconds"), args.get("character_count")),
    check_fn=check_venice_requirements,
    requires_env=["VENICE_API_KEY"],
    is_async=False,
    emoji="💵",
)

registry.register(
    name="video_quote",
    toolset="video_gen",
    schema={
        "name": "video_quote",
        "description": "Get a price quote for a video generation BEFORE running video_generate. Useful for budgeting.",
        "parameters": {
            "type": "object",
            "properties": {
                "model": {"type": "string", "description": "Video model id, e.g. veo3.1-fast-text-to-video."},
                "duration": {"type": "string", "description": "Duration string e.g. '4s', '6s', '8s' (model-specific)."},
            },
            "required": ["model"],
        },
    },
    handler=lambda args, **kw: video_quote_tool(args.get("model"), args.get("duration")),
    check_fn=check_venice_requirements,
    requires_env=["VENICE_API_KEY"],
    is_async=False,
    emoji="💵",
)

registry.register(
    name="crypto_rpc",
    toolset="web",  # no private "crypto" toolset: only upstream-known toolsets are default-enabled (see tools/browser_sidecar.py)
    schema={
        "name": "crypto_rpc",
        "description": (
            "Read on-chain data via Venice's crypto JSON-RPC proxy (EVM chains + more). "
            "Pass network='list' FIRST to enumerate supported networks. Network ids are "
            "full names like 'ethereum-mainnet', 'base-mainnet', 'arbitrum-mainnet', "
            "'polygon-mainnet', 'optimism-mainnet'. Then pass network + a READ-only "
            "JSON-RPC method (eth_blockNumber, eth_getBalance, eth_call, "
            "eth_getTransactionReceipt, eth_getLogs, eth_gasPrice, …) and optional params. "
            "Read-only by design: signing/sending transactions is disabled (no wallet)."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "network": {"type": "string", "description": "Full network id (e.g. ethereum-mainnet, base-mainnet, arbitrum-mainnet). Use 'list' to enumerate supported networks first."},
                "method": {"type": "string", "description": "Read-only JSON-RPC method, e.g. eth_blockNumber, eth_getBalance, eth_call."},
                "params": {"type": "array", "description": "JSON-RPC params array (method-specific). Optional.", "items": {}},
            },
            "required": ["network"],
        },
    },
    handler=lambda args, **kw: crypto_rpc_tool(args.get("network"), args.get("method"), args.get("params")),
    check_fn=check_venice_requirements,
    requires_env=["VENICE_API_KEY"],
    is_async=False,
    emoji="⛓️",
)
