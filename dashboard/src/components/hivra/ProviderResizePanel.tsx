"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useLatestRef } from "@/hooks/primitives";
import { Loader2, RefreshCw } from "lucide-react";
import {
  confirmProviderResize,
  getProviderResizeState,
  ProviderResizeApiError,
  reviewProviderResize,
  type HivraAgent,
} from "@/lib/hivra/agent-api";
import { useReportManageFeedback, type ManageFeedback } from "./ManageLayout";
import {
  type ProviderResizeCatalog,
  type ProviderResizeOperationView,
  type ProviderResizeQuote,
} from "@/lib/hivra/provider-agent-resize-contract";

const label: React.CSSProperties = {
  fontFamily: "var(--font-mono)", fontSize: 10, fontWeight: 700,
  textTransform: "uppercase", letterSpacing: "0.16em", color: "var(--text-muted)",
};
const card: React.CSSProperties = {
  border: "1px solid var(--hg-stroke)", borderRadius: 14, background: "var(--hg-glass)", backdropFilter: "blur(var(--hg-glass-blur)) saturate(1.3)", WebkitBackdropFilter: "blur(var(--hg-glass-blur)) saturate(1.3)", boxShadow: "var(--hg-glass-edge), var(--hg-shadow-sm)",
  padding: 18, display: "grid", gap: 14, boxSizing: "border-box", minWidth: 0,
  gridTemplateColumns: "minmax(0, 1fr)", marginBottom: 20,
};
const button: React.CSSProperties = {
  border: "1px solid var(--ink-black)", background: "var(--ink-black)", color: "var(--bg-surface)",
  fontSize: 10, textTransform: "uppercase", letterSpacing: "0.1em", fontWeight: 800,
  padding: "9px 14px", display: "inline-flex", alignItems: "center", gap: 7, minHeight: 40,
};
const ghost: React.CSSProperties = { ...button, border: "1px solid var(--etched-border)", background: "transparent", color: "var(--ink-black)" };

function compactPrice(value: string): string {
  const [whole, fraction = ""] = value.split(".");
  // Remove provider padding only: preserve every meaningful quoted digit.
  let end = fraction.length; while (end > 0 && fraction.charCodeAt(end - 1) === 48) end -= 1;
  return `${whole}.${fraction.slice(0, end).padEnd(2, "0")}`;
}

function serverPlanPrice(size: ProviderResizeQuote["source"]): string {
  return `${size.price.currency} ${compactPrice(size.price.monthlyGross)}/month · ${size.price.currency} ${compactPrice(size.price.hourlyGross)}/hour`;
}

function operationNeedsObservation(operation: ProviderResizeOperationView): boolean {
  return ["request_uncertain", "action_pending", "provider_pending"].includes(operation.stage);
}

export function ProviderResizePanel({ agent, onChanged, onFeedbackChange }: {
  agent: HivraAgent;
  onChanged: () => void;
  /** A saved resize in progress or a failure, for Manage to show while Resources is closed. */
  onFeedbackChange?: (feedback: ManageFeedback) => void;
}) {
  const [catalog, setCatalog] = useState<ProviderResizeCatalog | null>(null);
  const [operation, setOperation] = useState<ProviderResizeOperationView | null>(null);
  const [quote, setQuote] = useState<ProviderResizeQuote | null>(null);
  const [target, setTarget] = useState("");
  const [requestId, setRequestId] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  // The server's reason this computer's server type can't change here, or null.
  const [unsupported, setUnsupported] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const completed = useRef<string | null>(null);
  const shutdownContinuation = useRef<string | null>(null);
  const targetRef = useRef("");
  const agentIdRef = useRef(agent.id);
  const loadSeqRef = useRef(0);
  const busyRef = useRef(false);
  if (agentIdRef.current !== agent.id) {
    agentIdRef.current = agent.id;
    loadSeqRef.current += 1;
    busyRef.current = false;
    completed.current = null;
    shutdownContinuation.current = null;
    targetRef.current = "";
  }
  // Read through a ref: the page passes a new inline onChanged on every render,
  // and load must not be recreated (and re-fetched) because of it.
  const onChangedRef = useLatestRef(onChanged);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const targetAgentId = agent.id;
    try {
      const state = await getProviderResizeState(targetAgentId);
      if (seq !== loadSeqRef.current || agentIdRef.current !== targetAgentId) return;
      setCatalog(state.catalog);
      setOperation(state.operation);
      setUnsupported(null);
      setError(null);
      if (state.operation?.shutdownRequired && shutdownContinuation.current !== state.operation.operationId) {
        // Resume only this persisted, already-confirmed operation. A failed
        // response is not automatically retried, and the server owns dispatch.
        shutdownContinuation.current = state.operation.operationId;
        busyRef.current = true;
        setBusy(true);
        try {
          const continued = await confirmProviderResize({ agentId: targetAgentId,
            operationId: state.operation.operationId,
            quoteFingerprint: state.operation.quote.quoteFingerprint });
          if (seq !== loadSeqRef.current || agentIdRef.current !== targetAgentId) return;
          setOperation(continued);
          if (continued.shutdownReadinessWaiting === true) {
            // The server explicitly confirms no shutdown marker was consumed.
            // A later ready observation may continue; unknown POSTs never retry.
            shutdownContinuation.current = null;
          }
          if (continued.stage === "succeeded") onChangedRef.current();
        } finally {
          if (agentIdRef.current === targetAgentId) {
            busyRef.current = false;
            setBusy(false);
          }
        }
      }
      if (state.catalog) {
        const nextTarget = state.catalog.offers.some((offer) => offer.serverType === targetRef.current)
          ? targetRef.current
          : state.catalog.offers[0]?.serverType ?? "";
        if (nextTarget !== targetRef.current) {
          targetRef.current = nextTarget;
          setTarget(nextTarget);
          setQuote(null);
          setRequestId(null);
          setConfirmed(false);
        }
      }
      if (state.operation?.stage === "succeeded" && completed.current !== state.operation.operationId) {
        completed.current = state.operation.operationId;
        onChangedRef.current();
      }
    } catch (cause) {
      if (seq !== loadSeqRef.current || agentIdRef.current !== targetAgentId) return;
      if (cause instanceof ProviderResizeApiError && ["not_found", "not_supported"].includes(String(cause.code))) {
        setUnsupported(cause.message || "Hetzner didn't confirm a resize for this server.");
        setCatalog(null);
        setOperation(null);
        return;
      }
      setError(cause instanceof Error ? cause.message : "Could not check Hetzner resize options.");
    } finally {
      if (seq === loadSeqRef.current && agentIdRef.current === targetAgentId) setLoading(false);
    }
  }, [agent.id, onChangedRef]);

  useEffect(() => {
    void load();
  }, [load, agent.status, agent.resize_stage]);

  useEffect(() => {
    if (!operation || !operationNeedsObservation(operation)) return;
    const timer = window.setTimeout(() => void load(), 4_000);
    return () => window.clearTimeout(timer);
  }, [operation, load]);

  useEffect(() => {
    if (!quote) return;
    let timer: number | undefined;
    const expireAt = Date.parse(quote.expiresAt);
    const checkExpiry = () => {
      const remaining = expireAt - Date.now();
      if (!Number.isFinite(remaining) || remaining <= 0) {
        setQuote((current) => current?.operationId === quote.operationId ? null : current);
        setRequestId((current) => current === quote.operationId ? null : current);
        setConfirmed(false);
        setError("That Hetzner server-plan price review expired. Review the current price and downtime again.");
        return;
      }
      timer = window.setTimeout(checkExpiry, Math.min(remaining + 25, 30_000));
    };
    checkExpiry();
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [quote]);

  const selectTarget = (value: string) => {
    targetRef.current = value;
    setTarget(value);
    setQuote(null);
    setRequestId(null);
    setConfirmed(false);
    setError(null);
  };

  const review = async () => {
    if (!target || busyRef.current) return;
    busyRef.current = true;
    const targetAgentId = agent.id;
    const stableId = requestId ?? crypto.randomUUID();
    setRequestId(stableId);
    setBusy(true);
    setError(null);
    try {
      const reviewed = await reviewProviderResize({ agentId: targetAgentId, operationId: stableId, targetServerType: target });
      if (agentIdRef.current !== targetAgentId) return;
      const reviewedExpiry = Date.parse(reviewed.expiresAt);
      if (!Number.isFinite(reviewedExpiry) || Date.now() >= reviewedExpiry) {
        setRequestId(null);
        setQuote(null);
        setError("That Hetzner server-plan price review expired. Review the current price and downtime again.");
        return;
      }
      setQuote(reviewed);
      setConfirmed(false);
    } catch (cause) {
      if (agentIdRef.current === targetAgentId) {
        setError(cause instanceof Error ? cause.message : "Could not review this Hetzner resize.");
      }
    } finally {
      if (agentIdRef.current === targetAgentId) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  const apply = async (saved: ProviderResizeQuote) => {
    if (busyRef.current) return;
    busyRef.current = true;
    // Invalidate any in-flight poll so it cannot overwrite the confirmed operation.
    loadSeqRef.current += 1;
    const targetAgentId = agent.id;
    setBusy(true);
    setError(null);
    try {
      const result = await confirmProviderResize({
        agentId: targetAgentId,
        operationId: saved.operationId,
        quoteFingerprint: saved.quoteFingerprint,
      });
      if (agentIdRef.current !== targetAgentId) return;
      setOperation(result);
      setCatalog(null);
      setQuote(null);
      // Refresh the parent lifecycle immediately, including the active lease:
      // a saved resize must not leave a stale Stopped header/Start control.
      onChanged();
    } catch (cause) {
      if (agentIdRef.current === targetAgentId) {
        setError(cause instanceof Error ? cause.message : "The saved Hetzner resize could not be confirmed.");
      }
    } finally {
      if (agentIdRef.current === targetAgentId) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  useReportManageFeedback(onFeedbackChange, error ? { kind: "alert", message: error }
    : operation && operationNeedsObservation(operation) ? { kind: "status", message: operation.message } : null);

  const size = `${agent.cpu} CPU / ${agent.ram} GB`;
  // Resources is never empty: while the server is asked, say so; when it
  // can't change this server type, show the fixed size and the server's reason.
  if (loading) {
    return <div role="status" style={{ ...card, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.55 }}>Checking Hetzner resize options…</div>;
  }
  if (unsupported) {
    return (
      <div style={card} data-testid="provider-resize-fixed">
        <div className="serif" style={{ fontSize: 16, fontWeight: 600, color: "var(--ink-black)" }}>Fixed size · {size}</div>
        <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.55 }}>
          Hivra can&apos;t change this Hetzner server type from here. {unsupported}
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="mono" style={{ ...label, marginBottom: 10 }}>Resize</div>
      <div style={card} data-testid="provider-resize-panel">
        {error ? <div role="alert" style={{ border: "1px solid var(--hg-bad)", padding: "10px 12px", fontSize: 12, lineHeight: 1.5 }}>{error}</div> : null}
        {operation ? (
          <>
            <div>
              <div className="serif" style={{ fontSize: 17 }}>Hetzner resize</div>
              <div role={["failed", "manual_attention", "request_uncertain"].includes(operation.stage) ? "alert" : "status"}
                style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.6, marginTop: 5 }}>
                {operation.message}
              </div>
            </div>
            <div className="mono" style={{ fontSize: 11 }}>
              {operation.quote.source.serverType} → {operation.quote.target.serverType} · existing {operation.quote.existingDiskGb} GB disk retained
            </div>
            {operation.stage === "dispatch_pending" || operation.shutdownRequired ? (
              <button type="button" disabled={busy} onClick={() => void apply(operation.quote)} style={{ ...button, width: "fit-content", opacity: busy ? 0.6 : 1 }}>
                {busy ? <Loader2 size={13} style={{ animation: "spin 1s linear infinite" }} /> : null} Continue saved resize
              </button>
            ) : null}
            {["manual_attention", "request_uncertain", "action_pending", "provider_pending"].includes(operation.stage) ? (
              <button type="button" disabled={busy} onClick={() => void load()} style={{ ...ghost, width: "fit-content", opacity: busy ? 0.6 : 1 }}>
                <RefreshCw size={13} /> Check Hetzner status
              </button>
            ) : null}
            {["succeeded", "failed", "cancelled"].includes(operation.stage) ? (
              <button type="button" disabled={busy} onClick={() => void load()} style={{ ...ghost, width: "fit-content" }}>
                <RefreshCw size={13} /> Review current server
              </button>
            ) : null}
          </>
        ) : catalog ? (
          <>
            <div>
              <div className="serif" style={{ fontSize: 17 }}>Current Hetzner server</div>
              <div className="mono" style={{ fontSize: 11.5, marginTop: 5 }}>
                {catalog.current.serverType} · {catalog.current.cores} CPU · {catalog.current.memoryGb} GB RAM · {catalog.existingDiskGb} GB existing disk
              </div>
            </div>
            {catalog.providerPowerState !== "off" || agent.status !== "stopped" ? (
              <div role="status" style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.6 }}>
                Stop this computer first. Hetzner requires downtime for a server-type resize, and Hivra leaves it stopped afterward for review. Provider billing continues while it is powered off.
              </div>
            ) : catalog.providerLocked ? (
              <div role="alert" style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.6 }}>
                Hetzner currently reports this server as locked. No resize request can be sent until that clears.
              </div>
            ) : catalog.offers.length === 0 ? (
              <div role="status" style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.6 }}>
                Hetzner has no compatible same-architecture server type available in {catalog.location} right now.
              </div>
            ) : (
              <>
                {/* A select's natural width is its longest option; the minmax track caps it to the card on phones. */}
                <label style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 6, fontSize: 11 }}>
                  <span className="mono" style={label}>Server type</span>
                  <select value={target} onChange={(event) => selectTarget(event.target.value)}
                    style={{ width: "100%", maxWidth: "100%", minWidth: 0, boxSizing: "border-box", padding: "9px 10px", minHeight: 44, border: "1px solid var(--etched-border)", borderRadius: 0, background: "var(--bg-surface)", color: "var(--ink-black)", textOverflow: "ellipsis" }}>
                    {catalog.offers.map((offer) => <option value={offer.serverType} key={offer.serverType}>
                      {offer.serverType} · {offer.cores} CPU · {offer.memoryGb} GB · {offer.price.currency} {compactPrice(offer.price.monthlyGross)}/month server plan
                    </option>)}
                  </select>
                </label>
                {!quote ? <button type="button" disabled={!target || busy} onClick={() => void review()} style={{ ...button, width: "fit-content", opacity: busy ? 0.6 : 1 }}>
                  {busy ? <Loader2 size={13} style={{ animation: "spin 1s linear infinite" }} /> : null} Review price &amp; downtime
                </button> : (
                  <div style={{ border: "1px solid var(--etched-border)", padding: 14, display: "grid", gap: 11 }}>
                    <div className="serif" style={{ fontSize: 16 }}>Review Hetzner billing and downtime</div>
                    <div style={{ fontSize: 12, lineHeight: 1.6 }}>
                      <div>Current server-plan price: {quote.source.serverType} · {serverPlanPrice(quote.source)}</div>
                      <div>New server-plan price: {quote.target.serverType} · {serverPlanPrice(quote.target)}</div>
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.6 }}>
                      These figures are for the server plan only. Your existing IPv4 and other separately billed Hetzner resources are excluded here and keep their separate charges. Confirming changes your Hetzner server-plan billing. The computer stays powered off during the change and remains stopped afterward. Its existing {quote.existingDiskGb} GB disk is retained exactly as-is; Hivra does not enlarge it, so a later compatible downgrade remains possible.
                    </div>
                    <label style={{ display: "flex", gap: 9, alignItems: "flex-start", fontSize: 12, lineHeight: 1.5 }}>
                      <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
                      I accept the new Hetzner billing and required downtime for this exact server type.
                    </label>
                    <button type="button" disabled={!confirmed || busy}
                      onClick={() => void apply(quote)} style={{ ...button, width: "fit-content", opacity: !confirmed || busy ? 0.5 : 1 }}>
                      {busy ? <Loader2 size={13} style={{ animation: "spin 1s linear infinite" }} /> : null} Resize on Hetzner
                    </button>
                  </div>
                )}
              </>
            )}
          </>
        ) : null}
      </div>
    </>
  );
}
