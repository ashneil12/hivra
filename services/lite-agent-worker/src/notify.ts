const MIN_SECRET_LENGTH = 32;
const NOTIFY_TIMEOUT_MS = 10_000;
const NOTIFY_SIGNATURE_VERSION = "lite-notify|v1";
const encoder = new TextEncoder();

export interface NotifyConfig {
  url: string;
  pathname: string;
  secret: string;
}

export function resolveNotifyConfig(env: {
  NOTIFY_BRIDGE_URL?: string;
  LITE_AGENT_SECRET?: string;
}): NotifyConfig | null {
  const rawUrl = env.NOTIFY_BRIDGE_URL?.trim();
  const secret = env.LITE_AGENT_SECRET?.trim();
  if (!rawUrl || !secret || secret.length < MIN_SECRET_LENGTH) return null;
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== "https:" &&
      parsed.hostname !== "127.0.0.1" &&
      parsed.hostname !== "localhost"
    ) {
      return null;
    }
    return { url: parsed.toString(), pathname: parsed.pathname, secret };
  } catch {
    return null;
  }
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

async function hmacHex(key: string, message: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message)));
}

export async function callNotifyBridge(
  config: NotifyConfig,
  input: {
    account: string;
    agentId: string;
    title: string;
    body: string;
    tag?: string;
  },
): Promise<{ ok: boolean; status: number }> {
  const payload = JSON.stringify({
    title: input.title,
    body: input.body,
    ...(input.tag ? { tag: input.tag } : {}),
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const digest = await sha256Hex(payload);
  const signature = await hmacHex(
    config.secret,
    `${NOTIFY_SIGNATURE_VERSION}|POST|${config.pathname}|${input.account}|${timestamp}|${digest}`,
  );
  const res = await fetch(config.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hivra-account": input.account,
      "x-hivra-agent": input.agentId,
      "x-hivra-timestamp": timestamp,
      "x-hivra-signature": signature,
    },
    body: payload,
    signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
  });
  return { ok: res.ok, status: res.status };
}
