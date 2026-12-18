/**
 * Host relay: lets hosted Hivra reach a user's machine that has no inbound
 * ports. The machine's hivra-connector holds one outbound control socket per
 * connection. When Hivra needs SSH, it opens a client socket with a short-lived
 * ticket; the relay asks the connector to open a matching stream socket, which
 * the connector joins to 127.0.0.1:22 on the machine. The relay only copies
 * bytes: SSH (and its pinned host key) stays end to end between Hivra and the
 * machine, so the relay can drop traffic but cannot read or alter a session.
 *
 * One Durable Object per connection id. The idle control socket is
 * hibernatable, so a connected machine costs nothing while unused.
 */
import { DurableObject } from "cloudflare:workers";

export interface Env {
  HOST_RELAY: DurableObjectNamespace<HostRelay>;
  HOST_RELAY_SECRET?: string;
  HOST_RELAY_ROTATION_SECRET?: string;
  HOST_RELAY_ROTATION_START?: string;
  HOST_RELAY_ROTATION_END?: string;
  HOST_RELAY_HANDOVER?: string;
}

const CONNECTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOKEN_ID = /^[A-Za-z0-9_-]{16,64}$/;
const ROUTE = /^\/v1\/hosts\/([0-9a-f-]{36})\/(agent|client|revoke|status|exec|stream\/([A-Za-z0-9_-]{16,64}))$/;
const CLOCK_SKEW_SECONDS = 120;
const MAX_TICKET_LIFETIME_SECONDS = 120;
const MAX_GENERATION = 1_000_000_000;
const MAX_STREAMS = 8;
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_PENDING_BYTES = 256 * 1024;
const STREAM_ATTACH_TIMEOUT_MS = 10_000;
const MIN_SECRET_LENGTH = 32;
const MAX_EXEC_BODY_BYTES = 16 * 1024;
const MAX_EXEC_REPLY_BYTES = 1024 * 1024;
const MAX_EXEC_WAIT_MS = 140_000;
const EXEC_GRACE_MS = 15_000;

const encoder = new TextEncoder();

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

type Issuers = { primary: string; secondary: string | null };
type RelayPolicy = {
  mode: "standard" | "handover";
  dashboard: Issuers;
  connector: (id: string, generation: number) => Issuers;
};

function exactObject(value: unknown, fields: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

function relayPolicy(env: Env): RelayPolicy | null {
  const original = env.HOST_RELAY_SECRET;
  if (typeof original !== "string" || original.length < MIN_SECRET_LENGTH) return null;
  const raw = env.HOST_RELAY_HANDOVER;
  if (raw === undefined) {
    const dashboard = { primary: original, secondary: rotationSecret(env) };
    return { mode: "standard", dashboard, connector: () => dashboard };
  }
  if (typeof raw !== "string" || raw.length > 4096) return null;
  let config: unknown;
  try {
    config = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!exactObject(config, ["version", "successor", "devices"]) || config.version !== 1) return null;
  const { successor, devices } = config;
  if (typeof successor !== "string" || !/^[a-f0-9]{64}$/.test(successor) || successor === original) return null;
  if (!Array.isArray(devices) || devices.length < 1 || devices.length > 16) return null;
  const pins = new Map<string, number>();
  for (const device of devices) {
    if (!exactObject(device, ["id", "generation"])) return null;
    const { id, generation } = device;
    if (typeof id !== "string" || !CONNECTION_ID.test(id) || pins.has(id)) return null;
    if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1 || generation > MAX_GENERATION) return null;
    pins.set(id, generation);
  }
  const dashboard = { primary: successor, secondary: null };
  const retired = { primary: original, secondary: null };
  return { mode: "handover", dashboard, connector: (id, generation) => pins.get(id) === generation ? retired : dashboard };
}

async function hmac(key: string, message: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message)));
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_");
  let end = encoded.length;
  while (end > 0 && encoded.charCodeAt(end - 1) === 61) end -= 1;
  return encoded.slice(0, end);
}

function fromBase64url(value: string): string | null {
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
    return atob(padded);
  } catch {
    return null;
  }
}

function sameString(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return diff === 0;
}

// Keep the original binding authoritative until operators explicitly promote
// the replacement. An incomplete rollout must never disable existing clients.
function rotationSecret(env: Env): string | null {
  const { HOST_RELAY_ROTATION_SECRET: key, HOST_RELAY_ROTATION_START: start, HOST_RELAY_ROTATION_END: end } = env;
  if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key) || key === env.HOST_RELAY_SECRET) return null;
  if (typeof start !== "string" || typeof end !== "string" || !/^\d{10}$/.test(start) || !/^\d{10}$/.test(end)) return null;
  const now = Math.floor(Date.now() / 1000);
  if (now < Number(start) || now >= Number(end) || Number(end) - Number(start) > 7 * 86400) return null;
  return key;
}

/** The secret a connector holds; derived, so the relay stores nothing per host. */
async function connectorSecret(master: string, connectionId: string, generation: number): Promise<string> {
  return hex(await hmac(master, `connector|${connectionId}|${generation}`));
}

async function adminToken(master: string): Promise<string> {
  return hex(await hmac(master, "admin|v1"));
}

async function ticketKey(master: string): Promise<string> {
  return hex(await hmac(master, "client-ticket|v1"));
}

async function connectorSignature(secret: string, kind: "agent" | "stream", connectionId: string, streamId: string, timestamp: number): Promise<string> {
  return hex(await hmac(secret, `${kind}|${connectionId}|${streamId}|${timestamp}`));
}

function randomToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(24)));
}

function isUpgrade(request: Request): boolean {
  return request.headers.get("upgrade")?.toLowerCase() === "websocket";
}

type StreamEntry = {
  generation: number;
  client: WebSocket;
  stream: WebSocket | null;
  pending: Array<string | ArrayBuffer>;
  pendingBytes: number;
  timer: ReturnType<typeof setTimeout> | null;
};

/**
 * End a control socket. The reason is sent as a message first: a server-side
 * close on an idle hibernatable socket can be flushed late, and the connector
 * acts on the message (reconnect, or stop for good when revoked).
 */
function retireAgent(socket: WebSocket, code: 4000 | 4001, reason: "replaced" | "revoked") {
  try {
    socket.send(JSON.stringify({ type: "closing", reason }));
  } catch {
    // Already gone.
  }
  try {
    socket.close(code, reason);
  } catch {
    // Already closed.
  }
}

/** The id given to a control socket when it was accepted (survives hibernation). */
function socketId(socket: WebSocket): string | null {
  try {
    const attachment = socket.deserializeAttachment() as { socketId?: unknown } | null;
    return typeof attachment?.socketId === "string" ? attachment.socketId : null;
  } catch {
    return null;
  }
}

function frameSize(data: string | ArrayBuffer): number {
  return typeof data === "string" ? encoder.encode(data).byteLength : data.byteLength;
}

export class HostRelay extends DurableObject<Env> {
  private streams = new Map<string, StreamEntry>();
  /** The one local-bridge command in flight for this connection, if any. */
  private exec: { id: string; socketId: string | null; settle: (reply: Record<string, unknown> | null) => void } | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keepalive pings are answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
  }

  /**
   * The machine's current control socket. A replaced socket can stay listed
   * (closing) for a while after its replacement connected, so pick the newest
   * one that is still open.
   */
  private liveAgent(): WebSocket | undefined {
    const open = this.ctx.getWebSockets("agent").filter((socket) => socket.readyState === WebSocket.OPEN);
    return open[open.length - 1];
  }

  private agentGeneration(agent: WebSocket): number {
    return Number(this.ctx.getTags(agent).find((tag) => tag.startsWith("gen:"))?.slice(4));
  }

  async fetch(request: Request): Promise<Response> {
    const policy = relayPolicy(this.env);
    if (!policy) return json(503, { error: "not_configured" });
    const url = new URL(request.url);
    const match = ROUTE.exec(url.pathname);
    if (!match || !CONNECTION_ID.test(match[1])) return json(404, { error: "not_found" });
    const connectionId = match[1];
    const route = match[2];
    const { dashboard } = policy;

    if (route === "revoke") return this.revoke(request, dashboard);
    if (route === "status") return this.status(request, dashboard);
    if (route === "exec") return this.execute(request, dashboard);
    if (!isUpgrade(request)) return json(426, { error: "websocket_required" });
    if (route === "agent") return this.acceptAgent(request, policy, connectionId);
    if (route === "client") return this.acceptClient(request, dashboard, connectionId);
    return this.acceptStream(request, policy, connectionId, match[3]);
  }

  // Check both signatures before selecting a result. All successful requests
  // still use the same revocation floor, ticket ledger and session limits.
  private async authenticates(issuers: Issuers, supplied: string, derive: (key: string) => Promise<string>): Promise<boolean> {
    const { primary: key, secondary: next } = issuers;
    const primary = sameString(supplied, await derive(key));
    if (!next) return primary;
    const secondary = sameString(supplied, await derive(next));
    return primary || secondary;
  }

  private authorizedAdmin(request: Request, dashboard: Issuers): Promise<boolean> {
    return this.authenticates(dashboard, request.headers.get("authorization") ?? "", async (key) => `Bearer ${await adminToken(key)}`);
  }

  private cachedMinGeneration: number | null = null;

  private async minGeneration(): Promise<number> {
    if (this.cachedMinGeneration !== null) return this.cachedMinGeneration;
    const stored = (await this.ctx.storage.get<number>("minGeneration")) ?? 1;
    this.cachedMinGeneration = stored;
    return stored;
  }

  private async verifyConnector(request: Request, policy: RelayPolicy, kind: "agent" | "stream", connectionId: string, streamId: string): Promise<number | null> {
    const generation = Number(request.headers.get("x-hivra-generation"));
    const timestamp = Number(request.headers.get("x-hivra-timestamp"));
    const signature = request.headers.get("x-hivra-signature") ?? "";
    if (!Number.isSafeInteger(generation) || generation < 1 || generation > MAX_GENERATION) return null;
    if (!Number.isSafeInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > CLOCK_SKEW_SECONDS) return null;
    if (!/^[0-9a-f]{64}$/.test(signature)) return null;
    if (generation < await this.minGeneration()) return null;
    const valid = await this.authenticates(policy.connector(connectionId, generation), signature, async (key) =>
      connectorSignature(await connectorSecret(key, connectionId, generation), kind, connectionId, streamId, timestamp));
    return valid ? generation : null;
  }

  private async revoke(request: Request, dashboard: Issuers): Promise<Response> {
    if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
    if (!(await this.authorizedAdmin(request, dashboard))) return json(401, { error: "unauthorized" });
    let minGeneration: unknown;
    try {
      const parsed = await request.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return json(400, { error: "invalid_request" });
      }
      minGeneration = (parsed as { minGeneration?: unknown }).minGeneration;
    } catch {
      return json(400, { error: "invalid_request" });
    }
    if (typeof minGeneration !== "number" || !Number.isSafeInteger(minGeneration) || minGeneration < 1 || minGeneration > MAX_GENERATION) {
      return json(400, { error: "invalid_request" });
    }
    const runExclusive: <T>(fn: () => Promise<T>) => Promise<T> =
      typeof this.ctx.blockConcurrencyWhile === "function"
        ? this.ctx.blockConcurrencyWhile.bind(this.ctx)
        : (fn) => fn();
    const next = await runExclusive(async () => {
      const current = await this.minGeneration();
      const updated = Math.max(current, minGeneration);
      await this.ctx.storage.put("minGeneration", updated);
      this.cachedMinGeneration = updated;
      return updated;
    });
    for (const socket of this.ctx.getWebSockets("agent")) {
      const gen = this.agentGeneration(socket);
      if (!Number.isFinite(gen) || gen < next) {
        if (this.exec && this.exec.socketId === socketId(socket)) {
          this.exec.settle(null);
        }
        retireAgent(socket, 4001, "revoked");
      }
    }
    // Revocation also ends sessions already running through the relay.
    for (const [streamId, entry] of this.streams) {
      if (entry) this.closeEntry(streamId, 4001, "revoked");
    }
    return json(200, { minGeneration: next });
  }

  /** Whether the machine's connector is connected now, for Hivra's control plane. */
  private async status(request: Request, dashboard: Issuers): Promise<Response> {
    if (request.method !== "GET") return json(405, { error: "method_not_allowed" });
    if (!(await this.authorizedAdmin(request, dashboard))) {
      return json(401, { error: "unauthorized" });
    }
    const agent = this.liveAgent();
    const generation = agent ? this.agentGeneration(agent) : null;
    return json(200, {
      online: Boolean(agent),
      generation: Number.isSafeInteger(generation) ? generation : null,
      minGeneration: await this.minGeneration(),
      sessions: this.streams.size,
    });
  }

  /**
   * Local bridge: hand one signed `exec` to the machine's control socket and
   * wait for its answer. The relay never reads or runs the command; the bridge
   * on the machine verifies the ticket and refuses anything not approved.
   */
  private async execute(request: Request, dashboard: Issuers): Promise<Response> {
    if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
    if (!(await this.authorizedAdmin(request, dashboard))) {
      return json(401, { error: "unauthorized" });
    }
    const text = await request.text();
    if (encoder.encode(text).byteLength > MAX_EXEC_BODY_BYTES) return json(413, { error: "too_large" });
    let body: { ticket?: unknown; request?: { timeoutSeconds?: unknown } };
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return json(400, { error: "invalid_request" });
      }
      body = parsed as typeof body;
    } catch {
      return json(400, { error: "invalid_request" });
    }
    if (typeof body !== "object" || body === null || Array.isArray(body) || typeof body.ticket !== "string" || body.ticket.length > 2048 || typeof body.request !== "object" || body.request === null || Array.isArray(body.request)) {
      return json(400, { error: "invalid_request" });
    }
    const agent = this.liveAgent();
    if (!agent) return json(503, { error: "host_offline" });
    if (this.exec) return json(429, { error: "bridge_busy" });
    const timeoutSeconds = typeof body.request.timeoutSeconds === "number" ? body.request.timeoutSeconds : 30;
    const waitMs = Math.min(MAX_EXEC_WAIT_MS, Math.max(1, timeoutSeconds) * 1000 + EXEC_GRACE_MS);
    const id = randomToken();
    const reply = await new Promise<Record<string, unknown> | null>((resolve) => {
      const settle = (value: Record<string, unknown> | null) => {
        clearTimeout(timer);
        if (this.exec?.id === id) this.exec = null;
        resolve(value);
      };
      const timer = setTimeout(() => settle(null), waitMs);
      this.exec = { id, socketId: socketId(agent), settle };
      try {
        agent.send(JSON.stringify({ type: "exec", id, ticket: body.ticket, request: body.request }));
      } catch {
        settle(null);
      }
    });
    if (!reply) {
      console.log(JSON.stringify({ event: "bridge_exec_no_answer", agents: this.ctx.getWebSockets("agent").length }));
      return json(504, { error: "no_answer" });
    }
    return json(200, reply);
  }

  private async acceptAgent(request: Request, policy: RelayPolicy, connectionId: string): Promise<Response> {
    const generation = await this.verifyConnector(request, policy, "agent", connectionId, "");
    if (generation === null) return json(401, { error: "unauthorized" });
    if (generation < await this.minGeneration()) return json(401, { error: "unauthorized" });
    // One control socket per machine: a reconnect replaces the old one and clears any orphaned exec.
    for (const socket of this.ctx.getWebSockets("agent")) {
      if (this.exec && this.exec.socketId === socketId(socket)) {
        this.exec.settle(null);
      }
      retireAgent(socket, 4000, "replaced");
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], ["agent", `gen:${generation}`]);
    pair[1].serializeAttachment({ socketId: randomToken() });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private async acceptClient(request: Request, dashboard: Issuers, connectionId: string): Promise<Response> {
    const ticket = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(request.headers.get("authorization") ?? "");
    if (!ticket) return json(401, { error: "unauthorized" });
    const valid = await this.authenticates(dashboard, ticket[2], async (key) => base64url(await hmac(await ticketKey(key), ticket[1])));
    if (!valid) return json(401, { error: "unauthorized" });
    let payload: { aud?: unknown; exp?: unknown; jti?: unknown };
    try {
      payload = JSON.parse(fromBase64url(ticket[1]) ?? "") as typeof payload;
    } catch {
      return json(401, { error: "unauthorized" });
    }
    const now = Math.floor(Date.now() / 1000);
    if (payload.aud !== connectionId || typeof payload.exp !== "number" || payload.exp <= now
      || payload.exp > now + MAX_TICKET_LIFETIME_SECONDS || typeof payload.jti !== "string" || !TOKEN_ID.test(payload.jti)) {
      return json(401, { error: "unauthorized" });
    }
    const replayKey = `jti:${payload.jti}`;
    // Ticket consumption must be atomic: concurrent upgrades bearing the
    // same jti must not both pass storage.get before either put lands.
    const runExclusive: <T>(fn: () => Promise<T>) => Promise<T> =
      typeof this.ctx.blockConcurrencyWhile === "function"
        ? this.ctx.blockConcurrencyWhile.bind(this.ctx)
        : (fn) => fn();
    const replayed = await runExclusive(async () => {
      if (await this.ctx.storage.get(replayKey)) return true;
      await this.ctx.storage.put(replayKey, payload.exp);
      return false;
    });
    if (replayed) return json(401, { error: "unauthorized" });
    if (typeof this.ctx.waitUntil === "function") {
      this.ctx.waitUntil(this.forgetExpiredTickets(now));
    } else {
      void this.forgetExpiredTickets(now);
    }

    const agent = this.liveAgent();
    if (!agent) return json(503, { error: "host_offline" });
    if (this.streams.size >= MAX_STREAMS) return json(429, { error: "too_many_streams" });

    const streamId = randomToken();
    const pair = new WebSocketPair();
    const client = pair[1];
    client.accept();
    const entry: StreamEntry = {
      generation: this.agentGeneration(agent), client, stream: null, pending: [], pendingBytes: 0, timer: null,
    };
    this.streams.set(streamId, entry);
    entry.timer = setTimeout(() => this.closeEntry(streamId, 4504, "host did not answer"), STREAM_ATTACH_TIMEOUT_MS);
    client.addEventListener("message", (event) => this.forward(streamId, "client", event.data as string | ArrayBuffer));
    client.addEventListener("close", (event) => this.closeEntry(streamId, event.code === 1005 ? 1000 : event.code, "client closed"));
    client.addEventListener("error", () => this.closeEntry(streamId, 1011, "client error"));
    try {
      agent.send(JSON.stringify({ type: "open", stream: streamId }));
    } catch {
      this.closeEntry(streamId, 4503, "host offline");
      return json(503, { error: "host_offline" });
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private async acceptStream(request: Request, policy: RelayPolicy, connectionId: string, streamId: string): Promise<Response> {
    const generation = await this.verifyConnector(request, policy, "stream", connectionId, streamId);
    if (generation === null) return json(401, { error: "unauthorized" });
    if (generation < await this.minGeneration()) return json(401, { error: "unauthorized" });
    const entry = this.streams.get(streamId);
    if (!entry) return json(404, { error: "unknown_stream" });
    if (policy.mode === "handover") {
      const agent = this.liveAgent();
      if (!agent || generation !== entry.generation || generation !== this.agentGeneration(agent)) {
        return json(401, { error: "unauthorized" });
      }
    }
    if (entry.stream) return json(409, { error: "stream_attached" });
    const pair = new WebSocketPair();
    const stream = pair[1];
    stream.accept();
    entry.stream = stream;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    stream.addEventListener("message", (event) => this.forward(streamId, "stream", event.data as string | ArrayBuffer));
    stream.addEventListener("close", (event) => this.closeEntry(streamId, event.code === 1005 ? 1000 : event.code, "host closed"));
    stream.addEventListener("error", () => this.closeEntry(streamId, 1011, "host error"));
    for (const frame of entry.pending) {
      try {
        stream.send(frame);
      } catch {
        this.closeEntry(streamId, 1011, "stream send failed");
        return json(503, { error: "stream_closed" });
      }
    }
    entry.pending = [];
    entry.pendingBytes = 0;
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private forward(streamId: string, from: "client" | "stream", data: string | ArrayBuffer) {
    const entry = this.streams.get(streamId);
    if (!entry) return;
    const size = frameSize(data);
    if (size > MAX_FRAME_BYTES) {
      this.closeEntry(streamId, 1009, "frame too large");
      return;
    }
    if (from === "stream") {
      try {
        entry.client.send(data);
      } catch {
        this.closeEntry(streamId, 1011, "client send failed");
      }
      return;
    }
    if (entry.stream) {
      try {
        entry.stream.send(data);
      } catch {
        this.closeEntry(streamId, 1011, "stream send failed");
      }
      return;
    }
    // SSH clients speak first; hold their bytes until the machine joins.
    if (entry.pendingBytes + size > MAX_PENDING_BYTES) {
      this.closeEntry(streamId, 1009, "too much data before the host joined");
      return;
    }
    entry.pending.push(data);
    entry.pendingBytes += size;
  }

  private closeEntry(streamId: string, code: number, reason: string) {
    const entry = this.streams.get(streamId);
    if (!entry) return;
    this.streams.delete(streamId);
    if (entry.timer) clearTimeout(entry.timer);
    const safeCode = code === 1000 || (code >= 3000 && code <= 4999) || code === 1009 || code === 1011 ? code : 1011;
    for (const socket of [entry.client, entry.stream]) {
      try {
        socket?.close(safeCode, reason);
      } catch {
        // Already closed.
      }
    }
  }

  private async forgetExpiredTickets(now: number) {
    const seen = await this.ctx.storage.list<number>({ prefix: "jti:", limit: 100 });
    const expired = [...seen].filter(([, exp]) => exp <= now).map(([key]) => key);
    if (expired.length) await this.ctx.storage.delete(expired);
  }

  // Hibernation handlers: only the agent control socket is hibernatable.
  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string") return;
    if (message.length > MAX_EXEC_REPLY_BYTES) {
      if (this.exec && socketId(socket) === this.exec.socketId) {
        this.exec.settle({ ok: false, error: "reply_too_large" });
      }
      return;
    }
    try {
      const body = JSON.parse(message) as Record<string, unknown>;
      if (body.type === "ping") socket.send(JSON.stringify({ type: "pong" }));
      else if (body.type === "exec_result" && this.exec && body.id === this.exec.id && socketId(socket) === this.exec.socketId) {
        const { type: _type, id: _id, ...result } = body;
        this.exec.settle(result);
      }
    } catch {
      // Ignore anything that is not a ping or an answer.
    }
  }

  async webSocketClose(socket: WebSocket, code: number, reason: string) {
    // Only the socket the command went to ends it: a replaced socket's late close must not.
    if (this.exec && this.exec.socketId === socketId(socket)) this.exec.settle(null);
    const safeCode = code === 1000 || (code >= 3000 && code <= 4999) || code === 1009 || code === 1011 ? code : 1000;
    try {
      socket.close(safeCode, reason);
    } catch {
      // Already closed.
    }
  }

  async webSocketError(socket: WebSocket, _error: unknown) {
    if (this.exec && this.exec.socketId === socketId(socket)) this.exec.settle(null);
    try {
      socket.close(1011, "socket error");
    } catch {
      // Already closed.
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const policy = relayPolicy(env);
    if (url.pathname === "/health") return json(200, { ok: true, configured: policy !== null });
    if (!policy) return json(503, { error: "not_configured" });
    const match = ROUTE.exec(url.pathname);
    if (!match || !CONNECTION_ID.test(match[1])) return json(404, { error: "not_found" });
    const stub = env.HOST_RELAY.get(env.HOST_RELAY.idFromName(match[1]));
    return stub.fetch(request);
  },
} satisfies ExportedHandler<Env>;
