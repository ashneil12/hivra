import {
  ensureAgentKeyPair,
  loadConfig,
  resolveStateDir,
  saveConfig,
  signProof,
  validateGatewayUrl,
} from "./key-store.mjs";

export const JOIN_PROOF_CONTEXT = "hivra-agent-key-proof:v1";
export const TOKEN_CHALLENGE_CONTEXT = "hivra-brain-token-challenge:v1";
export const DEFAULT_TIMEOUT_MS = 10_000;
const TOKEN_REFRESH_BUFFER_MS = 60_000;

const MAX_TOKEN_CACHE_ENTRIES = 128;
/** @type {Map<string, { token: string, expiresAtMs: number }>} */
const tokenCache = new Map();

function cacheToken(dir, entry) {
  tokenCache.delete(dir);
  if (tokenCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of tokenCache) {
      if (now >= v.expiresAtMs - TOKEN_REFRESH_BUFFER_MS) tokenCache.delete(k);
    }
    while (tokenCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
      const oldest = tokenCache.keys().next().value;
      if (oldest === undefined) break;
      tokenCache.delete(oldest);
    }
  }
  tokenCache.set(dir, entry);
}

export function clearTokenCache(stateDir) {
  if (stateDir) {
    tokenCache.delete(resolveStateDir(stateDir));
  } else {
    tokenCache.clear();
  }
}

function stripTrailingSlashes(url) {
  let out = String(url || "").trim();
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const ms = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(new Error(`request timed out after ${ms}ms`)), ms);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, { redirect: "error", ...init, signal: controller.signal });
    const rawText = await res.text();
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      text: async () => rawText,
    };
  } finally {
    clearTimeout(timer);
  }
}

function parseExpiryMs(data) {
  if (typeof data?.expiresAt === "string") {
    const parsed = Date.parse(data.expiresAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof data?.expiresAt === "number" && Number.isFinite(data.expiresAt)) {
    return data.expiresAt > 1e12 ? data.expiresAt : data.expiresAt * 1000;
  }
  if (typeof data?.expiresIn === "number" && Number.isFinite(data.expiresIn)) {
    return Date.now() + data.expiresIn * 1000;
  }
  if (typeof data?.expires_in === "number" && Number.isFinite(data.expires_in)) {
    return Date.now() + data.expires_in * 1000;
  }
  return Date.now() + 3600 * 1000;
}

async function readJsonSafe(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

/**
 * Generates an Ed25519 keypair locally if missing, signs a join proof of
 * possession with context "hivra-agent-key-proof:v1", registers the public key
 * at ${gatewayUrl}/api/agent-network/brain/join, and saves config.json.
 */
export async function joinWithNonce({
  stateDir,
  gatewayUrl,
  orgId,
  principalId,
  nonce,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  if (!gatewayUrl || !orgId || !principalId || !nonce) {
    throw new Error("joinWithNonce requires gatewayUrl, orgId, principalId, and nonce");
  }
  const baseUrl = validateGatewayUrl(gatewayUrl);
  const { publicKey } = ensureAgentKeyPair(stateDir);
  const signature = signProof(stateDir, {
    context: JOIN_PROOF_CONTEXT,
    orgId,
    principalId,
    nonce,
  });

  const res = await fetchWithTimeout(
    fetchImpl,
    `${baseUrl}/api/agent-network/brain/join`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgId,
        principalId,
        publicKey,
        nonce,
        signature,
      }),
    },
    timeoutMs,
  );

  const data = await readJsonSafe(res);
  if (!res.ok) {
    const detail = data?.error || data?.message || `HTTP ${res.status}`;
    throw new Error(`Join failed (${res.status}): ${detail}`);
  }

  const saved = saveConfig(stateDir, {
    gatewayUrl: baseUrl,
    orgId,
    principalId,
    publicKey,
  });
  clearTokenCache(stateDir);

  return {
    ok: true,
    config: saved,
    response: data,
  };
}

/**
 * Requests a single-use challenge from ${gatewayUrl}/api/agent-network/brain/challenge,
 * signs it with context "hivra-brain-token-challenge:v1", exchanges it at
 * ${gatewayUrl}/api/agent-network/brain/token, and caches the short-lived Bearer token
 * in memory until 60s before expiry.
 */
export async function getAccessToken({
  stateDir,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  forceRefresh = false,
} = {}) {
  const dir = resolveStateDir(stateDir);
  const cached = tokenCache.get(dir);
  if (!forceRefresh && cached && Date.now() < cached.expiresAtMs - TOKEN_REFRESH_BUFFER_MS) {
    return cached.token;
  }

  const cfg = loadConfig(dir);
  if (!cfg) {
    throw new Error("Shared memory link is not configured");
  }

  const challengeRes = await fetchWithTimeout(
    fetchImpl,
    `${cfg.gatewayUrl}/api/agent-network/brain/challenge`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgId: cfg.orgId,
        principalId: cfg.principalId,
      }),
    },
    timeoutMs,
  );

  const challengeData = await readJsonSafe(challengeRes);
  if (!challengeRes.ok || !challengeData?.nonce) {
    const detail = challengeData?.error || challengeData?.message || `HTTP ${challengeRes.status}`;
    throw new Error(`Challenge failed: ${detail}`);
  }

  const signature = signProof(dir, {
    context: TOKEN_CHALLENGE_CONTEXT,
    orgId: cfg.orgId,
    principalId: cfg.principalId,
    nonce: challengeData.nonce,
  });

  const tokenRes = await fetchWithTimeout(
    fetchImpl,
    `${cfg.gatewayUrl}/api/agent-network/brain/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgId: cfg.orgId,
        principalId: cfg.principalId,
        nonce: challengeData.nonce,
        signature,
      }),
    },
    timeoutMs,
  );

  const tokenData = await readJsonSafe(tokenRes);
  const token = tokenData?.token || tokenData?.accessToken;
  if (!tokenRes.ok || !token) {
    const detail = tokenData?.error || tokenData?.message || `HTTP ${tokenRes.status}`;
    throw new Error(`Token exchange failed: ${detail}`);
  }

  const expiresAtMs = parseExpiryMs(tokenData);
  cacheToken(dir, { token, expiresAtMs });
  return token;
}

export function buildUnavailableJsonRpc(id, reason) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    result: {
      content: [
        {
          type: "text",
          text: `Shared memory is currently unavailable (${reason})`,
        },
      ],
      isError: true,
    },
  };
}

/**
 * Sends a JSON-RPC 2.0 POST to ${gatewayUrl}/api/agent-network/brain/mcp with
 * a Bearer token. Retries once on 401 by refreshing the token. Never crashes or
 * fabricates memory: returns a clean structured unavailable JSON-RPC result on
 * network/timeout/auth failure.
 */
export async function callMcp({
  stateDir,
  rpcRequest,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const reqId = rpcRequest && Object.prototype.hasOwnProperty.call(rpcRequest, "id")
    ? rpcRequest.id
    : null;
  try {
    const dir = resolveStateDir(stateDir);
    const cfg = loadConfig(dir);
    if (!cfg) {
      return buildUnavailableJsonRpc(reqId, "not configured");
    }

    const sendWithToken = async (token) => {
      return fetchWithTimeout(
        fetchImpl,
        `${cfg.gatewayUrl}/api/agent-network/brain/mcp`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(rpcRequest),
        },
        timeoutMs,
      );
    };
    let token = await getAccessToken({ stateDir: dir, fetchImpl, timeoutMs });
    let res = await sendWithToken(token);

    if (res.status === 401) {
      try { await res.body?.cancel?.(); } catch {}
      clearTokenCache(dir);
      token = await getAccessToken({
        stateDir: dir,
        fetchImpl,
        timeoutMs,
        forceRefresh: true,
      });
      res = await sendWithToken(token);
    }

    const data = await readJsonSafe(res);
    if (!res.ok) {
      const detail = data?.error?.message || data?.error || data?.message || `HTTP ${res.status}`;
      return buildUnavailableJsonRpc(reqId, String(detail));
    }
    if (!data || typeof data !== "object" || data.raw !== undefined) {
      return buildUnavailableJsonRpc(reqId, "invalid gateway response");
    }
    return data;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return buildUnavailableJsonRpc(reqId, reason);
  }
}

export async function callTool({
  stateDir,
  name,
  arguments: args = {},
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  return callMcp({
    stateDir,
    fetchImpl,
    timeoutMs,
    rpcRequest: {
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: {
        name,
        arguments: args,
      },
    },
  });
}
