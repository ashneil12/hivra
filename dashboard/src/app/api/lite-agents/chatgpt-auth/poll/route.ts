export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import {
  liteNoStoreJson,
  requireLiteAgentBrowserAccess,
} from "@/lib/lite-agents/browser-access";
import { pollLiteCodexDeviceAuth } from "@/lib/lite-agents/codex-inference";
import { readBoundedText } from "@/lib/mcp/bounded-body";

const MAX_BODY_BYTES = 4 * 1024;

export async function POST(request: Request) {
  const access = await requireLiteAgentBrowserAccess(request, {
    routeKey: "lite_agent_chatgpt_auth_poll",
    kind: "write",
    rateLimit: { limit: 30, windowMs: 60_000 },
  });
  if (!access.ok) return access.response;

  const bounded = await readBoundedText(request, MAX_BODY_BYTES);
  if (!bounded.ok) {
    return liteNoStoreJson({ error: bounded.status === 413 ? "body_too_large" : "invalid_json" }, bounded.status);
  }
  const rawText = bounded.text;
  let parsed: Record<string, unknown>;
  try {
    const json = rawText ? JSON.parse(rawText) : {};
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      return liteNoStoreJson({ error: "invalid_json" }, 400);
    }
    parsed = json as Record<string, unknown>;
  } catch {
    return liteNoStoreJson({ error: "invalid_json" }, 400);
  }

  const stateToken = typeof parsed.stateToken === "string" ? parsed.stateToken.trim() : "";
  if (!stateToken) {
    return liteNoStoreJson({ error: "invalid_auth_state" }, 400);
  }

  const result = await pollLiteCodexDeviceAuth(access.userId, stateToken);
  if (!result.ok) {
    return liteNoStoreJson({ error: result.error }, result.status);
  }
  if (result.status === "connected") {
    return liteNoStoreJson({
      status: "connected",
      defaultModel: result.defaultModel,
      models: result.models,
      source: result.source,
    });
  }
  return liteNoStoreJson({ status: result.status });
}
