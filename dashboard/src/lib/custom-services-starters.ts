import type { CustomServiceStarter } from "./custom-services";

export function buildStarterServiceFile(starter: CustomServiceStarter): {
  filename: string;
  content: string;
} {
  if (starter === "python-sqlite") {
    return {
      filename: "server.py",
      content: `#!/usr/bin/env python3
"""Zero-dependency persistent HTTP + SQLite starter for Hivra Custom Services."""
from contextlib import closing
import json
import os
import sqlite3
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8100"))
SERVICE_SLUG = os.environ.get("HIVRA_SERVICE_SLUG", "service")
DATA_DIR = Path(os.environ.get("HIVRA_SERVICE_DATA_DIR", "/workspace/services/" + SERVICE_SLUG + "/data"))
DATA_DIR.mkdir(parents=True, exist_ok=True)
DB_PATH = DATA_DIR / "data.db"


def get_db():
    conn = sqlite3.connect(str(DB_PATH), timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    return conn


with closing(get_db()) as _conn:
    with _conn:
        _conn.execute(
            """
            CREATE TABLE IF NOT EXISTS items (
                id TEXT PRIMARY KEY,
                payload TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            )
            """
        )


class Handler(BaseHTTPRequestHandler):
    def _send_json(self, status, body):
        raw = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path in ("", "/", "/health"):
            self._send_json(200, {"ok": True, "service": SERVICE_SLUG, "db": str(DB_PATH)})
            return
        if parsed.path == "/items":
            with closing(get_db()) as conn:
                rows = conn.execute(
                    "SELECT id, payload, updated_at FROM items ORDER BY updated_at DESC"
                ).fetchall()
            items = [
                {"id": r["id"], "payload": json.loads(r["payload"]), "updatedAt": r["updated_at"]}
                for r in rows
            ]
            self._send_json(200, {"items": items})
            return
        self._send_json(404, {"error": "not_found"})

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path != "/items":
            self._send_json(404, {"error": "not_found"})
            return
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            self._send_json(400, {"error": "invalid_content_length"})
            return
        if length < 0:
            self._send_json(400, {"error": "invalid_content_length"})
            return
        if length > 1024 * 1024:
            self._send_json(413, {"error": "payload_too_large"})
            return
        raw = self.rfile.read(length) if length > 0 else b""
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(400, {"error": "invalid_json"})
            return
        if not isinstance(body, dict):
            self._send_json(400, {"error": "expected_json_object"})
            return
        item_id = str(body.get("id") or uuid.uuid4())
        now = int(time.time())
        with closing(get_db()) as conn:
            with conn:
                conn.execute(
                    "INSERT OR REPLACE INTO items (id, payload, updated_at) VALUES (?, ?, ?)",
                    (item_id, json.dumps(body), now),
                )
        self._send_json(201, {"id": item_id, "payload": body, "updatedAt": now})

    def do_DELETE(self):
        parsed = urlparse(self.path)
        if not parsed.path.startswith("/items/"):
            self._send_json(404, {"error": "not_found"})
            return
        item_id = parsed.path[len("/items/"):].strip("/")
        if not item_id:
            self._send_json(400, {"error": "missing_id"})
            return
        with closing(get_db()) as conn:
            with conn:
                cur = conn.execute("DELETE FROM items WHERE id = ?", (item_id,))
        self._send_json(200, {"deleted": cur.rowcount > 0, "id": item_id})


if __name__ == "__main__":
    print(f"[{SERVICE_SLUG}] listening on {HOST}:{PORT} (db={DB_PATH})", flush=True)
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
`,
    };
  }

  return {
    filename: "server.js",
    content: `#!/usr/bin/env node
// Zero-dependency persistent Node.js HTTP starter for Hivra Custom Services.
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");

const HOST = process.env.HOST || "0.0.0.0";
const PORT = Number(process.env.PORT || 8100);
const SERVICE_SLUG = process.env.HIVRA_SERVICE_SLUG || "service";
const DATA_DIR = process.env.HIVRA_SERVICE_DATA_DIR || ("/workspace/services/" + SERVICE_SLUG + "/data");
fs.mkdirSync(DATA_DIR, { recursive: true });
const STORE_PATH = path.join(DATA_DIR, "items.json");

function readItems() {
  try {
    return JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
  } catch {
    return [];
  }
}

function writeItems(items) {
  const tmp = STORE_PATH + "." + process.pid + "." + crypto.randomUUID() + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(items, null, 2), "utf8");
  fs.renameSync(tmp, STORE_PATH);
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
    return sendJson(res, 200, { ok: true, service: SERVICE_SLUG, store: STORE_PATH });
  }
  if (req.method === "GET" && url.pathname === "/items") {
    return sendJson(res, 200, { items: readItems() });
  }
  if (req.method === "POST" && url.pathname === "/items") {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on("data", (c) => {
      if (tooLarge) return;
      total += c.length;
      if (total > 1024 * 1024) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (tooLarge) {
        return sendJson(res, 413, { error: "payload_too_large" });
      }
      try {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          return sendJson(res, 400, { error: "expected_json_object" });
        }
        const item = { id: payload.id || crypto.randomUUID(), payload, updatedAt: Math.floor(Date.now() / 1000) };
        const items = readItems().filter((entry) => entry.id !== item.id);
        items.unshift(item);
        writeItems(items);
        return sendJson(res, 201, item);
      } catch {
        return sendJson(res, 400, { error: "invalid_json" });
      }
    });
    return;
  }
  return sendJson(res, 404, { error: "not_found" });
});

server.listen(PORT, HOST, () => {
  console.log("[" + SERVICE_SLUG + "] listening on " + HOST + ":" + PORT + " (store=" + STORE_PATH + ")");
});
`,
  };
}
