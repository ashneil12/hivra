/**
 * Signed bridge client from `services/lite-agent-worker` to Hivra's Shared Memory
 * + GBrain MCP Gateway (`POST /api/internal/lite-brain`).
 *
 * Uses the existing `LITE_AGENT_SECRET` with `lite-brain|v1` HMAC-SHA256 signing
 * (matching `dashboard/src/lib/lite-agents/signing.ts`). Zero extra secrets to
 * rotate or sync. When the owner has opted into Shared Memory, every read/write
 * routes transparently to Tier A (`hivra_pg`) or Tier B (`gbrain`).
 */

const MIN_SECRET_LENGTH = 32;
const BRAIN_TIMEOUT_MS = 15_000;
const BRAIN_SIGNATURE_VERSION = "lite-brain|v1";
const encoder = new TextEncoder();

export type BrainBackend = "gbrain" | "hivra_pg";

export interface BrainConfig {
  url: string;
  pathname: string;
  secret: string;
}

export interface BrainBridgeResponse {
  optedIn: boolean;
  revoked?: boolean;
  backend: BrainBackend | null;
  rpc: {
    result?: {
      content?: Array<{ type?: string; text?: string }>;
      isError?: boolean;
    };
    error?: { code?: number; message?: string };
  } | null;
}

export function resolveBrainConfig(env: {
  BRAIN_BRIDGE_URL?: string;
  LITE_AGENT_SECRET?: string;
}): BrainConfig | null {
  const rawUrl = env.BRAIN_BRIDGE_URL?.trim();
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

export async function callBrainBridge(
  config: BrainConfig,
  input: {
    account: string;
    agentId: string;
    tool: string;
    args?: Record<string, unknown>;
  },
): Promise<BrainBridgeResponse> {
  const body = JSON.stringify({
    rpc: {
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "tools/call",
      params: {
        name: input.tool,
        arguments: input.args ?? {},
      },
    },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const digest = await sha256Hex(body);
  const signature = await hmacHex(
    config.secret,
    `${BRAIN_SIGNATURE_VERSION}|POST|${config.pathname}|${input.account}|${timestamp}|${digest}`,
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
    signal: AbortSignal.timeout(BRAIN_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(`brain bridge failed (${res.status})`);
  }

  const parsed = (await res.json()) as Partial<BrainBridgeResponse>;
  return {
    optedIn: parsed.optedIn === true,
    revoked: parsed.revoked === true,
    backend:
      parsed.backend === "gbrain" || parsed.backend === "hivra_pg"
        ? parsed.backend
        : null,
    rpc: parsed.rpc ?? null,
  };
}

export function extractBrainToolText(rpc: BrainBridgeResponse["rpc"]): string {
  if (!rpc) return "";
  if (rpc.error?.message) return `error: ${rpc.error.message}`;
  const blocks = Array.isArray(rpc.result?.content) ? rpc.result.content : [];
  const text = blocks
    .map((block) => (typeof block?.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
  if (text) return text;
  return JSON.stringify(rpc.result ?? {});
}
