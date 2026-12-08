export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

import {
  liteNoStoreJson,
  requireLiteAgentBrowserAccess,
} from "@/lib/lite-agents/browser-access";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import {
  getByokProviderPreset,
  readOwnerByokVaultKey,
  verifyLiteByokCredentials,
  type LiteByokProviderId,
  type LiteByokWire,
} from "@/lib/lite-agents/byok-providers";

const MAX_BODY_BYTES = 16 * 1024;

export async function POST(request: Request) {
  const access = await requireLiteAgentBrowserAccess(request, {
    routeKey: "lite_agent_byok_verify",
    kind: "write",
    rateLimit: { limit: 15, windowMs: 60_000 },
  });
  if (!access.ok) return access.response;

  const bounded = await readBoundedText(request, MAX_BODY_BYTES);
  if (!bounded.ok) {
    return liteNoStoreJson(
      { ok: false, code: bounded.status === 413 ? "body_too_large" : "invalid_json", error: bounded.error },
      bounded.status,
    );
  }
  const rawText = bounded.text;
  let body: Record<string, unknown>;
  try {
    const parsed = rawText ? JSON.parse(rawText) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return liteNoStoreJson({ ok: false, code: "invalid_json", error: "Invalid request payload." }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return liteNoStoreJson({ ok: false, code: "invalid_json", error: "Invalid JSON body." }, 400);
  }

  let providerId: LiteByokProviderId;
  let apiKey: string;
  let baseUrl: string | undefined = typeof body.baseUrl === "string" ? body.baseUrl : undefined;
  let wire: LiteByokWire | undefined =
    body.wire === "anthropic" ? "anthropic" : body.wire === "openai" ? "openai" : undefined;
  const model = typeof body.model === "string" ? body.model : undefined;

  if (typeof body.vaultKeyId === "string" && body.vaultKeyId.trim()) {
    const saved = await readOwnerByokVaultKey(access.userId, body.vaultKeyId.trim());
    if (!saved.ok) {
      return liteNoStoreJson({ ok: false, code: saved.code, error: saved.error }, saved.status);
    }
    providerId = saved.key.providerId;
    apiKey = saved.key.headerValue;
    baseUrl = undefined;
    wire = undefined;
  } else {
    const preset = getByokProviderPreset(body.providerId);
    if (!preset) {
      return liteNoStoreJson({ ok: false, code: "own_key_provider_invalid", error: "Choose a supported model provider." }, 400);
    }
    if (typeof body.apiKey !== "string" || !body.apiKey.trim()) {
      return liteNoStoreJson({ ok: false, code: "own_key_api_key_invalid", error: "Paste your API key first." }, 400);
    }
    providerId = preset.id;
    apiKey = body.apiKey.trim();
  }

  const verified = await verifyLiteByokCredentials({
    providerId,
    wire,
    baseUrl,
    apiKey,
    model,
  });

  if (!verified.ok) {
    return liteNoStoreJson({ ok: false, code: verified.code, error: verified.error }, verified.status);
  }

  return liteNoStoreJson(verified, 200);
}
