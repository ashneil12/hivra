const MIN_SECRET_LENGTH = 32;
const APPS_TIMEOUT_MS = 22_000;
const APPS_SIGNATURE_VERSION = "lite-apps|v1";
const encoder = new TextEncoder();

export interface AppsConfig {
  url: string;
  pathname: string;
  secret: string;
}

export function resolveAppsConfig(env: {
  APPS_BRIDGE_URL?: string;
  LITE_AGENT_SECRET?: string;
}): AppsConfig | null {
  const rawUrl = env.APPS_BRIDGE_URL?.trim();
  const secret = env.LITE_AGENT_SECRET?.trim();
  if (!rawUrl || !secret || secret.length < MIN_SECRET_LENGTH) return null;
  try {
    const parsed = new URL(rawUrl);
    const isLocalHttp =
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
    if (parsed.protocol !== "https:" && !isLocalHttp) {
      return null;
    }
    return {
      url: parsed.toString(),
      pathname: parsed.pathname,
      secret,
    };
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

export async function callAppsBridge(
  config: AppsConfig,
  input: {
    account: string;
    agentId: string;
    payload: Record<string, unknown>;
    timeoutMs?: number;
  },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const body = JSON.stringify(input.payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const digest = await sha256Hex(body);
  const signature = await hmacHex(
    config.secret,
    `${APPS_SIGNATURE_VERSION}|POST|${config.pathname}|${input.account}|${timestamp}|${digest}`,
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
    body,
    signal: AbortSignal.timeout(input.timeoutMs ?? APPS_TIMEOUT_MS),
  });

  const parsed = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body: parsed };
}
