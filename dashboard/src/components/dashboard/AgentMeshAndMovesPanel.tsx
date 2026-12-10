"use client";

import { useCallback, useState, useRef } from "react";
import { usePolling } from "@/hooks/primitives";

const ZERO_MCP_SETUP_CMD = "hivra setup --no-mcp --accept-memory-consent";

interface MeshPeerView {
  peerId: string;
  runtime: string;
  location: "local" | "cloud";
  hostLabel: string;
  repoLabel: string | null;
  gitBranch: string | null;
  state: "working" | "idle" | "blocked" | "done" | "offline";
  summary: string;
  updatedAt: string;
}

interface MeshMessageView {
  messageId: string;
  threadId: string;
  fromPeerId: string;
  toPeerId: string;
  kind: string;
  status: string;
  hopDepth: number;
  bodyPreview: string;
  createdAt: string;
}

interface SessionMoveView {
  moveId: string;
  direction: "local_to_cloud" | "cloud_to_local";
  mode: "transfer" | "delegate";
  runtime: string;
  targetComputerId: string;
  state: string;
  hasBundle: boolean;
  bundlePurgedAt: string | null;
  resumeCommand: string | null;
  updatedAt: string;
}

interface AccountMeshResponse {
  peers: MeshPeerView[];
  recentMessages: MeshMessageView[];
  moves: SessionMoveView[];
}

function stateBadgeStyle(state: MeshPeerView["state"]): { background: string; color: string } {
  switch (state) {
    case "working":
      return { background: "rgba(59,130,246,0.16)", color: "#60a5fa" };
    case "blocked":
      return { background: "rgba(239,68,68,0.16)", color: "#f87171" };
    case "done":
      return { background: "rgba(34,197,94,0.16)", color: "#4ade80" };
    default:
      return { background: "rgba(127,127,127,0.16)", color: "inherit" };
  }
}

export function AgentMeshAndMovesPanel() {
  const [data, setData] = useState<AccountMeshResponse>({
    peers: [],
    recentMessages: [],
    moves: [],
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionStatus, setActionStatus] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [activePeerId, setActivePeerId] = useState<string | null>(null);
  const [peerDraft, setPeerDraft] = useState("");
  const [broadcastOpen, setBroadcastOpen] = useState(false);
  const [broadcastDraft, setBroadcastDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const onExtAbort = () => controller.abort();
    signal?.addEventListener("abort", onExtAbort, { once: true });
    if (signal?.aborted) controller.abort();
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/account/shared-memory/mesh", {
        cache: "no-store",
        signal: controller.signal,
      });
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      if (!res.ok) {
        throw new Error(`Failed to load agent mesh (${res.status})`);
      }
      const json = (await res.json()) as { data?: AccountMeshResponse } & Partial<AccountMeshResponse>;
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      const payload = json.data ?? json;
      setData({
        peers: Array.isArray(payload.peers) ? payload.peers : [],
        recentMessages: Array.isArray(payload.recentMessages) ? payload.recentMessages : [],
        moves: Array.isArray(payload.moves) ? payload.moves : [],
      });
    } catch (err) {
      if (controller.signal.aborted || seq !== loadSeqRef.current || (err instanceof Error && err.name === "AbortError")) return;
      setError(err instanceof Error ? err.message : "Could not load agent mesh.");
    } finally {
      signal?.removeEventListener("abort", onExtAbort);
      if (!controller.signal.aborted && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  usePolling(load, { intervalMs: 30_000, enabled: true, immediate: true });

  const handleCopyCommand = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(ZERO_MCP_SETUP_CMD).then(() => {
        setCopied(true);
      }).catch(() => {
        setError("Could not copy command to clipboard.");
      });
    } else {
      setError("Clipboard access is unavailable in this browser context.");
    }
  };

  const postMeshAction = async (payload: Record<string, unknown>, successText: string) => {
    if (submittingRef.current) return false;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    setActionStatus(null);
    try {
      const res = await fetch("/api/account/shared-memory/mesh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        throw new Error(json.error || `Action failed (${res.status})`);
      }
      setActionStatus(successText);
      await load();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Mesh action failed.");
      return false;
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleSendPeerMessage = async (toPeerId: string) => {
    const trimmed = peerDraft.trim();
    if (!trimmed) return;
    const ok = await postMeshAction(
      { action: "send", toPeerId, body: trimmed },
      `Message sent to ${toPeerId}.`,
    );
    if (ok) {
      setPeerDraft("");
      setActivePeerId(null);
    }
  };

  const handleBroadcast = async () => {
    const trimmed = broadcastDraft.trim();
    if (!trimmed) return;
    const ok = await postMeshAction(
      { action: "broadcast", body: trimmed },
      `Broadcast sent to ${data.peers.length} online agent(s).`,
    );
    if (ok) {
      setBroadcastDraft("");
      setBroadcastOpen(false);
    }
  };

  const handleRollbackMove = async (moveId: string) => {
    await postMeshAction(
      { action: "rollback_move", moveId },
      `Marked move ${moveId} as rolled back.`,
    );
  };

  const localPeers = data.peers.filter((p) => p.location !== "cloud");
  const cloudPeers = data.peers.filter((p) => p.location === "cloud");

  return (
    <section
      aria-label="Local and Cloud Agent Mesh"
      style={{
        marginTop: 24,
        padding: 16,
        borderRadius: 10,
        border: "1px solid var(--border-subtle, rgba(127,127,127,0.25))",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div>
          <h3 style={{ margin: 0, fontSize: 16 }}>Local ↔ Cloud Agent Mesh &amp; Session Moves</h3>
          <p style={{ margin: "4px 0 0", fontSize: 13, opacity: 0.8 }}>
            Connect local Claude Code, Claude Desktop, Codex, Cursor, and cloud agents with zero MCP required.
          </p>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          {data.peers.length > 0 ? (
            <button
              type="button"
              onClick={() => setBroadcastOpen((v) => !v)}
              disabled={submitting}
            >
              Broadcast
            </button>
          ) : null}
          <button type="button" onClick={() => void load()} disabled={loading}>
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </div>

      <div
        style={{
          marginTop: 12,
          padding: 10,
          borderRadius: 8,
          background: "rgba(127,127,127,0.08)",
          fontSize: 12,
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <span>
          <strong>Zero-MCP Quick Connect (CLI):</strong> <code>{ZERO_MCP_SETUP_CMD}</code>
        </span>
        <button type="button" onClick={handleCopyCommand} style={{ fontSize: 11, padding: "4px 8px" }}>
          {copied ? "Copied" : "Copy"}
        </button>
      </div>

      {broadcastOpen ? (
        <div style={{ marginTop: 12, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <input
            type="text"
            aria-label="Broadcast message"
            placeholder="Message all online local & cloud agents…"
            value={broadcastDraft}
            onChange={(e) => setBroadcastDraft(e.target.value)}
            style={{ flex: 1, minWidth: 220, padding: "6px 8px", fontSize: 13 }}
          />
          <button
            type="button"
            disabled={submitting || !broadcastDraft.trim()}
            onClick={() => void handleBroadcast()}
          >
            Send Broadcast
          </button>
        </div>
      ) : null}

      {error ? (
        <p role="alert" style={{ marginTop: 12, color: "var(--danger, #e5484d)", fontSize: 13 }}>
          {error}
        </p>
      ) : null}
      {actionStatus ? (
        <p role="status" style={{ marginTop: 12, fontSize: 13, opacity: 0.85 }}>
          {actionStatus}
        </p>
      ) : null}

      <div style={{ marginTop: 16 }}>
        <h4 style={{ margin: "0 0 8px", fontSize: 14 }}>Live Agent Roster ({data.peers.length})</h4>
        {data.peers.length === 0 ? (
          <p style={{ margin: 0, fontSize: 13, opacity: 0.75 }}>
            No online local or cloud agents reporting presence right now.
          </p>
        ) : (
          <div style={{ display: "grid", gap: 10 }}>
            {[
              { title: `Local Agents (${localPeers.length})`, list: localPeers },
              { title: `Cloud Agents (${cloudPeers.length})`, list: cloudPeers },
            ]
              .filter((g) => g.list.length > 0)
              .map((group) => (
                <div key={group.title}>
                  <div style={{ fontSize: 12, fontWeight: 600, opacity: 0.75, marginBottom: 4 }}>
                    {group.title}
                  </div>
                  <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, display: "grid", gap: 6 }}>
                    {group.list.map((peer) => {
                      const badge = stateBadgeStyle(peer.state);
                      const isComposing = activePeerId === peer.peerId;
                      return (
                        <li key={peer.peerId}>
                          <strong>[{peer.location === "cloud" ? "Cloud" : "Local"}]</strong>{" "}
                          <code>{peer.peerId}</code> ({peer.runtime}
                          {peer.hostLabel ? ` · ${peer.hostLabel}` : ""}){" "}
                          <span
                            style={{
                              padding: "1px 6px",
                              borderRadius: 999,
                              fontSize: 11,
                              fontWeight: 600,
                              background: badge.background,
                              color: badge.color,
                            }}
                          >
                            {peer.state}
                          </span>
                          {peer.repoLabel ? <span> {peer.repoLabel}</span> : null}
                          {peer.gitBranch ? <span> [{peer.gitBranch}]</span> : null}
                          {peer.summary ? <span>: {peer.summary}</span> : null}{" "}
                          <button
                            type="button"
                            style={{ fontSize: 11, padding: "2px 6px", marginLeft: 4 }}
                            onClick={() => {
                              setActivePeerId(isComposing ? null : peer.peerId);
                              setPeerDraft("");
                            }}
                          >
                            {isComposing ? "Cancel" : "Message"}
                          </button>
                          {isComposing ? (
                            <div style={{ marginTop: 6, display: "flex", gap: 6, alignItems: "center" }}>
                              <input
                                type="text"
                                aria-label={`Message ${peer.peerId}`}
                                placeholder={`Send note to ${peer.peerId}…`}
                                value={peerDraft}
                                onChange={(e) => setPeerDraft(e.target.value)}
                                style={{ flex: 1, padding: "4px 8px", fontSize: 12 }}
                              />
                              <button
                                type="button"
                                disabled={submitting || !peerDraft.trim()}
                                onClick={() => void handleSendPeerMessage(peer.peerId)}
                                style={{ fontSize: 11, padding: "4px 8px" }}
                              >
                                Send
                              </button>
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
          </div>
        )}
      </div>

      {data.recentMessages.length > 0 ? (
        <div style={{ marginTop: 16 }}>
          <h4 style={{ margin: "0 0 8px", fontSize: 14 }}>Recent Peer Coordination</h4>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, display: "grid", gap: 6 }}>
            {data.recentMessages.map((msg) => (
              <li key={msg.messageId}>
                <code>{msg.fromPeerId}</code> → <code>{msg.toPeerId}</code> ({msg.kind}, {msg.status}):{" "}
                <span>{msg.bodyPreview}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {data.moves.length > 0 ? (
        <div style={{ marginTop: 16 }}>
          <h4 style={{ margin: "0 0 8px", fontSize: 14 }}>Recent Local ↔ Cloud Moves</h4>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, display: "grid", gap: 6 }}>
            {data.moves.map((m) => (
              <li key={m.moveId}>
                <strong>{m.direction === "cloud_to_local" ? "Cloud → Local" : "Local → Cloud"}</strong>{" "}
                ({m.mode}, {m.runtime}) → <code>{m.targetComputerId}</code> · {m.state}
                {m.bundlePurgedAt ? " · bundle purged" : ""}
                {m.state === "active" || m.state === "pending" ? (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => void handleRollbackMove(m.moveId)}
                    style={{ fontSize: 11, padding: "2px 6px", marginLeft: 8 }}
                  >
                    Rollback
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
