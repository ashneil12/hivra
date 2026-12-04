"use client";

interface TerminalReconnectBannerProps {
  connState: "connecting" | "error" | "closed";
  errMsg: string | null;
  onReconnect: () => void;
}

export function TerminalReconnectBanner({
  connState,
  errMsg,
  onReconnect,
}: TerminalReconnectBannerProps) {
  return (
    <div
      data-testid="terminal-reconnect-banner"
      style={{
        position: "absolute",
        inset: 0,
        pointerEvents: "none",
        background: "rgba(5, 7, 17, 0.32)",
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "center",
        paddingTop: 12,
      }}
    >
      <div
        style={{
          pointerEvents: "auto",
          display: "inline-flex",
          alignItems: "center",
          gap: 10,
          padding: "6px 12px",
          borderRadius: 999,
          border: "1px solid rgba(148, 163, 184, 0.25)",
          background: "rgba(9, 13, 26, 0.94)",
          color: "#e2e8f0",
          fontSize: 11,
          fontFamily: '"JetBrains Mono", monospace',
        }}
      >
        <span>
          {connState === "connecting"
            ? "Reconnecting — your terminal history is still here"
            : errMsg ?? "Disconnected — your terminal history is still here"}
        </span>
        {connState !== "connecting" && (
          <button
            type="button"
            onClick={onReconnect}
            style={{
              border: "1px solid rgba(45, 212, 191, 0.35)",
              borderRadius: 999,
              background: "rgba(45, 212, 191, 0.14)",
              color: "#99f6e4",
              padding: "2px 8px",
              fontSize: 11,
              cursor: "pointer",
            }}
          >
            Retry
          </button>
        )}
      </div>
    </div>
  );
}
