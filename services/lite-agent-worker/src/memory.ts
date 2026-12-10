/**
 * Shared memory client for services/memory-worker (OptMem + UniiChat
 * binary-tree hierarchical memory).
 *
 * Uses the same `memory|v1` HMAC-SHA256 signing formula as dashboard's
 * `lib/memory/signing.ts` to mint a revocable per-agent Bearer key (`hm_...`),
 * then calls `/v1/*` endpoints directly with that key.
 */

const MIN_SECRET_LENGTH = 32;
const MEMORY_TIMEOUT_MS = 15_000;
const encoder = new TextEncoder();

export interface MemoryConfig {
  url: string;
  secret: string;
}

export function resolveMemoryConfig(env: {
  MEMORY_WORKER_URL?: string;
  MEMORY_WORKER_SECRET?: string;
}): MemoryConfig | null {
  let url = env.MEMORY_WORKER_URL?.trim() ?? "";
  while (url.endsWith("/")) url = url.slice(0, -1);
  const secret = env.MEMORY_WORKER_SECRET?.trim();
  if (!url || !secret || secret.length < MIN_SECRET_LENGTH) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      return null;
    }
  } catch {
    return null;
  }
  return { url, secret };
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

export async function mintMemoryKey(
  config: MemoryConfig,
  account: string,
  label: string,
): Promise<string> {
  const path = "/admin/keys";
  const body = JSON.stringify({ label });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const digest = await sha256Hex(body);
  const signature = await hmacHex(
    config.secret,
    `memory|v1|POST|${path}|${account}|${timestamp}|${digest}`,
  );
  const res = await fetch(`${config.url}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hivra-account": account,
      "x-hivra-timestamp": timestamp,
      "x-hivra-signature": signature,
    },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(MEMORY_TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`memory-worker mint key failed (${res.status})`);
  }
  const data = (await res.json().catch(() => null)) as { key?: unknown; token?: unknown } | null;
  if (!data || typeof data !== "object") throw new Error("memory-worker returned invalid JSON");
  const token = typeof data.key === "string" ? data.key : typeof data.token === "string" ? data.token : "";
  if (!token) throw new Error("memory-worker returned no key");
  return token;
}

export async function callMemoryApi(
  config: MemoryConfig,
  bearerKey: string,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
): Promise<unknown> {
  const res = await fetch(`${config.url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${bearerKey}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    redirect: "manual",
    signal: AbortSignal.timeout(MEMORY_TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`memory-worker ${method} ${path} failed (${res.status})`);
  }
  return res.json();
}
