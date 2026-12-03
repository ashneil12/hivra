// Pure helper logic for /tools/agent-webhook-debugger.
//
// Pairs Hivra's keyless, zero-CAPTCHA /api/public/echo endpoint with sample
// webhook payloads, copyable curl commands, a zero-dependency local webhook
// catcher (Python 3 or Node.js), and offline HMAC-SHA256 verification.

import { PUBLIC_START_HREF } from "@/lib/public-start";

export const WEBHOOK_DEBUGGER_FACTS = {
  lastVerified: "2026-10-05",
  sources: [
    {
      label: "GitHub webhook signature validation (HMAC-SHA256)",
      url: "https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries",
    },
    {
      label: "Stripe webhook signature verification documentation",
      url: "https://docs.stripe.com/webhooks/signature",
    },
  ],
  maxEchoBytes: 32 * 1024,
  rateLimitPerMinute: 30,
} as const;

export const WEBHOOK_PRESETS = ["github-push", "stripe-invoice", "telegram-update", "custom-json"] as const;
export type WebhookPreset = (typeof WEBHOOK_PRESETS)[number];

export const CATCHER_RUNTIMES = ["python", "node"] as const;
export type CatcherRuntime = (typeof CATCHER_RUNTIMES)[number];

export const WEBHOOK_PRESET_SPECS: Record<
  WebhookPreset,
  { label: string; eventHeader: string; payload: string }
> = {
  "github-push": {
    label: "GitHub push event",
    eventHeader: "X-GitHub-Event: push",
    payload: JSON.stringify(
      {
        ref: "refs/heads/canary",
        repository: { full_name: "acme/agent-worker" },
        commits: [{ id: "6d13075", message: "fix: guard retry loop" }],
      },
      null,
      2,
    ),
  },
  "stripe-invoice": {
    label: "Stripe invoice.paid event",
    eventHeader: "X-Webhook-Source: stripe-test",
    payload: JSON.stringify(
      {
        id: "evt_test_12345",
        type: "invoice.paid",
        data: { object: { amount_paid: 999, currency: "usd", status: "paid" } },
      },
      null,
      2,
    ),
  },
  "telegram-update": {
    label: "Telegram bot update",
    eventHeader: "X-Webhook-Source: telegram",
    payload: JSON.stringify(
      {
        update_id: 901234,
        message: { chat: { id: 42 }, text: "/status" },
      },
      null,
      2,
    ),
  },
  "custom-json": {
    label: "Minimal agent JSON ping",
    eventHeader: "X-Agent-Task: smoke-check",
    payload: JSON.stringify({ agent: "claude-code", status: "ready", step: 1 }, null, 2),
  },
};

export interface WebhookDebuggerInput {
  preset: WebhookPreset;
  runtime: CatcherRuntime;
  port: number;
}

export const WEBHOOK_DEBUGGER_DEFAULTS: WebhookDebuggerInput = {
  preset: "github-push",
  runtime: "python",
  port: 8787,
};

export function clampPort(value: number): number {
  if (!Number.isFinite(value)) return WEBHOOK_DEBUGGER_DEFAULTS.port;
  return Math.min(65535, Math.max(1024, Math.round(value)));
}

export function buildEchoCurl(preset: WebhookPreset, origin = "https://hivra.cloud"): string {
  const spec = WEBHOOK_PRESET_SPECS[preset];
  const compact = JSON.stringify(JSON.parse(spec.payload));
  return [
    `curl -sS -X POST "${origin}/api/public/echo?preset=${preset}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "${spec.eventHeader}" \\`,
    `  -d '${compact}'`,
  ].join("\n");
}

export function buildLocalCatcherScript(runtime: CatcherRuntime, rawPort: number): string {
  const port = clampPort(rawPort);
  if (runtime === "node") {
    return [
      `node -e '`,
      `const http = require("http"), crypto = require("crypto");`,
      `http.createServer((req, res) => {`,
      `  const chunks = [];`,
      `  req.on("data", (c) => chunks.push(c));`,
      `  req.on("end", () => {`,
      `    const body = Buffer.concat(chunks);`,
      `    const sha256 = crypto.createHash("sha256").update(body).digest("hex");`,
      `    console.log(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, sha256, body: body.toString("utf8") }, null, 2));`,
      `    res.writeHead(200, { "Content-Type": "application/json" });`,
      `    res.end(JSON.stringify({ ok: true, bytes: body.length, sha256 }));`,
      `  });`,
      `}).listen(${port}, "127.0.0.1", () => console.error("Listening on http://127.0.0.1:${port}"));`,
      `'`,
    ].join("\n");
  }
  return [
    `python3 -c '`,
    `import hashlib, json, http.server`,
    `class H(http.server.BaseHTTPRequestHandler):`,
    `  def do_POST(self):`,
    `    n = int(self.headers.get("Content-Length", 0))`,
    `    body = self.rfile.read(n)`,
    `    digest = hashlib.sha256(body).hexdigest()`,
    `    print(json.dumps({"method": "POST", "path": self.path, "headers": dict(self.headers), "sha256": digest, "body": body.decode("utf-8", "replace")}, indent=2), flush=True)`,
    `    self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers()`,
    `    self.wfile.write(json.dumps({"ok": True, "bytes": len(body), "sha256": digest}).encode())`,
    `  def log_message(self, *a): pass`,
    `http.server.HTTPServer(("127.0.0.1", ${port}), H).serve_forever()`,
    `'`,
  ].join("\n");
}

export function formatWebhookSummary(
  input: WebhookDebuggerInput,
  shareUrl: string,
): string {
  return [
    `Agent Webhook & HTTP Echo Debugger (${WEBHOOK_PRESET_SPECS[input.preset].label}):`,
    `Keyless echo endpoint: https://hivra.cloud/api/public/echo (32 KiB max, 30 req/min, cookies & auth stripped)`,
    `Local catcher runtime: ${input.runtime} on 127.0.0.1:${clampPort(input.port)}`,
    shareUrl,
  ].join("\n");
}

export const WEBHOOK_DEBUGGER_CTA = {
  body: "Need a persistent Linux computer where your agent can receive real webhooks and run background jobs without laptop sleep? Hivra starts at $9.99 a month for 2 vCPU and 4 GB, not paused for inactivity.",
  href: PUBLIC_START_HREF,
  linkLabel: "Start on the $9.99 plan",
} as const;
