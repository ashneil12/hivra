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
_SIBLING_SERVICE_NAMES = (
    "gateway",
    "warden",
    "dashboard-sidecar",
    "autoheal",
    "official-dashboard",
    "browser-sidecar",
    "webui",
    "hermes-webui",
    "hermes-agent",
)

_BLOCKED_FETCH_HOSTS = frozenset({
    *_SIBLING_SERVICE_NAMES,
    "host.docker.internal",
    "gateway.docker.internal",
    "host.containers.internal",
    "169.254.169.254",
    "metadata.google.internal",
    "metadata.tencentyun.com",
    "instance-data",
})

_DOCKER_NETWORK_SUFFIXES = (
    ".internal",
    ".local",
    ".hermes_net",
    ".default",
    ".bridge",
    ".docker",
    ".lan",
    ".home.arpa",
)


def _get_search_domains() -> frozenset[str]:
    domains = set()
    try:
        for raw_line in Path("/etc/resolv.conf").read_text(encoding="utf-8", errors="ignore").splitlines():
            line = raw_line.split("#", 1)[0].strip()
            if not line:
                continue
            parts = line.split()
            if parts[0] in ("search", "domain"):
                for item in parts[1:]:
                    dom = item.strip().lower().rstrip(".")
                    if dom:
                        domains.add(dom)
    except OSError:
        pass
    return frozenset(domains)


def _normalize_ascii_host(host: str) -> str:
    cleaned = host.strip().lower().strip("[]").rstrip(".")
    if not cleaned:
        return ""
    if ":" in cleaned:
        try:
            return str(ipaddress.ip_address(cleaned.split("%", 1)[0]))
        except ValueError as exc:
            raise UnsafeURLError(f"host {host!r} is malformed") from exc
    try:
        return cleaned.encode("idna").decode("ascii").rstrip(".")
    except UnicodeError as exc:
        raise UnsafeURLError(f"host {host!r} is malformed") from exc


class UnsafeURLError(ValueError):
    """An agent-supplied URL that may not be fetched from this VM."""


_IPV4_THIS_NETWORK = ipaddress.ip_network("0.0.0.0/8")
_TEREDO = ipaddress.ip_network("2001:0000::/32")
_AWS_IPV6_IMDS = ipaddress.ip_address("fd00:ec2::254")
_NAT64_WELL_KNOWN = ipaddress.ip_network("64:ff9b::/96")
_NAT64_LOCAL = ipaddress.ip_network("64:ff9b:1::/48")
_IPV4_TRANSLATED = ipaddress.ip_network("::ffff:0:0:0/96")
_IPV4_COMPATIBLE = ipaddress.ip_network("::/96")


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
        if ip == _AWS_IPV6_IMDS or ip in _NAT64_LOCAL or ip in _TEREDO:
            return True
        for v4 in _extract_embedded_ipv4s(ip):
            if _ip_is_blocked(v4):
                return True
    return ip.is_loopback or ip.is_unspecified or ip.is_link_local or ip.is_multicast


def _resolve_and_validate_url(url: str) -> Tuple[str, List[Any]]:
    """Validate *url* and return (canonical_ascii_host, validated_getaddrinfo_list)."""
    from urllib3.util import parse_url as urllib3_parse_url

    try:
        parsed = urllib.parse.urlsplit(url)
        port = parsed.port
    except ValueError as exc:
        raise UnsafeURLError("URL is malformed") from exc
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise UnsafeURLError("only http:// and https:// URLs can be fetched")
    # Reject parser-differential hazards (backslash in authority/userinfo, embedded credentials)
    # and require urllib3.util.parse_url to agree with urllib.parse.urlsplit.
    if "\\" in parsed.netloc or parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        raise UnsafeURLError("URL authority contains disallowed credentials or backslashes")
    raw_host = (parsed.hostname or "").rstrip(".")
    if not raw_host:
        raise UnsafeURLError("URL has no host")
    try:
        u3 = urllib3_parse_url(url)
    except Exception as exc:
        raise UnsafeURLError("URL is malformed") from exc
    if (
        (u3.scheme or "").lower() != scheme
        or u3.auth is not None
        or u3.port != port
        or not u3.host
    ):
        raise UnsafeURLError("URL parser mismatch")
    host = _normalize_ascii_host(raw_host)
    u3_host = _normalize_ascii_host(u3.host)
    if not host or host != u3_host:
        raise UnsafeURLError("URL parser mismatch")
    effective_port = port or (443 if scheme == "https" else 80)
    try:
        literal = ipaddress.ip_address(host.split("%", 1)[0])
    except ValueError:
        literal = None
    if literal is not None:
        if host in _BLOCKED_FETCH_HOSTS or _ip_is_blocked(literal):
            raise UnsafeURLError(f"address {host} is not allowed")
        family = socket.AF_INET6 if isinstance(literal, ipaddress.IPv6Address) else socket.AF_INET
        return str(literal), [(family, socket.SOCK_STREAM, 0, "", (str(literal), effective_port))]
    first_label, rest_labels = (host.split(".", 1) + [""])[:2]
    last_label = host.rsplit(".", 1)[-1]
    is_agent_sibling = first_label.startswith("agent-") and any(
        first_label.endswith(f"-{svc}") for svc in _SIBLING_SERVICE_NAMES
    )
    own_prefix = os.environ.get("HERMES_CONTAINER_PREFIX", "").strip().lower()
    is_own_sibling = bool(own_prefix) and (
        first_label == own_prefix or first_label.startswith(f"{own_prefix}-")
    )
    if (
        host in _BLOCKED_FETCH_HOSTS
        or is_agent_sibling
        or is_own_sibling
        or (first_label in _BLOCKED_FETCH_HOSTS and rest_labels in _get_search_domains())
        or host == "localhost"
        or host.endswith(".localhost")
        or any(host.endswith(suffix) for suffix in _DOCKER_NETWORK_SUFFIXES)
        or "_" in last_label
        or "." not in host
    ):
        raise UnsafeURLError(f"host {host!r} is not allowed")
    try:
        infos = socket.getaddrinfo(host, effective_port, type=socket.SOCK_STREAM)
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


def _build_pinned_http_adapter(validated_host: str, validated_infos: List[Any]) -> Any:
    """Build a thread-safe per-request HTTPAdapter that dials only pre-validated IPs.

    Unlike monkeypatching ``socket.getaddrinfo`` globally, this scopes DNS pinning
    to a single ``requests.Session`` pool while preserving the original hostname for
    HTTP ``Host``, TLS SNI, and certificate hostname verification.
    """
    from requests.adapters import HTTPAdapter
    from urllib3.connection import HTTPConnection, HTTPSConnection
    from urllib3.connectionpool import HTTPConnectionPool, HTTPSConnectionPool
    from urllib3.exceptions import ConnectTimeoutError, NewConnectionError
    from urllib3.util import connection as urllib3_connection

    expected_host = _normalize_ascii_host(validated_host)
    pinned_ips = tuple(dict.fromkeys(str(info[4][0]) for info in validated_infos))

    def _connect_pinned(conn_self: Any) -> socket.socket:
        dns_host = _normalize_ascii_host(str(getattr(conn_self, "_dns_host", conn_self.host)))
        if dns_host != expected_host:
            raise UnsafeURLError(f"unexpected connection target {dns_host!r}")
        last_exc: Optional[BaseException] = None
        for ip in pinned_ips:
            try:
                return urllib3_connection.create_connection(
                    (ip, conn_self.port),
                    conn_self.timeout,
                    source_address=conn_self.source_address,
                    socket_options=conn_self.socket_options,
                )
            except socket.timeout as exc:
                raise ConnectTimeoutError(
                    conn_self,
                    f"Connection to {conn_self.host} timed out. (connect timeout={conn_self.timeout})",
                ) from exc
            except OSError as exc:
                last_exc = exc
        if last_exc is not None:
            raise NewConnectionError(conn_self, f"Failed to establish a new connection: {last_exc}") from last_exc
        raise NewConnectionError(conn_self, f"No validated addresses for {conn_self.host}")

    class _PinnedHTTPConnection(HTTPConnection):
        def _new_conn(self) -> socket.socket:
            return _connect_pinned(self)

    class _PinnedHTTPSConnection(HTTPSConnection):
        def _new_conn(self) -> socket.socket:
            return _connect_pinned(self)

    class _PinnedHTTPPool(HTTPConnectionPool):
        ConnectionCls = _PinnedHTTPConnection

    class _PinnedHTTPSPool(HTTPSConnectionPool):
        ConnectionCls = _PinnedHTTPSConnection

    class _PinnedHTTPAdapter(HTTPAdapter):
        def init_poolmanager(self, connections: int, maxsize: int, block: bool = False, **pool_kwargs: Any) -> None:
            super().init_poolmanager(connections, maxsize, block=block, **pool_kwargs)
            self.poolmanager.pool_classes_by_scheme = {
                "http": _PinnedHTTPPool,
                "https": _PinnedHTTPSPool,
            }

    return _PinnedHTTPAdapter()


def fetch_url_bytes(url: str, *, timeout: int = _HTTP_TIMEOUT) -> Tuple[bytes, Optional[str]]:
    """GET an agent-supplied source file. Returns (body, content-type header or None).

    Every redirect hop is re-checked against assert_fetchable_url, DNS resolution is pinned per
    request via a scoped HTTPAdapter (never mutating process-global socket.getaddrinfo), and the
    body is capped at _MAX_FETCH_BYTES.
    """
    import requests

    current = url.strip()
    for _ in range(_MAX_FETCH_REDIRECTS + 1):
        validated_host, validated_infos = _resolve_and_validate_url(current)
        with requests.Session() as session:
            # Never inherit ambient proxy env vars or ~/.netrc credentials for
            # agent-supplied fetches; always dial through our pinned poolmanager.
            session.trust_env = False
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
