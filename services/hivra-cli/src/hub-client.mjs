import { loadCliConfig, saveCliConfig, stripTrailingSlashes } from "./config.mjs";

export const DEFAULT_TIMEOUT_MS = 10_000;

function extractSessionToken(response) {
  const setCookie =
    typeof response.headers?.getSetCookie === "function"
      ? response.headers.getSetCookie().join("; ")
      : response.headers?.get("set-cookie") || "";
  const match = setCookie.match(/hivra_operator_session=([^;\s]+)/);
  return match ? match[1] : null;
}

export async function loginSelfHost({
  url,
  email,
  password,
  cliDir,
  fetchImpl = globalThis.fetch,
}) {
  const baseUrl = stripTrailingSlashes(url);
  if (!baseUrl) throw new Error("Hub URL is required (e.g. http://127.0.0.1:3000).");

  const loginRes = await fetchImpl(`${baseUrl}/api/self-host/auth/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: baseUrl,
    },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  const loginBody = await loginRes.json().catch(() => ({}));
  if (!loginRes.ok) {
    throw new Error(loginBody?.error || `Login failed (${loginRes.status}).`);
  }

  const cookieToken = extractSessionToken(loginRes);
  if (!cookieToken) {
    throw new Error("Hub login succeeded but did not issue an operator session cookie.");
  }

  const sessionRes = await fetchImpl(`${baseUrl}/api/self-host/auth/session`, {
    headers: { cookie: `hivra_operator_session=${cookieToken}` },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  const sessionBody = await sessionRes.json().catch(() => ({}));
  if (!sessionRes.ok || sessionBody?.authenticated !== true) {
    throw new Error("Could not verify operator session for CLI bearer token.");
  }

  const bearerToken =
    typeof sessionBody?.accessToken === "string" && sessionBody.accessToken.trim()
      ? sessionBody.accessToken.trim()
      : cookieToken;

  const saved = saveCliConfig(
    { url: baseUrl, token: bearerToken, email },
    cliDir,
  );
  return { url: baseUrl, email, filePath: saved.filePath };
}

export class HubClient {
  constructor({ url, token, cliDir, fetchImpl = globalThis.fetch } = {}) {
    const saved = loadCliConfig(cliDir);
    this.url = stripTrailingSlashes(url || saved.url || "");
    this.token = token || saved.token || "";
    this.fetchImpl = fetchImpl;
  }

  isConfigured() {
    return Boolean(this.url && this.token);
  }

  async request(pathname, { method = "GET", body, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (!this.url) throw new Error("No Hivra hub configured. Run `hivra login --url <url>` first.");
    const headers = {
      accept: "application/json",
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json", origin: this.url } : {}),
    };
    const response = await this.fetchImpl(`${this.url}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const parsed = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(parsed?.error || `Hub request ${method} ${pathname} failed (${response.status}).`);
    }
    return parsed;
  }

  async health() {
    if (!this.url) throw new Error("No Hivra hub configured.");
    const response = await this.fetchImpl(`${this.url}/api/self-host/health`, {
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    if (response.status === 404) {
      const hosted = await this.fetchImpl(`${this.url}/api/health`, {
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
      return hosted.json().catch(() => ({ status: hosted.ok ? "healthy" : "unhealthy" }));
    }
    return response.json().catch(() => ({ status: response.ok ? "healthy" : "unhealthy" }));
  }

  async listHosts() {
    const [connectionsRes, lanHostsRes] = await Promise.all([
      this.request("/api/infrastructure/connections").catch(() => ({ data: { connections: [] } })),
      this.request("/api/infrastructure/lan-hosts").catch(() => ({ data: { hosts: [] } })),
    ]);
    return {
      connections: connectionsRes?.data?.connections ?? connectionsRes?.connections ?? [],
      lanHosts: lanHostsRes?.data?.hosts ?? lanHostsRes?.hosts ?? [],
    };
  }

  async listTargets() {
    const res = await this.request("/api/infrastructure/targets");
    return res?.data?.targets ?? res?.targets ?? [];
  }

  async registerLanHost(payload) {
    const res = await this.request("/api/infrastructure/lan-hosts", {
      method: "POST",
      body: payload,
    });
    return res?.data ?? res;
  }

  async createClaimToken({ name, ttlSeconds = 300 } = {}) {
    const res = await this.request("/api/infrastructure/lan-hosts/claim-token", {
      method: "POST",
      body: { ...(name ? { name } : {}), ttlSeconds },
      timeoutMs: 15_000,
    });
    return res?.data ?? res;
  }

  async pairLanHost({ address, port = 41235, pairingCode, name }) {
    const cleanAddr = String(address || "").trim();
    const isPrivateLan =
      cleanAddr === "127.0.0.1" ||
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(cleanAddr) ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(cleanAddr) ||
      /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(cleanAddr);
    if (!isPrivateLan) {
      throw new Error("Only private LAN IPv4 addresses or 127.0.0.1 can be paired over LAN.");
    }

    // Issue a single-use 5-minute claim token from the hub (works for both
    // Hivra Cloud and local self-host), then send only the claim token to the
    // LAN host so the host fetches its permanent hvn_... token directly over HTTPS.
    const issued = await this.createClaimToken({ name });
    if (!issued?.claimToken || !issued?.hubUrl) {
      throw new Error("Hub did not return a host claim token.");
    }

    const daemonRes = await this.fetchImpl(`http://${cleanAddr}:${port}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pairingCode: String(pairingCode || "").trim().toUpperCase(),
        hubUrl: issued.hubUrl,
        claimToken: issued.claimToken,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const daemonBody = await daemonRes.json().catch(() => ({}));
    if (!daemonRes.ok) {
      throw new Error(daemonBody?.error || `Host pairing failed (${daemonRes.status}).`);
    }
    return daemonBody;
  }

  async connectHetzner({ name, apiToken }) {
    const res = await this.request("/api/infrastructure/connections", {
      method: "POST",
      body: {
        kind: "hetzner_cloud",
        name,
        hetznerApiToken: apiToken,
      },
      timeoutMs: 20_000,
    });
    return res?.data ?? res;
  }

  async listComputers() {
    const res = await this.request("/api/hivra/agents");
    return res?.agents ?? res?.data?.agents ?? [];
  }

  async resolveHostId(hostNameOrId) {
    const { lanHosts } = await this.listHosts();
    const needle = String(hostNameOrId || "").trim().toLowerCase();
    const match = (lanHosts || []).find(
      (h) =>
        String(h.id).toLowerCase() === needle ||
        String(h.nodeId).toLowerCase() === needle ||
        String(h.name).toLowerCase() === needle,
    );
    if (!match) throw new Error(`No paired home host matching "${hostNameOrId}". Run \`hivra hosts list\`. `);
    return match;
  }

  async updateHostSettings(hostId, settingsPatch) {
    const res = await this.request(`/api/infrastructure/lan-hosts/${encodeURIComponent(hostId)}`, {
      method: "PATCH",
      body: settingsPatch,
    });
    return res?.data ?? res;
  }

  async queueHostCommand(hostId, { kind = "shell", command = "", cwd, timeoutSeconds = 60 } = {}) {
    const res = await this.request(`/api/infrastructure/lan-hosts/${encodeURIComponent(hostId)}/commands`, {
      method: "POST",
      body: { kind, command, ...(cwd ? { cwd } : {}), timeoutSeconds },
    });
    return res?.data?.command ?? res?.command ?? res;
  }

  async listHostCommands(hostId, limit = 20) {
    const res = await this.request(`/api/infrastructure/lan-hosts/${encodeURIComponent(hostId)}/commands?limit=${limit}`);
    return res?.data?.commands ?? res?.commands ?? [];
  }

  async execOnHost(hostNameOrId, { kind = "shell", command = "", cwd, timeoutSeconds = 60, waitMs = 30_000 } = {}) {
    const host = await this.resolveHostId(hostNameOrId);
    const queued = await this.queueHostCommand(host.id, { kind, command, cwd, timeoutSeconds });
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const list = await this.listHostCommands(host.id, 20);
      const found = list.find((c) => c.id === queued.id);
      if (found && (found.status === "completed" || found.status === "failed" || found.status === "timed_out" || found.status === "cancelled")) {
        return { host, command: found };
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return { host, command: queued, timedOutWaiting: true };
  }
}
