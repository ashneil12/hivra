// Request signing for the Lite agent Worker (services/lite-agent-worker).
// Restated from the Worker's `signedMessage` on purpose: the two sides are
// deployed separately and the Worker's tests sign with the same formula.

import crypto from "node:crypto";

export const LITE_SIGNATURE_VERSION = "lite|v1";
export const LITE_MANAGED_QA_SIGNATURE_VERSION = "lite-managed-qa|v1";
export const LITE_MANAGED_QA_CALLBACK_PATH = "/api/internal/lite-managed-qa";
export const LITE_BRAIN_SIGNATURE_VERSION = "lite-brain|v1";
export const LITE_BRAIN_CALLBACK_PATH = "/api/internal/lite-brain";
export const LITE_CHAT_SIGNATURE_VERSION = "lite-chat|v1";
export const LITE_CHAT_CALLBACK_PATH = "/api/internal/lite-chat";
export const LITE_COMPUTE_SIGNATURE_VERSION = "lite-compute|v1";
export const LITE_COMPUTE_CALLBACK_PATH = "/api/internal/lite-compute";
export const DEFAULT_LITE_MANAGED_VENICE_MODEL = "deepseek-v4-1-flash";
export const LITE_INFERENCE_SIGNATURE_VERSION = "lite-inference|v1";
export const LITE_INFERENCE_CALLBACK_PATH = "/api/internal/lite-inference";
export const LITE_SEARCH_SIGNATURE_VERSION = "lite-search|v1";
export const LITE_SEARCH_CALLBACK_PATH = "/api/internal/lite-search";
export const LITE_NOTIFY_SIGNATURE_VERSION = "lite-notify|v1";
export const LITE_NOTIFY_CALLBACK_PATH = "/api/internal/lite-notify";
export const LITE_APPS_SIGNATURE_VERSION = "lite-apps|v1";
export const LITE_APPS_CALLBACK_PATH = "/api/internal/lite-apps";
export const LITE_MANAGED_QA_MAX_PROMPT = 1_000;

export function liteSignedMessage(
  method: string,
  path: string,
  account: string,
  timestamp: string,
  body: string,
  version = LITE_SIGNATURE_VERSION,
  agentId?: string | null,
): string {
  const bodySha256 = crypto.createHash("sha256").update(body, "utf8").digest("hex");
  const base = `${version}|${method.toUpperCase()}|${path}|${account}|${timestamp}|${bodySha256}`;
  return agentId ? `${base}|${agentId}` : base;
}

export function liteSignatureHeaders(
  secret: string,
  method: string,
  path: string,
  account: string,
  body: string,
  nowMs: number = Date.now(),
  version = LITE_SIGNATURE_VERSION,
  agentId?: string | null,
): Record<string, string> {
  const timestamp = String(Math.floor(nowMs / 1000));
  const signature = crypto
    .createHmac("sha256", secret)
    .update(liteSignedMessage(method, path, account, timestamp, body, version, agentId))
    .digest("hex");
  return {
    "x-hivra-account": account,
    ...(agentId ? { "x-hivra-agent": agentId, "x-hivra-signature-agent-bound": "1" } : {}),
    "x-hivra-timestamp": timestamp,
    "x-hivra-signature": signature,
  };
}

const ID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const ANY_UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/**
 * The Worker routes a browser may reach through Hivra, by method. Anything else
 * is refused before it is signed, so the proxy can never be pointed elsewhere.
 */
const ALLOWED: Array<[method: string, pattern: RegExp]> = [
  ["GET", /^\/v1\/me$/],
  ["POST", /^\/v1\/agents$/],
  ["GET", new RegExp(`^/v1/agents/${ID}$`)],
  ["PATCH", new RegExp(`^/v1/agents/${ID}$`)],
  ["DELETE", new RegExp(`^/v1/agents/${ID}$`)],
  ["POST", new RegExp(`^/v1/agents/${ID}/sessions$`)],
  ["GET", new RegExp(`^/v1/agents/${ID}/sessions/${ID}$`)],
  ["DELETE", new RegExp(`^/v1/agents/${ID}/sessions/${ID}$`)],
  ["POST", new RegExp(`^/v1/agents/${ID}/sessions/${ID}/(?:(?:managed|own-key)-)?messages$`)],
  ["GET", new RegExp(`^/v1/agents/${ID}/tasks$`)],
  ["POST", new RegExp(`^/v1/agents/${ID}/tasks/${ID}/(?:approve|cancel)$`)],
  ["POST", new RegExp(`^/v1/agents/${ID}/own-key/verify$`)],
  ["POST", new RegExp(`^/v1/agents/${ID}/cua-grants/${ANY_UUID}/revoke$`, "i")],
  ["GET", new RegExp(`^/v1/agents/${ID}/schedules$`)],
  ["POST", new RegExp(`^/v1/agents/${ID}/schedules$`)],
  ["PATCH", new RegExp(`^/v1/agents/${ID}/schedules/${ID}$`)],
  ["DELETE", new RegExp(`^/v1/agents/${ID}/schedules/${ID}$`)],
  ["POST", new RegExp(`^/v1/agents/${ID}/schedules/${ID}/run$`)],
  ["GET", new RegExp(`^/v1/agents/${ID}/watches$`)],
  ["POST", new RegExp(`^/v1/agents/${ID}/watches$`)],
  ["PATCH", new RegExp(`^/v1/agents/${ID}/watches/${ID}$`)],
  ["DELETE", new RegExp(`^/v1/agents/${ID}/watches/${ID}$`)],
  ["POST", new RegExp(`^/v1/agents/${ID}/watches/${ID}/check$`)],
  ["POST", new RegExp(`^/v1/agents/${ID}/proactive/check$`)],
];

export function isAllowedLiteRoute(method: string, path: string): boolean {
  const upper = method.toUpperCase();
  return ALLOWED.some(([m, pattern]) => m === upper && pattern.test(path));
}
