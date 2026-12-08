"""GBrain memory plugin - MemoryProvider interface.

Shared *organisation* brain memory for Hermes. Unlike per-user providers,
GBrain is a single shared org workspace: every persona on the box talks to
the SAME brain through the SAME bearer token, so facts written by one
persona are recallable by all of them (one-brain-many-personas). We do NOT
scope by per-persona profile - doing so would silo the org brain.

Transport
---------
GBrain is a Bun/TypeScript server exposing a single *stateless* JSON-RPC
MCP endpoint over Streamable-HTTP at ``<GBRAIN_BASE_URL>/mcp``:

  POST <base>/mcp
  Authorization: Bearer <GBRAIN_MCP_TOKEN>
  Accept: application/json, text/event-stream
  Content-Type: application/json
  {"jsonrpc":"2.0","id":<n>,"method":"tools/call",
   "params":{"name":<op>,"arguments":{...}}}

The StreamableHTTP transport may answer with either a plain JSON body or an
SSE frame (``event: message\ndata: {...}``). We handle both. The MCP tool
result arrives as ``result.content[0].text`` which is itself a JSON *string* -
we json.loads it to get the structured payload.

Config (env vars):
  GBRAIN_BASE_URL    - server base URL (default: http://127.0.0.1:3131)
  GBRAIN_MCP_TOKEN   - shared org bearer token (required)
"""

from __future__ import annotations

import json
import logging
import os
import queue
import re
import threading
import uuid
from typing import Any, Dict, List, Optional, Tuple

from agent.memory_provider import MemoryProvider

logger = logging.getLogger(__name__)

_DEFAULT_BASE_URL = "http://127.0.0.1:3131"
_SYNC_QUEUE_MAX = 256
_SHUTDOWN_SENTINEL = object()


def _tool_error(message: str) -> str:
    """JSON tool-error envelope.

    Mirrors ``tools.registry.tool_error`` but defined locally so importing
    this module never triggers the heavy tools-registry import chain.
    """
    return json.dumps({"error": message})


SEARCH_SCHEMA = {
    "name": "gbrain_search",
    "description": (
        "Hybrid search across the shared org brain. Returns ranked pages and "
        "facts relevant to the query from long-term organisation memory."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "query": {"type": "string", "description": "What to search for."},
            "limit": {"type": "integer", "description": "Max results (default: 5)."},
        },
        "required": ["query"],
    },
}

RECALL_SCHEMA = {
    "name": "gbrain_recall",
    "description": (
        "Recall a specific page or hot fact from the shared org brain. Use "
        "for direct lookups (a known slug/topic) rather than fuzzy search."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "query": {"type": "string", "description": "The slug, topic, or fact to recall."},
            "limit": {"type": "integer", "description": "Max results (default: 5)."},
        },
        "required": ["query"],
    },
}

PUT_PAGE_SCHEMA = {
    "name": "gbrain_put_page",
    "description": (
        "Write or update a fat-markdown page in the shared org brain. Use to "
        "persist a durable fact, decision, or note other personas should see."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "slug": {"type": "string", "description": "Page slug, e.g. 'decisions/pricing'."},
            "body": {"type": "string", "description": "Markdown body to store at the slug."},
        },
        "required": ["slug", "body"],
    },
}


class _Client:
    """Thin client for GBrain's stateless ``/mcp`` JSON-RPC endpoint."""

    def __init__(self, base_url: str, token: str, timeout: float = 8.0):
        self.base_url = base_url.rstrip("/")
        self.token = token.replace("Bearer ", "").strip()
        self.timeout = timeout
        self._id = 0
        self._id_lock = threading.Lock()
        self._thread_local = threading.local()

    @property
    def endpoint(self) -> str:
        return f"{self.base_url}/mcp"

    def _next_id(self) -> int:
        with self._id_lock:
            self._id += 1
            return self._id

    def _headers(self) -> Dict[str, str]:
        return {
            "Authorization": f"Bearer {self.token}",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "x-sdk-runtime": "hermes-plugin",
        }

    @staticmethod
    def _parse_body(text: str, content_type: str) -> Dict[str, Any]:
        """Parse a StreamableHTTP response that may be plain JSON or SSE."""
        stripped = (text or "").lstrip()
        is_sse = (
            "text/event-stream" in (content_type or "").lower()
            or stripped.startswith("data:")
            or stripped.startswith("event:")
        )
        if is_sse:
            events: List[str] = []
            current_data: List[str] = []
            for raw_line in (text or "").splitlines():
                line = raw_line.strip()
                if not line:
                    if current_data:
                        events.append("\n".join(current_data))
                        current_data = []
                    continue
                if line.startswith("data:"):
                    current_data.append(line[len("data:"):].strip())
            if current_data:
                events.append("\n".join(current_data))
            if not events:
                raise RuntimeError("GBrain SSE response had no data frame")
            last_parsed = None
            for ev in reversed(events):
                if not ev or ev == "[DONE]":
                    continue
                try:
                    parsed = json.loads(ev)
                except json.JSONDecodeError:
                    continue
                if isinstance(parsed, dict) and ("result" in parsed or "error" in parsed):
                    return parsed
                if last_parsed is None:
                    last_parsed = parsed
            if last_parsed is not None:
                return last_parsed
            raise RuntimeError("GBrain SSE response had no valid JSON frame")
        try:
            return json.loads(text)
        except json.JSONDecodeError as exc:
            raise RuntimeError("GBrain response was not valid JSON") from exc

    @staticmethod
    def _extract_content_text(result: Dict[str, Any]) -> Optional[str]:
        content = result.get("content")
        if isinstance(content, list):
            for block in content:
                if isinstance(block, dict) and block.get("type") == "text" and "text" in block:
                    return str(block["text"])
        return None

    def _http_session(self):
        session = getattr(self._thread_local, "session", None)
        if session is None:
            import requests
            session = requests.Session()
            self._thread_local.session = session
        return session

    def call(self, name: str, arguments: Dict[str, Any]) -> Any:
        """Invoke an MCP tool and return the parsed result payload."""
        rpc = {
            "jsonrpc": "2.0",
            "id": self._next_id(),
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        }
        resp = self._http_session().post(
            self.endpoint,
            json=rpc,
            headers=self._headers(),
            timeout=self.timeout,
        )
        if not resp.ok:
            raise RuntimeError(f"GBrain {name} failed ({resp.status_code}): {resp.text[:500]}")

        payload = self._parse_body(resp.text, resp.headers.get("Content-Type", ""))

        if isinstance(payload, dict) and payload.get("error"):
            err = payload["error"]
            msg = err.get("message") if isinstance(err, dict) else str(err)
            raise RuntimeError(f"GBrain {name} error: {msg}")

        result = payload.get("result") if isinstance(payload, dict) else None
        if not isinstance(result, dict):
            return result

        if result.get("isError"):
            detail = self._extract_content_text(result) or str(result)
            raise RuntimeError(f"GBrain {name} tool error: {detail}")

        text = self._extract_content_text(result)
        if text is not None:
            try:
                return json.loads(text)
            except (ValueError, TypeError):
                return text
        if "structuredContent" in result:
            return result["structuredContent"]
        return result

    def volunteer_context(self, window: str) -> Any:
        return self.call("volunteer_context", {"window": window})

    def search(self, query: str, limit: int = 5) -> Any:
        return self.call("search", {"query": query, "limit": limit})

    def recall(self, query: str, limit: int = 5) -> Any:
        return self.call("recall", {"query": query, "limit": limit})

    def put_page(self, slug: str, body: str) -> Any:
        return self.call("put_page", {"slug": slug, "body": body})


class GBrainProvider(MemoryProvider):
    """Shared org-brain memory provider backed by the GBrain MCP server."""

    def __init__(self) -> None:
        self._client: Optional[_Client] = None
        self._session_id: str = ""
        self._lock = threading.Lock()
        self._prefetch_results: Dict[str, Tuple[int, str]] = {}
        self._prefetch_gen: Dict[str, int] = {}
        self._prefetch_threads: Dict[str, threading.Thread] = {}
        self._turn_seq: Dict[str, int] = {}
        self._sync_queue: "queue.Queue[Any]" = queue.Queue(maxsize=_SYNC_QUEUE_MAX)
        self._sync_worker_thread: Optional[threading.Thread] = None

    @property
    def name(self) -> str:
        return "gbrain"

    def is_available(self) -> bool:
        return bool(os.environ.get("GBRAIN_BASE_URL")) and bool(os.environ.get("GBRAIN_MCP_TOKEN"))

    def get_config_schema(self) -> List[Dict[str, Any]]:
        return [
            {
                "key": "base_url",
                "description": "GBrain server base URL",
                "default": _DEFAULT_BASE_URL,
                "env_var": "GBRAIN_BASE_URL",
            },
            {
                "key": "token",
                "description": "Shared org bearer token for the GBrain MCP endpoint",
                "secret": True,
                "required": True,
                "env_var": "GBRAIN_MCP_TOKEN",
            },
        ]

    def initialize(self, session_id: str, **kwargs) -> None:
        base_url = os.environ.get("GBRAIN_BASE_URL", _DEFAULT_BASE_URL) or _DEFAULT_BASE_URL
        token = os.environ.get("GBRAIN_MCP_TOKEN", "")
        self._client = _Client(base_url, token)
        self._session_id = session_id

    def system_prompt_block(self) -> str:
        return (
            "# GBrain Org Memory\n"
            "Active - shared organisation brain (one brain, all personas).\n"
            "Use gbrain_search to find org knowledge, gbrain_recall for direct "
            "lookups, gbrain_put_page to persist durable facts other personas "
            "should see."
        )

    def _resolve_session_id(self, session_id: str = "") -> str:
        return session_id or self._session_id or "default"

    def queue_prefetch(self, query: str, *, session_id: str = "") -> None:
        if not self._client or not query:
            return
        sid = self._resolve_session_id(session_id)
        with self._lock:
            prev = self._prefetch_threads.get(sid)
            gen = self._prefetch_gen.get(sid, 0) + 1
            self._prefetch_gen[sid] = gen
        if prev is not None and prev.is_alive():
            prev.join(timeout=0.5)
        t = threading.Thread(
            target=self._prefetch_worker,
            args=(sid, gen, query),
            name=f"gbrain-prefetch-{sid[:12]}",
            daemon=True,
        )
        with self._lock:
            self._prefetch_threads[sid] = t
        t.start()

    def _prefetch_worker(self, sid: str, gen: int, query: str) -> None:
        from concurrent.futures import ThreadPoolExecutor

        client = self._client
        if not client:
            return

        def fetch_volunteered() -> Optional[str]:
            try:
                text = self._stringify(client.volunteer_context(query))
                return f"[GBrain Volunteered Context]\n{text}" if text else None
            except Exception as exc:
                logger.debug("GBrain volunteer_context failed: %s", exc)
                return None

        def fetch_search() -> Optional[str]:
            try:
                text = self._stringify(client.search(query, limit=5))
                return f"[GBrain Search]\n{text}" if text else None
            except Exception as exc:
                logger.debug("GBrain search prefetch failed: %s", exc)
                return None

        def _close_thread_session() -> None:
            sess = getattr(client._thread_local, "session", None)
            if sess is not None:
                try:
                    sess.close()
                except Exception:
                    pass
                client._thread_local.session = None

        def run_vol() -> Optional[str]:
            try:
                return fetch_volunteered()
            finally:
                _close_thread_session()

        def run_sea() -> Optional[str]:
            try:
                return fetch_search()
            finally:
                _close_thread_session()

        with ThreadPoolExecutor(max_workers=2) as pool:
            f_vol = pool.submit(run_vol)
            f_sea = pool.submit(run_sea)
            parts = [p for p in (f_vol.result(), f_sea.result()) if p]

        with self._lock:
            if self._prefetch_gen.get(sid) == gen:
                self._prefetch_results[sid] = (gen, "\n\n".join(parts))
            while len(self._prefetch_results) > 128:
                oldest_sid = next(iter(self._prefetch_results))
                self._prefetch_results.pop(oldest_sid, None)
                self._prefetch_threads.pop(oldest_sid, None)
                self._prefetch_gen.pop(oldest_sid, None)
            while len(self._prefetch_threads) > 128:
                oldest_sid = next(iter(self._prefetch_threads))
                self._prefetch_threads.pop(oldest_sid, None)
            while len(self._prefetch_gen) > 128:
                oldest_sid = next(iter(self._prefetch_gen))
                self._prefetch_gen.pop(oldest_sid, None)

    def prefetch(self, query: str, *, session_id: str = "") -> str:
        sid = self._resolve_session_id(session_id)
        with self._lock:
            thread = self._prefetch_threads.get(sid)
        if thread is not None and thread.is_alive():
            thread.join(timeout=0.5)
        with self._lock:
            current_thread = self._prefetch_threads.get(sid)
            if current_thread is thread and current_thread is not None and not current_thread.is_alive():
                self._prefetch_threads.pop(sid, None)
            entry = self._prefetch_results.pop(sid, None)
            if not entry:
                return ""
            gen, result = entry
            if gen != self._prefetch_gen.get(sid):
                return ""
            return result

    def _ensure_sync_worker(self) -> None:
        with self._lock:
            if self._sync_worker_thread is not None and self._sync_worker_thread.is_alive():
                return
            worker = threading.Thread(
                target=self._sync_queue_loop,
                name="gbrain-sync-worker",
                daemon=True,
            )
            self._sync_worker_thread = worker
            worker.start()

    def _sync_queue_loop(self) -> None:
        try:
            while True:
                item = self._sync_queue.get()
                try:
                    if item is _SHUTDOWN_SENTINEL:
                        return
                    slug, turn = item
                    self._sync_turn_worker(slug, turn)
                finally:
                    self._sync_queue.task_done()
        finally:
            client = self._client
            if client is not None:
                sess = getattr(client._thread_local, "session", None)
                if sess is not None:
                    try:
                        sess.close()
                    except Exception:
                        pass
                    client._thread_local.session = None

    def sync_turn(
        self,
        user_content: str,
        assistant_content: str,
        *,
        session_id: str = "",
        messages: Optional[List[Dict[str, Any]]] = None,
    ) -> None:
        if not self._client or not user_content:
            return
        sid = self._resolve_session_id(session_id)
        with self._lock:
            seq = self._turn_seq.get(sid, 0) + 1
            self._turn_seq[sid] = seq
            while len(self._turn_seq) > 128:
                oldest_sid = next(iter(self._turn_seq))
                if oldest_sid == sid:
                    break
                self._turn_seq.pop(oldest_sid, None)
        slug = f"sessions/{sid}/turns/{seq:06d}-{uuid.uuid4().hex[:8]}"
        turn = {
            "session_id": sid,
            "turn_index": seq,
            "user": user_content,
            "assistant": assistant_content,
        }
        self._ensure_sync_worker()
        try:
            self._sync_queue.put_nowait((slug, turn))
        except queue.Full:
            logger.warning("GBrain sync_turn queue full; dropping turn %s", slug)

    def _sync_turn_worker(self, slug: str, turn: Dict[str, Any]) -> None:
        try:
            client = self._client
            if not client:
                return
            body = json.dumps(turn, ensure_ascii=False, indent=2)
            client.put_page(slug=slug, body=body)
        except Exception as exc:
            logger.debug("GBrain sync_turn failed (best-effort): %s", exc)

    def get_tool_schemas(self) -> List[Dict[str, Any]]:
        return [SEARCH_SCHEMA, RECALL_SCHEMA, PUT_PAGE_SCHEMA]

    def handle_tool_call(self, tool_name: str, args: Dict[str, Any], **kwargs) -> str:
        if not self._client:
            return _tool_error("GBrain not initialized")
        try:
            return json.dumps(self._dispatch(tool_name, args))
        except Exception as exc:
            return _tool_error(str(exc))

    def _dispatch(self, tool_name: str, args: Dict[str, Any]) -> Any:
        c = self._client

        if tool_name == "gbrain_search":
            return c.search(args.get("query", ""), int(args.get("limit", 5) or 5))

        if tool_name == "gbrain_recall":
            return c.recall(args.get("query", ""), int(args.get("limit", 5) or 5))

        if tool_name == "gbrain_put_page":
            return c.put_page(args.get("slug", ""), args.get("body", ""))

        raise RuntimeError(f"Unknown GBrain tool: {tool_name}")

    @staticmethod
    def _stringify(payload: Any) -> str:
        if payload is None:
            return ""
        if isinstance(payload, str):
            return payload.strip()
        try:
            return json.dumps(payload, ensure_ascii=False).strip()
        except (TypeError, ValueError):
            return str(payload).strip()

    def shutdown(self) -> None:
        with self._lock:
            threads = list(self._prefetch_threads.values())
            worker = self._sync_worker_thread
        for t in threads:
            if t.is_alive():
                t.join(timeout=1.0)
        if worker is not None and worker.is_alive():
            try:
                self._sync_queue.put(_SHUTDOWN_SENTINEL, timeout=1.0)
            except queue.Full:
                pass
            worker.join(timeout=5.0)


def register(ctx) -> None:
    """Register GBrain as a memory provider plugin."""
    ctx.register_memory_provider(GBrainProvider())
