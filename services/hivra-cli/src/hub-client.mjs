import crypto from "node:crypto";
import { spawn } from "node:child_process";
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

export function tryOpenBrowserUrl(url) {
  let safeUrl;
  try {
    const raw = String(url || "").trim();
    if (!raw || /[\r\n\0]/.test(raw)) return false;
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    safeUrl = parsed.toString();
  } catch {
    return false;
  }
  try {
    let child;
    if (process.platform === "darwin") {
      child = spawn("open", [safeUrl], { stdio: "ignore", detached: true });
    } else if (process.platform === "win32") {
      child = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", safeUrl], { stdio: "ignore", detached: true, shell: false });
    } else {
      child = spawn("xdg-open", [safeUrl], { stdio: "ignore", detached: true });
    }
    child.on("error", () => {});
    child.unref();
    return Boolean(child.pid);
  } catch {
    return false;
  }
}

export function generatePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier, "utf8")
    .digest("base64url");
  return { codeVerifier, codeChallenge };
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

export async function loginWithBrowser({
  url,
  label = "Hivra CLI",
  cliDir,
  fetchImpl = globalThis.fetch,
  openBrowser = true,
  onUserCode = null,
  pollIntervalMs = null,
  timeoutMs = 5 * 60_000,
}) {
  const baseUrl = stripTrailingSlashes(url);
  if (!baseUrl) throw new Error("Hub URL is required (e.g. https://hivra.cloud).");

  const { codeVerifier, codeChallenge } = generatePkcePair();
  const startRes = await fetchImpl(`${baseUrl}/api/cli/auth/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ codeChallenge, label }),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  const startBody = await startRes.json().catch(() => ({}));
  if (!startRes.ok) {
    throw new Error(startBody?.error || `Could not start browser login (${startRes.status}).`);
  }
  const session = startBody?.data ?? startBody;
  if (!session?.deviceCode || !session?.userCode || !session?.verificationUrl) {
    throw new Error("Hub returned an incomplete browser login session.");
  }

  const browserOpened = openBrowser ? tryOpenBrowserUrl(session.verificationUrl) : false;
  if (typeof onUserCode === "function") {
    onUserCode({
      userCode: session.userCode,
      verificationUrl: session.verificationUrl,
      browserOpened,
    });
  }

  const parsedIntervalSec = Number(session.intervalSeconds);
  const effectiveIntervalSec = Number.isFinite(parsedIntervalSec) && parsedIntervalSec > 0 ? parsedIntervalSec : 2;
  const interval =
    typeof pollIntervalMs === "number" && Number.isFinite(pollIntervalMs) && pollIntervalMs > 0
      ? pollIntervalMs
      : Math.max(1000, effectiveIntervalSec * 1000);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, interval));
    const pollRes = await fetchImpl(`${baseUrl}/api/cli/auth/poll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceCode: session.deviceCode, codeVerifier }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    const pollBody = await pollRes.json().catch(() => ({}));
    if (!pollRes.ok) {
      throw new Error(pollBody?.error || `Browser login failed (${pollRes.status}).`);
    }
    const payload = pollBody?.data ?? pollBody;
    if (payload?.status === "approved" && typeof payload.token === "string") {
      const saved = saveCliConfig(
        { url: baseUrl, token: payload.token, email: null },
        cliDir,
      );
      return {
        url: baseUrl,
        label: payload.label || label,
        scopes: payload.scopes || [],
        filePath: saved.filePath,
      };
    }
  }

  throw new Error("Timed out waiting for browser approval. Run `hivra login --url <url>` again.");
}

export async function exchangeOneTimeCode({
  url,
  code,
  label = "Coding Agents",
  cliDir,
  fetchImpl = globalThis.fetch,
}) {
  const baseUrl = stripTrailingSlashes(url);
  if (!baseUrl) throw new Error("Hub URL is required.");
  const cleanCode = String(code || "").trim();
  if (!cleanCode) throw new Error("Connect code is required.");

  const res = await fetchImpl(`${baseUrl}/api/cli/auth/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: cleanCode, label }),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body?.error || `Could not redeem connect code (${res.status}).`);
  }
  const payload = body?.data ?? body;
  if (!payload?.token) {
    throw new Error("Hub did not issue a CLI hub token.");
  }

  const saved = saveCliConfig(
    { url: baseUrl, token: payload.token, email: null },
    cliDir,
  );
  return {
    url: baseUrl,
    label: payload.label || label,
    scopes: payload.scopes || [],
    filePath: saved.filePath,
  };
}

function parseRetryAfterHeader(rawHeader) {
  if (typeof rawHeader !== "string" || !rawHeader.trim()) return null;
  const trimmed = rawHeader.trim();
  if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts)) return Math.max(1, Math.ceil((ts - Date.now()) / 1000));
  return null;
}

function resolveAuthRecoveryHint({ status, code, token, tokenSource }) {
  const normalizedCode = typeof code === "string" ? code.trim().toLowerCase() : "";
  const isAuthFailure =
    status === 401 ||
    normalizedCode === "key_revoked" ||
    normalizedCode === "key_expired" ||
    normalizedCode === "invalid_api_key" ||
    normalizedCode === "unauthorized";
  if (!isAuthFailure) return null;
  const cleanToken = typeof token === "string" ? token.trim() : "";
  if (tokenSource === "env:HIVRA_API_KEY" || /^hvk_/i.test(cleanToken)) {
    return "Rotate or update HIVRA_API_KEY.";
  }
  return "Run `hivra login` to reconnect.";
}

function appendAuthRecoveryHint(message, hint) {
  if (!hint) return message;
  if (hint.includes("HIVRA_API_KEY") && /\bHIVRA_API_KEY\b/.test(message)) return message;
  if (hint.includes("hivra login") && /\bhivra\s+login\b/i.test(message)) return message;
  const trimmed = String(message || "").trim();
  if (!trimmed) return hint;
  const separator = /[.!?]$/.test(trimmed) ? " " : ". ";
  return `${trimmed}${separator}${hint}`;
}

export class HubClient {
  constructor({ url, token, cliDir, env = process.env, fetchImpl = globalThis.fetch } = {}) {
    const saved = loadCliConfig(cliDir);
    const explicitUrl = stripTrailingSlashes(url || "");
    const envUrl = stripTrailingSlashes(
      (typeof env?.HIVRA_HUB_URL === "string" && env.HIVRA_HUB_URL.trim()) ||
      (typeof env?.HIVRA_URL === "string" && env.HIVRA_URL.trim()) ||
      "",
    );
    const savedUrl = stripTrailingSlashes(saved?.url || "");
    const explicitToken = typeof token === "string" ? token.trim() : "";
    const envApiKey = typeof env?.HIVRA_API_KEY === "string" ? env.HIVRA_API_KEY.trim() : "";
    const envFallbackToken = typeof env?.HIVRA_TOKEN === "string" ? env.HIVRA_TOKEN.trim() : "";
    const envToken = envApiKey || envFallbackToken;
    const savedToken = typeof saved?.token === "string" ? saved.token.trim() : "";
    const resolvedUrl = explicitUrl || envUrl || savedUrl || (envToken ? "https://hivra.cloud" : "");
    let sameHubAsSaved = false;
    if (savedUrl && resolvedUrl) {
      try {
        const resolvedOrigin = new URL(resolvedUrl).origin;
        const savedOrigin = new URL(savedUrl).origin;
        sameHubAsSaved = resolvedOrigin !== "null" && resolvedOrigin === savedOrigin;
      } catch {
        sameHubAsSaved = false;
      }
    }
    const resolvedToken = explicitToken || envToken || (sameHubAsSaved ? savedToken : "");
    const tokenSource = explicitToken
      ? "explicit"
      : envApiKey
        ? "env:HIVRA_API_KEY"
        : envFallbackToken
          ? "env:HIVRA_TOKEN"
          : sameHubAsSaved && savedToken
            ? "saved"
            : null;
    this.url = resolvedUrl;
    this.token = resolvedToken;
    this.tokenSource = tokenSource;
    this.email = sameHubAsSaved && typeof saved?.email === "string" && saved.email.trim() ? saved.email.trim() : null;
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
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(!this.token && body !== undefined ? { origin: this.url } : {}),
    };
    const response = await this.fetchImpl(`${this.url}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const parsed = await response.json().catch(() => ({}));
    if (!response.ok) {
      const errObj = parsed?.error && typeof parsed.error === "object" ? parsed.error : null;
      const candidateMsg =
        (typeof errObj?.message === "string" && errObj.message.trim()) ||
        (typeof parsed?.error === "string" && parsed.error.trim()) ||
        (typeof parsed?.message === "string" && parsed.message.trim()) ||
        "";
      const code =
        (typeof errObj?.code === "string" && errObj.code.trim()) ||
        (typeof parsed?.code === "string" && parsed.code.trim()) ||
        (typeof parsed?.data?.code === "string" && parsed.data.code.trim()) ||
        null;
      const baseMessage = candidateMsg || `Hub request ${method} ${pathname} failed (${response.status}).`;
      const recoveryHint = resolveAuthRecoveryHint({
        status: response.status,
        code,
        token: this.token,
        tokenSource: this.tokenSource,
      });
      const err = new Error(appendAuthRecoveryHint(baseMessage, recoveryHint));
      err.status = response.status;
      err.code = code;
      err.computerId = parsed?.computerId ?? parsed?.data?.computerId ?? null;
      err.requestId =
        errObj?.requestId ||
        parsed?.requestId ||
        parsed?.request_id ||
        response.headers?.get?.("x-request-id") ||
        response.headers?.get?.("x-hivra-request-id") ||
        null;
      const bodyRetry =
        typeof errObj?.retryAfterSeconds === "number" && Number.isFinite(errObj.retryAfterSeconds) && errObj.retryAfterSeconds >= 0
          ? errObj.retryAfterSeconds
          : typeof parsed?.retryAfterSeconds === "number" && Number.isFinite(parsed.retryAfterSeconds) && parsed.retryAfterSeconds >= 0
            ? parsed.retryAfterSeconds
            : null;
      err.retryAfterSeconds = bodyRetry ?? parseRetryAfterHeader(response.headers?.get?.("retry-after"));
      err.details =
        (errObj?.details && typeof errObj.details === "object" ? errObj.details : null) ||
        (parsed?.details && typeof parsed.details === "object" ? parsed.details : null) ||
        null;
      throw err;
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

  async listLanHosts() {
    const lanHostsRes = await this.request("/api/infrastructure/lan-hosts");
    return lanHostsRes?.data?.hosts ?? lanHostsRes?.hosts ?? [];
  }

  async listHosts() {
    const [connectionsRes, lanHosts] = await Promise.all([
      this.request("/api/infrastructure/connections").catch((err) => {
        if (err && err.status === 401) throw err;
        return { data: { connections: [] } };
      }),
      this.listLanHosts(),
    ]);
    return {
      connections: connectionsRes?.data?.connections ?? connectionsRes?.connections ?? [],
      lanHosts,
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
    const octets = cleanAddr.split(".").map((o) => (/^(?:0|[1-9]\d{0,2})$/.test(o) ? Number(o) : -1));
    const validIpv4 = octets.length === 4 && octets.every((n) => n >= 0 && n <= 255);
    const canonicalAddr = validIpv4 ? octets.join(".") : "";
    const isPrivateLan =
      validIpv4 &&
      (canonicalAddr === "127.0.0.1" ||
        octets[0] === 10 ||
        (octets[0] === 192 && octets[1] === 168) ||
        (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31));
    if (!isPrivateLan) {
      throw new Error("Only private LAN IPv4 addresses or 127.0.0.1 can be paired over LAN.");
    }
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error("Invalid LAN host port (expected integer 1..65535).");
    }

    const issued = await this.createClaimToken({ name });
    if (!issued?.claimToken || !issued?.hubUrl) {
      throw new Error("Hub did not return a host claim token.");
    }

    const daemonRes = await this.fetchImpl(`http://${canonicalAddr}:${portNum}/v1/pair`, {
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

  async listAllComputersAndHosts() {
    try {
      const res = await this.request("/api/cli/computers");
      const data = res?.data ?? res;
      if (Array.isArray(data?.computers) || Array.isArray(data?.lanHosts)) {
        return {
          computers: Array.isArray(data.computers) ? data.computers : [],
          lanHosts: Array.isArray(data.lanHosts) ? data.lanHosts : [],
        };
      }
    } catch (err) {
      if (!err || err.status !== 404) throw err;
      // Fallback for older hubs without /api/cli/computers.
    }
    const [agentsRes, hosts] = await Promise.all([
      this.request("/api/hivra/agents").catch((err) => {
        if (err && err.status === 404) return { agents: [] };
        throw err;
      }),
      this.listHosts(),
    ]);
    return {
      computers: agentsRes?.agents ?? agentsRes?.data?.agents ?? [],
      lanHosts: hosts.lanHosts ?? [],
    };
  }

  async listComputers() {
    const { computers } = await this.listAllComputersAndHosts();
    return computers;
  }

  async resolveCloudComputer(nameOrId) {
    const key = String(nameOrId || "").trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key)) {
      return { id: key };
    }
    const computers = await this.listComputers();
    const needle = String(nameOrId || "").trim().toLowerCase();
    const byId = (computers || []).find((c) => String(c.id).toLowerCase() === needle);
    if (byId) return byId;
    const byName = (computers || []).filter((c) => String(c.name || "").trim().toLowerCase() === needle);
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) {
      const ids = byName.map((c) => `${c.id} (${c.status || "unknown"})`).join(", ");
      throw new Error(`Multiple Hivra Cloud computers match "${nameOrId}": ${ids}. Specify the computer ID.`);
    }
    throw new Error(`No Hivra Cloud computer matching "${nameOrId}". Run \`hivra computers list\`. `);
  }

  async launchCloudComputer({ name, type = "linux-terminal", computerProfile, browser, cpu = 2, ram = 4, targetId, launchRequestId, timeoutMs = 180_000 } = {}) {
    const supportsRequestId = type === "linux-terminal" || type === "codex" || type === "linux-desktop";
    const effectiveRequestId = launchRequestId || (supportsRequestId ? crypto.randomUUID() : undefined);
    const body = {
      name,
      type,
      cpu: Number(cpu),
      ram: Number(ram),
      ...(computerProfile ? { computerProfile } : {}),
      ...(browser !== undefined ? { browser: Boolean(browser) } : {}),
      ...(targetId ? { targetId } : {}),
      ...(effectiveRequestId ? { launchRequestId: effectiveRequestId } : {}),
    };
    const res = await this.request("/api/cli/computers", {
      method: "POST",
      body,
      timeoutMs,
    });
    return res?.data ?? res;
  }

  async inspectCloudComputer(nameOrId) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(nameOrId || "").trim());
    const id = isUuid ? String(nameOrId).trim() : (await this.resolveCloudComputer(nameOrId)).id;
    const res = await this.request(`/api/cli/computers/${encodeURIComponent(id)}`);
    return res?.data ?? res;
  }

  async mutateCloudComputer(nameOrId, { action, cpu, ramGb, timeoutMs = 120_000 } = {}) {
    const computer = await this.resolveCloudComputer(nameOrId);
    if (action === "delete") {
      const res = await this.request(`/api/cli/computers/${encodeURIComponent(computer.id)}`, {
        method: "DELETE",
        timeoutMs,
      });
      return { computer, ...(res?.data ?? res) };
    }
    const res = await this.request(`/api/cli/computers/${encodeURIComponent(computer.id)}`, {
      method: "PATCH",
      body: {
        action,
        ...(cpu !== undefined ? { cpu: Number(cpu) } : {}),
        ...(ramGb !== undefined ? { ramGb: Number(ramGb) } : {}),
      },
      timeoutMs,
    });
    return { computer, result: res?.data?.result ?? res?.result ?? res };
  }

  async execOnCloudComputer(nameOrId, { argv, command, stdin, stdinBase64, timeoutSeconds, timeoutMs = 180_000 } = {}) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(nameOrId || "").trim());
    const computer = isUuid ? { id: String(nameOrId).trim() } : await this.resolveCloudComputer(nameOrId);
    const body = {
      ...(Array.isArray(argv) && argv.length > 0 ? { argv } : { command: String(command || "") }),
      ...(typeof stdin === "string" ? { stdin } : {}),
      ...(typeof stdinBase64 === "string" ? { stdinBase64 } : {}),
      ...(typeof timeoutSeconds === "number" ? { timeoutSeconds: Math.trunc(timeoutSeconds) } : {}),
    };
    const res = await this.request(`/api/cli/computers/${encodeURIComponent(computer.id)}/exec`, {
      method: "POST",
      body,
      timeoutMs,
    });
    return {
      computer,
      result: res?.data?.result ?? res?.result ?? res,
    };
  }

  async resolveHostId(hostNameOrId) {
    const lanHosts = await this.listLanHosts();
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

  async queueHostCommand(hostId, { kind = "shell", command = "", cwd, timeoutSeconds = 60, secretsEnv, projectSlug } = {}) {
    const res = await this.request(`/api/infrastructure/lan-hosts/${encodeURIComponent(hostId)}/commands`, {
      method: "POST",
      body: {
        kind,
        command,
        ...(cwd ? { cwd } : {}),
        timeoutSeconds,
        ...(secretsEnv ? { secretsEnv } : {}),
        ...(projectSlug ? { projectSlug } : {}),
      },
    });
    return res?.data?.command ?? res?.command ?? res;
  }

  async listHostCommands(hostId, limit = 20) {
    const res = await this.request(`/api/infrastructure/lan-hosts/${encodeURIComponent(hostId)}/commands?limit=${limit}`);
    return res?.data?.commands ?? res?.commands ?? [];
  }

  async getHostCommand(hostId, commandId) {
    try {
      const res = await this.request(
        `/api/infrastructure/lan-hosts/${encodeURIComponent(hostId)}/commands?commandId=${encodeURIComponent(commandId)}`,
      );
      if (res?.data?.command) return res.data.command;
      const list = res?.data?.commands ?? res?.commands ?? [];
      return list.find((c) => c.id === commandId) ?? null;
    } catch (err) {
      if (err && err.status !== 404 && err.status !== 400) throw err;
      const list = await this.listHostCommands(hostId, 20);
      return list.find((c) => c.id === commandId) ?? null;
    }
  }

  async readHostFile(hostNameOrId, remotePath, { waitMs = 30_000 } = {}) {
    return this.execOnHost(hostNameOrId, {
      kind: "file_read",
      command: JSON.stringify({ path: String(remotePath || "").trim() }),
      timeoutSeconds: 30,
      waitMs,
    });
  }

  async writeHostFile(hostNameOrId, remotePath, contentBufferOrBase64, { waitMs = 30_000 } = {}) {
    const contentBase64 = Buffer.isBuffer(contentBufferOrBase64)
      ? contentBufferOrBase64.toString("base64")
      : String(contentBufferOrBase64 || "");
    return this.execOnHost(hostNameOrId, {
      kind: "file_write",
      command: JSON.stringify({ path: String(remotePath || "").trim(), contentBase64 }),
      timeoutSeconds: 30,
      waitMs,
    });
  }

  async listCliSessions() {
    const res = await this.request("/api/cli/sessions");
    return res?.data ?? res;
  }

  async revokeCliSession(sessionId) {
    const res = await this.request(`/api/cli/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
    });
    return res?.data ?? res;
  }

  async startHostJob(hostNameOrId, { command, cwd, env = {}, secretsEnv, projectSlug, waitMs = 15_000 } = {}) {
    return this.execOnHost(hostNameOrId, {
      kind: "job_start",
      command: JSON.stringify({ command, ...(cwd ? { cwd } : {}), ...(Object.keys(env).length ? { env } : {}) }),
      cwd,
      timeoutSeconds: 30,
      secretsEnv,
      projectSlug,
      waitMs,
    });
  }

  async listHostJobs(hostNameOrId, { waitMs = 15_000 } = {}) {
    return this.execOnHost(hostNameOrId, { kind: "job_status", command: "{}", timeoutSeconds: 15, waitMs });
  }

  async getHostJobLogs(hostNameOrId, jobId, { tailLines = 200, waitMs = 15_000 } = {}) {
    return this.execOnHost(hostNameOrId, {
      kind: "job_logs",
      command: JSON.stringify({ jobId, tailLines }),
      timeoutSeconds: 15,
      waitMs,
    });
  }

  async killHostJob(hostNameOrId, jobId, { waitMs = 15_000 } = {}) {
    return this.execOnHost(hostNameOrId, {
      kind: "job_kill",
      command: JSON.stringify({ jobId }),
      timeoutSeconds: 15,
      waitMs,
    });
  }

  async listHostServices(hostNameOrId, { waitMs = 15_000 } = {}) {
    return this.execOnHost(hostNameOrId, {
      kind: "service_list",
      command: "{}",
      timeoutSeconds: 15,
      waitMs,
    });
  }

  async execOnHost(hostNameOrId, { kind = "shell", command = "", cwd, timeoutSeconds = 60, secretsEnv, projectSlug, waitMs } = {}) {
    const host = await this.resolveHostId(hostNameOrId);
    const queued = await this.queueHostCommand(host.id, { kind, command, cwd, timeoutSeconds, secretsEnv, projectSlug });
    const effectiveWaitMs = typeof waitMs === "number"
      ? waitMs
      : Math.max(30_000, (Number(timeoutSeconds) || 60) * 1000 + 10_000);
    const deadline = Date.now() + effectiveWaitMs;
    while (Date.now() < deadline) {
      const found = await this.getHostCommand(host.id, queued.id);
      if (found && (found.status === "completed" || found.status === "failed" || found.status === "timed_out" || found.status === "cancelled")) {
        return { host, command: found };
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return { host, command: queued, timedOutWaiting: true };
  }

  // --- Fleet OS 5-Pillar Hub APIs ---
  async listFleetProjects() {
    const res = await this.request("/api/infrastructure/fleet/projects");
    return res?.data?.projects ?? [];
  }
  async createFleetProject(body) {
    const res = await this.request("/api/infrastructure/fleet/projects", { method: "POST", body });
    return res?.data?.project ?? res;
  }
  async triggerFleetProject(projectId, action) {
    const res = await this.request(`/api/infrastructure/fleet/projects/${encodeURIComponent(projectId)}`, {
      method: "POST",
      body: { action },
    });
    return res?.data ?? res;
  }
  async deleteFleetProject(projectId) {
    const res = await this.request(`/api/infrastructure/fleet/projects/${encodeURIComponent(projectId)}`, { method: "DELETE" });
    return res?.data ?? res;
  }

  async listFleetPreviews() {
    const res = await this.request("/api/infrastructure/fleet/previews");
    return res?.data?.previews ?? [];
  }
  async createFleetPreview(body) {
    const res = await this.request("/api/infrastructure/fleet/previews", { method: "POST", body });
    return res?.data?.preview ?? res;
  }
  async updateFleetPreview(previewId, body) {
    const res = await this.request(`/api/infrastructure/fleet/previews/${encodeURIComponent(previewId)}`, { method: "PATCH", body });
    return res?.data?.preview ?? res;
  }
  async deleteFleetPreview(previewId) {
    const res = await this.request(`/api/infrastructure/fleet/previews/${encodeURIComponent(previewId)}`, { method: "DELETE" });
    return res?.data ?? res;
  }

  async listFleetModels() {
    const res = await this.request("/api/infrastructure/fleet/models");
    return res?.data?.accounts ?? [];
  }
  async createFleetModelAccount(body) {
    const res = await this.request("/api/infrastructure/fleet/models", { method: "POST", body });
    return res?.data?.account ?? res;
  }
  async deleteFleetModelAccount(accountId) {
    const res = await this.request(`/api/infrastructure/fleet/models/${encodeURIComponent(accountId)}`, { method: "DELETE" });
    return res?.data ?? res;
  }
  async completeFleetChat(body) {
    return this.request("/api/infrastructure/fleet/models/completions", { method: "POST", body });
  }

  async listFleetSecrets() {
    const res = await this.request("/api/infrastructure/fleet/secrets");
    return res?.data?.secrets ?? [];
  }
  async upsertFleetSecret(body) {
    const res = await this.request("/api/infrastructure/fleet/secrets", { method: "POST", body });
    return res?.data?.secret ?? res;
  }
  async deleteFleetSecret(secretId) {
    const res = await this.request(`/api/infrastructure/fleet/secrets/${encodeURIComponent(secretId)}`, { method: "DELETE" });
    return res?.data ?? res;
  }

  async listFleetServices() {
    const res = await this.request("/api/infrastructure/fleet/services");
    return res?.data?.services ?? [];
  }
  async createFleetService(body) {
    const res = await this.request("/api/infrastructure/fleet/services", { method: "POST", body });
    return res?.data?.service ?? res;
  }
  async checkFleetServiceHealth(serviceId) {
    const res = await this.request(`/api/infrastructure/fleet/services/${encodeURIComponent(serviceId)}`, { method: "POST" });
    return res?.data?.service ?? res;
  }
  async deleteFleetService(serviceId) {
    const res = await this.request(`/api/infrastructure/fleet/services/${encodeURIComponent(serviceId)}`, { method: "DELETE" });
    return res?.data ?? res;
  }

  async dispatchFleetWorkload(body) {
    const res = await this.request("/api/infrastructure/fleet/dispatch", { method: "POST", body });
    return res?.data ?? res;
  }

  async listInstances() {
    const res = await this.request("/api/cli/instances");
    return res?.data ?? res;
  }

  async resolveInstance(nameOrId) {
    const key = String(nameOrId || "").trim();
    if (!key) throw new Error("Hermes instance name or ID is required.");
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key)) {
      return { id: key };
    }
    const listing = await this.listInstances();
    const instances = Array.isArray(listing?.instances) ? listing.instances : [];
    const exact = instances.find((inst) => inst.id === key);
    if (exact) return exact;
    const byName = instances.filter(
      (inst) => String(inst.name || "").trim().toLowerCase() === key.toLowerCase(),
    );
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) {
      throw new Error(`Multiple Hermes instances are named "${key}". Pass the instance ID instead.`);
    }
    throw new Error(`Hermes instance "${key}" not found.`);
  }

  async listCustomServices(nameOrId, { probe = false } = {}) {
    const inst = await this.resolveInstance(nameOrId);
    const suffix = probe ? "?probe=1" : "";
    const res = await this.request(
      `/api/cli/instances/${encodeURIComponent(inst.id)}/custom-services${suffix}`,
      { timeoutMs: probe ? 45_000 : DEFAULT_TIMEOUT_MS },
    );
    return res?.data ?? res;
  }

  async createCustomService(nameOrId, payload) {
    const inst = await this.resolveInstance(nameOrId);
    const res = await this.request(
      `/api/cli/instances/${encodeURIComponent(inst.id)}/custom-services`,
      { method: "POST", body: payload, timeoutMs: 180_000 },
    );
    return res?.data ?? res;
  }

  async updateCustomService(nameOrId, serviceIdOrSlug, payload) {
    const inst = await this.resolveInstance(nameOrId);
    const res = await this.request(
      `/api/cli/instances/${encodeURIComponent(inst.id)}/custom-services/${encodeURIComponent(String(serviceIdOrSlug))}`,
      { method: "PATCH", body: payload, timeoutMs: 180_000 },
    );
    return res?.data ?? res;
  }

  async deleteCustomService(nameOrId, serviceIdOrSlug) {
    const inst = await this.resolveInstance(nameOrId);
    const res = await this.request(
      `/api/cli/instances/${encodeURIComponent(inst.id)}/custom-services/${encodeURIComponent(String(serviceIdOrSlug))}`,
      { method: "DELETE", timeoutMs: 120_000 },
    );
    return res?.data ?? res;
  }

  async autoEnrollSharedMemory({ label, clientKind = "local_cli", acceptConsent = false } = {}) {
    if (!this.url) throw new Error("No Hivra hub configured. Run `hivra login --url <url>` first.");
    const url = `${this.url}/api/account/shared-memory/clients/auto-enroll`;
    const headers = {
      accept: "application/json",
      "content-type": "application/json",
      ...(this.token ? { authorization: `Bearer ${this.token}` } : { origin: this.url }),
    };
    const response = await this.fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ label, clientKind, acceptConsent }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    const text = await response.text();
    let parsed = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { error: text };
    }
    if (response.status === 409 && parsed?.code === "consent_required") {
      return parsed;
    }
    if (!response.ok) {
      const errObj = parsed?.error && typeof parsed.error === "object" ? parsed.error : null;
      const candidateMsg =
        (typeof errObj?.message === "string" && errObj.message.trim()) ||
        (typeof parsed?.error === "string" && parsed.error.trim()) ||
        (typeof parsed?.message === "string" && parsed.message.trim()) ||
        "";
      const code =
        (typeof errObj?.code === "string" && errObj.code.trim()) ||
        (typeof parsed?.code === "string" && parsed.code.trim()) ||
        (typeof parsed?.data?.code === "string" && parsed.data.code.trim()) ||
        null;
      const baseMessage = candidateMsg || `Shared Memory auto-enroll failed (HTTP ${response.status}).`;
      const recoveryHint = resolveAuthRecoveryHint({
        status: response.status,
        code,
        token: this.token,
        tokenSource: this.tokenSource,
      });
      const err = new Error(appendAuthRecoveryHint(baseMessage, recoveryHint));
      err.status = response.status;
      err.code = code;
      throw err;
    }
    return parsed?.data ?? parsed;
  }

  async getAccountMeshState() {
    const res = await this.request("/api/account/shared-memory/mesh");
    return res?.data ?? res;
  }

  async createSessionMove(payload) {
    const res = await this.request("/api/agent-network/moves", {
      method: "POST",
      body: payload,
      timeoutMs: 60_000,
    });
    return res?.data ?? res;
  }

  async getSessionMove(moveId) {
    const res = await this.request(`/api/agent-network/moves/${encodeURIComponent(String(moveId))}`);
    return res?.data ?? res;
  }

  async updateSessionMove(moveId, payload) {
    const res = await this.request(`/api/agent-network/moves/${encodeURIComponent(String(moveId))}`, {
      method: "PATCH",
      body: payload,
    });
    return res?.data ?? res;
  }

  async listSessionMoves(limit = 20) {
    const res = await this.request(`/api/agent-network/moves?limit=${encodeURIComponent(String(limit))}`);
    return res?.data ?? res;
  }
}
