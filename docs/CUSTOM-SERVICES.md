# Custom Services on Pro Hermes Computers

Pro, Power, and Command Hermes computers can host up to **5 custom HTTPS services** (such as a personal task-sync API, webhook receiver, or SQLite backend) right on your existing computer at no extra hosting cost.

## 60-Second Quick Start

1. Open your Hermes computer's **Console → Configuration → Custom Services** panel.
2. Click **Quick-start Python + SQLite API** (or **Add service** and choose a preset):
   - **Python + SQLite Starter** — zero-dependency Python 3 server with `GET /health`, `GET /items`, `POST /items`, and `DELETE /items/<id>` backed by SQLite WAL in `$HIVRA_SERVICE_DATA_DIR/data.db`.
   - **Node.js Starter** — zero-dependency Node.js HTTP server with `GET /health` and `/items` stored in `$HIVRA_SERVICE_DATA_DIR/items.json`.
   - **FastAPI + uv** — runs `uv run uvicorn app:app --host 0.0.0.0 --port <port>`.
   - **Custom command** — bring any language or framework under `/workspace`.
3. Choose a **Service name** (e.g. `Task Sync`), **URL slug** (e.g. `task-sync`), and **Container port** (e.g. `8100`).
4. Click **Create & expose service**.
5. Copy your **one-time scoped bearer token** (`hsvc_...`) and HTTPS URL (`https://<your-gateway>/services/task-sync`).

> **Existing Pro computers:** The first time you add a supervised background service on an older Pro computer, Hivra runs a one-time ~1 minute runtime upgrade to mount the service supervisor. Subsequent edits, restarts, and additions apply live without restarting your agent.

## Ask Hermes to Build or Extend It

Click **Copy prompt for Hermes** on any service card and paste it into Hermes Chat. Your agent can write or update your server code directly inside `/workspace/services/<slug>`. After editing code, click **Restart** on the service card to relaunch the background process within ~10 seconds.

## Connecting from Your App

Send your scoped service token in the `Authorization: Bearer <token>` header (or `X-Hivra-Service-Token: <token>`). Hivra strips the `/services/<slug>` prefix before forwarding to your process.

### cURL
```bash
curl -H "Authorization: Bearer hsvc_..." https://<your-gateway>/services/task-sync/health
```

### Swift (macOS / iOS)
```swift
var request = URLRequest(url: URL(string: "https://<your-gateway>/services/task-sync/health")!)
request.setValue("Bearer hsvc_...", forHTTPHeaderField: "Authorization")
let (data, _) = try await URLSession.shared.data(for: request)
```

### JavaScript
```js
const res = await fetch("https://<your-gateway>/services/task-sync/health", {
  headers: { Authorization: "Bearer hsvc_..." },
});
console.log(await res.json());
```

### Python
```python
import requests
res = requests.get(
    "https://<your-gateway>/services/task-sync/health",
    headers={"Authorization": "Bearer hsvc_..."},
)
print(res.json())
```

## Security & Isolation

- **Service-only access:** A custom service token (`hsvc_...`) only authenticates `/services/<slug>` and `/services/<slug>/*`. It returns `401` against `/api/*`, `/desktop/*`, `/dash/*`, and other custom services.
- **Dashboard isolation:** Your main agent dashboard token cannot access custom services, and Hivra strips `Authorization`, `X-Hivra-Service-Token`, and `Cookie` headers before proxying upstream.
- **Scrubbed environment:** Supervised background processes receive only safe runtime/toolchain environment variables plus `HOST=0.0.0.0`, `PORT`, `HIVRA_SERVICE_SLUG`, `HIVRA_SERVICE_PREFIX`, and `HIVRA_SERVICE_DATA_DIR`. Agent LLM keys, dashboard passwords, and messaging tokens are never passed to custom services.
- **Token rotation:** Use **Rotate token** on any service card to immediately revoke the old token and issue a new one.

## Persistence Across Restarts & Updates

- **Databases & code:** Store SQLite databases and files in `/workspace` (recommended: `$HIVRA_SERVICE_DATA_DIR`, which defaults to `/workspace/services/<slug>/data`) or `/home/hermes/.hermes`. Both volumes persist across container restarts, VM reboots, and Hermes updates, and are included in Pro daily backups.
- **Background process:** Any enabled service with a **Start command** is automatically supervised, restarted on crash (with escalating backoff), gracefully stopped on shutdown so SQLite flushes cleanly, and restarted automatically after reboots and updates.

## Troubleshooting

- **502 Bad Gateway / `LOCALHOST ONLY`:** Make sure your server binds `0.0.0.0:<port>` (or reads `$HOST` and `$PORT`), not `127.0.0.1`.
- **Logs:** Click **Check status & logs** in the Custom Services panel, or inspect `~/.hermes/logs/custom-service-<slug>.log`.
- **Reserved ports:** Ports `6080`, `8642`, `8650–8670`, `8787–8789`, `9090`, `9119`, `9223`, and `9224` are reserved for internal Hermes services. Use `8100`, `3000`, `4000`, etc.

## Option 3: Let your local agent set it up via Hivra MCP

Any MCP-compatible agent on your computer (**Claude Code, Cursor, Codex, Windsurf, Antigravity, OpenCode, or Hermes**) can discover your Hermes computer, create and probe Custom Services, and return your scoped HTTPS URL and token automatically:

1. Open **Settings → Connect External Agents** (`/dashboard/settings/agents`) in Hivra and click **Create Agent Key** (choose the **Standard** preset).
2. Paste the generated config into your agent — for example in Claude Code:
   ```bash
   claude mcp add --transport http hivra https://hivra.cloud/api/cli/mcp \
     --header "Authorization: Bearer hvu_..."
   ```
3. Ask your agent: *"Find my running Pro Hermes computer, create a Python + SQLite custom service at `/services/tasks` on port 8100 with the starter template, verify it is listening, and give me the endpoint URL and auth token."*

You can also use the direct REST endpoints (`/api/cli/instances` and `/api/cli/instances/:id/custom-services`) or `@hivra/cli` (`hivra instances` / `hivra services create --instance <name> ...`). Revoke any agent key at any time from **Settings → Connect External Agents**.
