import os from "node:os";
import path from "node:path";

import { partitionPeersByLocation } from "../../hivra-agent-link/src/peer-roster.mjs";
import { isFeatureEnabled } from "./config.mjs";
import { resolveEffectiveCliDir } from "./hook-utils.mjs";
import {
  askPeer,
  deriveLocalPeerId,
  ensureMeshDaemon,
  listPeers,
  listPeersWithMeta,
  readPeerInbox,
  replyToPeerMessage,
  resolveMeshSocketPath,
  sendPeerMessage,
} from "./mesh-client.mjs";
import { discoverLocalSessionsWithMeta } from "./mesh-sessions.mjs";
import { isVirtualTargetNeedle, resolveMeshTarget } from "./mesh-targeting.mjs";
import { readAgentPolicy } from "./session-bridge.mjs";

const VALID_LOCATIONS = new Set(["local", "cloud"]);
const VALID_SESSION_RUNTIMES = new Set(["all", "claude", "claude-code", "codex", "antigravity", "agy"]);
const MAX_STDIN_BUFFER_BYTES = 2 * 1024 * 1024;

export const MESH_MCP_TOOL_DEFINITIONS = [
  {
    name: "mesh_list",
    description:
      "List active coding threads on the Hivra Agent Mesh (disposable temp/subagent/offline noise hidden by default; set include_ephemeral: true to show everything).",
    inputSchema: {
      type: "object",
      properties: {
        location: { type: "string", enum: ["local", "cloud"] },
        include_ephemeral: { type: "boolean", description: "Include hidden temp/subagent/offline runs (default false)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mesh_list_threads",
    description:
      "Alias for mesh_list: list active coding threads and recent resumable local sessions without raw ID clutter.",
    inputSchema: {
      type: "object",
      properties: {
        location: { type: "string", enum: ["local", "cloud"] },
        include_ephemeral: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mesh_ask",
    description:
      'Ask another coding thread a question without needing raw peer IDs or manual checkin. Accepts natural targets like "latest", "latest:antigravity", "antigravity", "claude", "codex", repo name, or alias. Auto-wakes resumable threads by default (set wake: false to queue only).',
    inputSchema: {
      type: "object",
      required: ["target", "question"],
      properties: {
        target: { type: "string", description: 'Natural target: "latest", "latest:antigravity", "claude", "codex", repo name, alias, or peer_id.' },
        question: { type: "string" },
        location: { type: "string", enum: ["local", "cloud"] },
        wake: { type: "boolean", description: "Auto-wake idle/resumable thread (default: true)." },
        silence_timeout_ms: { type: "number" },
        max_duration_ms: { type: "number" },
        thread_id: { type: "string" },
        files: { type: "array", items: { type: "string" } },
        with_git: { type: "boolean" },
        cwd: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mesh_send",
    description:
      'Send a message to another coding thread using natural targets ("latest", "claude", "codex", repo name, alias, or peer_id).',
    inputSchema: {
      type: "object",
      required: ["target", "body"],
      properties: {
        target: { type: "string" },
        body: { type: "string" },
        location: { type: "string", enum: ["local", "cloud"] },
        thread_id: { type: "string" },
        in_reply_to: { type: "string" },
        files: { type: "array", items: { type: "string" } },
        with_git: { type: "boolean" },
        no_ping: { type: "boolean" },
        cwd: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mesh_reply",
    description: "Reply to a specific Hivra Mesh message by message_id.",
    inputSchema: {
      type: "object",
      required: ["message_id", "body"],
      properties: {
        message_id: { type: "string" },
        body: { type: "string" },
        from_peer_id: { type: "string" },
        with_git: { type: "boolean" },
        no_ping: { type: "boolean" },
        cwd: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mesh_inbox",
    description: "Read unread Hivra Mesh messages for this workspace or a specific peer.",
    inputSchema: {
      type: "object",
      properties: {
        peer_id: { type: "string" },
        mark_read: { type: "boolean" },
        include_read: { type: "boolean" },
        cwd: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mesh_sessions",
    description: "Discover resumable local coding-agent sessions (Antigravity, Claude Code, Codex), hiding disposable/temp noise by default.",
    inputSchema: {
      type: "object",
      properties: {
        runtime: { type: "string", enum: ["all", "claude-code", "codex", "antigravity"] },
        cwd: { type: "string" },
        limit: { type: "number" },
        include_ephemeral: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
];

function toolResult(data, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function isPlainObject(val) {
  return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

function sanitizeFilesArray(raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error("files must be an array of strings.");
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error("files entries must be non-empty strings.");
    }
    out.push(item.trim());
  }
  return out;
}

function isObserveAllowedMeshTool(name, args) {
  if (
    name === "mesh_list" ||
    name === "mesh_list_threads" ||
    name === "mesh_sessions" ||
    name === "hivra_peer_list" ||
    name === "hivra_peer_sessions"
  ) {
    return true;
  }
  if (name === "mesh_inbox" || name === "hivra_peer_inbox") {
    return args?.mark_read === false;
  }
  return false;
}

export async function handleMeshMcpToolCall(
  name,
  rawArgs = {},
  { homeDir = os.homedir(), cliDir, env = process.env, socketPath: explicitSocketPath, senderPeerId: explicitSenderPeerId } = {},
) {
  if (!isPlainObject(rawArgs)) {
    return toolResult({ ok: false, code: "invalid_arguments", error: "Tool arguments must be a JSON object." }, true);
  }
  const args = rawArgs;
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  if (!isFeatureEnabled("agent-mesh", effectiveCliDir)) {
    return toolResult(
      {
        ok: false,
        code: "feature_disabled",
        error: 'Feature "agent-mesh" is disabled. Enable it with: hivra features enable agent-mesh',
      },
      true,
    );
  }

  const policy = readAgentPolicy({ homeDir, env });
  if (policy?.exists && policy.tier === "observe" && !isObserveAllowedMeshTool(name, args)) {
    return toolResult(
      {
        ok: false,
        code: "permission_denied",
        error: `Tool "${name}" is blocked in read-only "observe" permission tier.`,
      },
      true,
    );
  }

  const socketPath = explicitSocketPath || resolveMeshSocketPath({ homeDir, env });
  const includeEphemeral = Boolean(args.include_ephemeral || args.includeEphemeral || args.all);
  let location;
  if (args.location !== undefined) {
    const loc = String(args.location).trim().toLowerCase();
    if (!VALID_LOCATIONS.has(loc)) {
      return toolResult({ ok: false, code: "invalid_arguments", error: `Invalid location "${args.location}".` }, true);
    }
    location = loc;
  }

  if (name === "mesh_list" || name === "mesh_list_threads" || name === "hivra_peer_list") {
    await ensureMeshDaemon({ socketPath, cliDir: effectiveCliDir, homeDir, env });
    const { peers, offlineAliases, hiddenCount } = await listPeersWithMeta({
      socketPath,
      location,
      includeEphemeral,
    });
    const grouped = partitionPeersByLocation(peers);
    return toolResult({
      ok: true,
      count: peers.length,
      hiddenCount,
      hidden_count: hiddenCount,
      localCount: grouped.localCount,
      cloudCount: grouped.cloudCount,
      localPeers: grouped.localPeers,
      cloudPeers: grouped.cloudPeers,
      peers,
      offline_aliases: offlineAliases,
    });
  }

  if (name === "mesh_sessions" || name === "hivra_peer_sessions") {
    const rt = args.runtime !== undefined ? String(args.runtime).trim().toLowerCase() : "all";
    if (!VALID_SESSION_RUNTIMES.has(rt)) {
      return toolResult({ ok: false, code: "invalid_arguments", error: `Invalid runtime "${args.runtime}".` }, true);
    }
    const { sessions, hiddenCount } = discoverLocalSessionsWithMeta({
      runtime: rt,
      cwd: typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : null,
      limit: typeof args.limit === "number" ? args.limit : 20,
      includeEphemeral,
      homeDir,
      env,
    });
    return toolResult({ ok: true, count: sessions.length, hiddenCount, hidden_count: hiddenCount, sessions });
  }

  if (name === "mesh_ask" || name === "hivra_peer_ask") {
    await ensureMeshDaemon({ socketPath, cliDir: effectiveCliDir, homeDir, env });
    const askCwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : process.cwd();
    const senderPeerId = explicitSenderPeerId || deriveLocalPeerId({ cwd: askCwd, env });
    const rawTarget = String(args.target || args.to_peer_id || "").trim();
    const question = String(args.question || "").trim();
    if (!rawTarget || !question) {
      return toolResult({ ok: false, code: "invalid_arguments", error: "target and question are required." }, true);
    }
    const files = sanitizeFilesArray(args.files);
    const resolved = await resolveMeshTarget(rawTarget, {
      socketPath,
      homeDir,
      cliDir: effectiveCliDir,
      env,
      cwd: askCwd,
      location,
      fromPeerId: senderPeerId,
      autoRegister: true,
      command: "hivra mesh ask",
    });
    if (resolved.status === "ambiguous") {
      return toolResult(
        { ok: false, code: "ambiguous_peer", error: resolved.error, candidates: resolved.candidates || [] },
        true,
      );
    }
    if (resolved.status !== "matched" || !resolved.peer) {
      return toolResult(
        {
          ok: false,
          code: resolved.code || "peer_not_found",
          error: resolved.error || `Target "${rawTarget}" not found.`,
          recovery_hint: resolved.recovery_hint || "Run: hivra mesh ls",
        },
        true,
      );
    }
    const wantWake = name === "hivra_peer_ask" ? Boolean(args.wake) : args.wake !== false;
    const res = await askPeer(
      {
        fromPeerId: senderPeerId,
        toPeerId: resolved.peer.peer_id,
        question,
        location: resolved.peer.location || location,
        wake: wantWake,
        silenceTimeoutMs: typeof args.silence_timeout_ms === "number" ? args.silence_timeout_ms : undefined,
        maxDurationMs: typeof args.max_duration_ms === "number" ? args.max_duration_ms : undefined,
        threadId: typeof args.thread_id === "string" ? args.thread_id : undefined,
        files,
        withGit: args.with_git !== false,
        cwd: askCwd,
      },
      { socketPath, env },
    );
    if (wantWake && !res.answer && res.routed === "local_inbox_fallback") {
      return toolResult(
        {
          ...res,
          ok: false,
          target: resolved.peer,
          error: res.wake?.reason || res.wake?.error || "Wake failed",
          recovery_hint: res.wake?.recovery_hint || "Run: hivra mesh doctor",
        },
        true,
      );
    }
    return toolResult({ ...res, target: resolved.peer, auto_registered: Boolean(resolved.autoRegistered) });
  }

  if (name === "mesh_send" || name === "hivra_peer_send") {
    await ensureMeshDaemon({ socketPath, cliDir: effectiveCliDir, homeDir, env });
    const sendCwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : process.cwd();
    const senderPeerId = explicitSenderPeerId || deriveLocalPeerId({ cwd: sendCwd, env });
    const rawTarget = String(args.target || args.to_peer_id || "").trim();
    const body = String(args.body || "").trim();
    if (!rawTarget || !body) {
      return toolResult({ ok: false, code: "invalid_arguments", error: "target and body are required." }, true);
    }
    const files = sanitizeFilesArray(args.files);
    const resolved = await resolveMeshTarget(rawTarget, {
      socketPath,
      homeDir,
      cliDir: effectiveCliDir,
      env,
      cwd: sendCwd,
      location,
      fromPeerId: senderPeerId,
      autoRegister: true,
      command: "hivra mesh send",
    });
    if (resolved.status === "ambiguous") {
      return toolResult(
        { ok: false, code: "ambiguous_peer", error: resolved.error, candidates: resolved.candidates || [] },
        true,
      );
    }
    if (
      resolved.status === "none" &&
      (isVirtualTargetNeedle(rawTarget) || resolved.code === "cloud_location_required" || (resolved.candidates?.length || 0) > 0)
    ) {
      return toolResult(
        {
          ok: false,
          code: resolved.code || "peer_not_found",
          error: resolved.error || `Target "${rawTarget}" not found.`,
          recovery_hint: resolved.recovery_hint || "Run: hivra mesh ls",
        },
        true,
      );
    }
    const targetId = resolved.peer?.peer_id || rawTarget;
    const res = await sendPeerMessage(
      {
        fromPeerId: senderPeerId,
        toPeerId: targetId,
        body,
        location: resolved.peer?.location || location,
        threadId: typeof args.thread_id === "string" ? args.thread_id : undefined,
        inReplyTo: typeof args.in_reply_to === "string" ? args.in_reply_to : undefined,
        files,
        withGit: args.with_git !== false,
        ping: args.no_ping !== true,
        cwd: sendCwd,
      },
      { socketPath, env },
    );
    return toolResult(res);
  }

  if (name === "mesh_reply" || name === "hivra_peer_reply") {
    const messageId = String(args.message_id || "").trim();
    const body = String(args.body || "").trim();
    if (!messageId || !body) {
      return toolResult({ ok: false, code: "invalid_arguments", error: "message_id and body are required." }, true);
    }
    await ensureMeshDaemon({ socketPath, cliDir: effectiveCliDir, homeDir, env });
    const res = await replyToPeerMessage(
      {
        messageId,
        body,
        fromPeerId: typeof args.from_peer_id === "string" && args.from_peer_id.trim() ? args.from_peer_id.trim() : undefined,
        withGit: args.with_git !== false,
        ping: args.no_ping !== true,
        cwd: typeof args.cwd === "string" ? args.cwd : process.cwd(),
      },
      { socketPath, env },
    );
    return toolResult(res);
  }

  if (name === "mesh_inbox" || name === "hivra_peer_inbox") {
    await ensureMeshDaemon({ socketPath, cliDir: effectiveCliDir, homeDir, env });
    const markRead = policy?.exists && policy.tier === "observe" ? false : args.mark_read !== false;
    const includeRead = Boolean(args.include_read);
    const explicitPeer = typeof args.peer_id === "string" ? args.peer_id.trim() : "";
    if (explicitPeer) {
      const res = await readPeerInbox(explicitPeer, { markRead, includeRead, socketPath });
      const messages = Array.isArray(res?.messages) ? res.messages : [];
      return toolResult({
        ok: true,
        peer_id: res?.peer_id || explicitPeer,
        count: messages.length,
        messages,
        formatted: Array.isArray(res?.formatted) ? res.formatted : [],
      });
    }
    const cwdResolved = path.resolve(typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : process.cwd());
    const defaultPeerId = explicitSenderPeerId || deriveLocalPeerId({ cwd: cwdResolved, env });
    const onlineLocal = await listPeers({ socketPath, location: "local" }).catch(() => []);
    const targetPeerIds = new Set([defaultPeerId]);
    for (const p of onlineLocal) {
      if (p?.repo_root && path.resolve(p.repo_root) === cwdResolved) targetPeerIds.add(p.peer_id);
    }
    const results = await Promise.all(
      [...targetPeerIds].map((pid) => readPeerInbox(pid, { markRead, includeRead, socketPath })),
    );
    const messages = results.flatMap((r) => (Array.isArray(r?.messages) ? r.messages : []));
    const formatted = results.flatMap((r) => (Array.isArray(r?.formatted) ? r.formatted : []));
    return toolResult({ ok: true, peer_id: defaultPeerId, count: messages.length, messages, formatted });
  }

  return toolResult({ ok: false, error: `Unknown mesh MCP tool: ${name}` }, true);
}

export function createMeshMcpMessageHandler(opts = {}) {
  return async function handleMessage(msg) {
    if (!msg || typeof msg !== "object") return null;
    const { id, method, params } = msg;
    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "hivra-mesh", version: "0.1.0" },
        },
      };
    }
    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: MESH_MCP_TOOL_DEFINITIONS } };
    }
    if (method === "tools/call") {
      try {
        const result = await handleMeshMcpToolCall(
          params?.name,
          params?.arguments === undefined ? {} : params.arguments,
          opts,
        );
        return { jsonrpc: "2.0", id, result };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          result: toolResult(
            { ok: false, error: err instanceof Error ? err.message : String(err) },
            true,
          ),
        };
      }
    }
    if (id === undefined || id === null) return null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  };
}

export async function runMeshMcpServer({
  stdin = process.stdin,
  stdout = process.stdout,
  homeDir = os.homedir(),
  cliDir,
  env = process.env,
  socketPath,
} = {}) {
  const handleMessage = createMeshMcpMessageHandler({ homeDir, cliDir, env, socketPath });
  let buffer = "";
  const writeMsg = (payload) => {
    if (!payload) return;
    stdout.write(`${JSON.stringify(payload)}\n`);
  };

  await new Promise((resolve) => {
    stdin.setEncoding("utf8");
    const queue = [];
    let draining = false;
    let ended = false;
    const drain = async () => {
      if (draining) return;
      draining = true;
      try {
        while (queue.length > 0) {
          const line = queue.shift();
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch {
            writeMsg({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
            continue;
          }
          const resp = await handleMessage(parsed);
          if (resp) writeMsg(resp);
        }
      } finally {
        draining = false;
        if (ended && queue.length === 0) resolve();
      }
    };
    stdin.on("data", (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > MAX_STDIN_BUFFER_BYTES) {
        buffer = "";
        writeMsg({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request payload too large" } });
        return;
      }
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) queue.push(line);
      }
      drain().catch(() => {});
    });
    stdin.on("end", () => {
      const rest = buffer.trim();
      if (rest) queue.push(rest);
      ended = true;
      drain().catch(() => {});
      if (!draining && queue.length === 0) resolve();
    });
  });
}
