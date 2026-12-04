"use client";

import { useCallback, useState } from "react";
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
  const [copied, setCopied] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/account/shared-memory/mesh", {
        cache: "no-store",
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        throw new Error(`Failed to load agent mesh (${res.status})`);
      }
      const json = (await res.json()) as { data?: AccountMeshResponse } & Partial<AccountMeshResponse>;
      const payload = json.data ?? json;
      setData({
        peers: Array.isArray(payload.peers) ? payload.peers : [],
        recentMessages: Array.isArray(payload.recentMessages) ? payload.recentMessages : [],
        moves: Array.isArray(payload.moves) ? payload.moves : [],
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      setError(err instanceof Error ? err.message : "Could not load agent mesh.");
    } finally {
      setLoading(false);
    }
  }, []);

  usePolling(load, { intervalMs: 30_000, enabled: true, immediate: true });

  const handleCopyCommand = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(ZERO_MCP_SETUP_CMD).then(() => {
        setCopied(true);
      });
    }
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
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
        <div>
          <h3 style={{ margin: 0, fontSize: 16 }}>Local ↔ Cloud Agent Mesh &amp; Session Moves</h3>
          <p style={{ margin: "4px 0 0", fontSize: 13, opacity: 0.8 }}>
            Connect local Claude Code, Claude Desktop, Codex, Cursor, and cloud agents with zero MCP required.
          </p>
        </div>
        <button type="button" onClick={() => void load()} disabled={loading}>
          {loading ? "Refreshing…" : "Refresh"}
        </button>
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

      {error ? (
        <p role="alert" style={{ marginTop: 12, color: "var(--danger, #e5484d)", fontSize: 13 }}>
          {error}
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
                          {peer.summary ? <span>: {peer.summary}</span> : null}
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
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
