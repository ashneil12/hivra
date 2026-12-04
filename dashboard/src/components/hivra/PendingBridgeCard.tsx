"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import styles from "./ComputerAgentsPanel.module.css";
import { BRIDGE_CHANGED_EVENT, BRIDGE_POLL_MS, PendingRequests, load, post, type BridgeView } from "./LocalBridgePanel";

export function PendingBridgeCard() {
  const [view, setView] = useState<BridgeView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const offered = useRef(true);
  const bootstrapped = useRef(false);

  const refresh = useCallback(async () => {
    if (!offered.current) return;
    const result = await load();
    if (result.state === "not_offered") { offered.current = false; setView(null); return; }
    if (result.state === "ready") setView(result.view);
  }, []);

  const hasEnrolledComputer = (view?.computers.length ?? 0) > 0;

  useEffect(() => {
    const first = bootstrapped.current ? null : window.setTimeout(() => { bootstrapped.current = true; void refresh(); }, 0);
    const again = () => { void refresh(); };
    const visible = () => { if (!document.hidden) void refresh(); };
    const timer = offered.current && hasEnrolledComputer
      ? window.setInterval(() => { if (!document.hidden) void refresh(); }, BRIDGE_POLL_MS)
      : null;
    window.addEventListener(BRIDGE_CHANGED_EVENT, again);
    document.addEventListener("visibilitychange", visible);
    return () => {
      if (first !== null) window.clearTimeout(first);
      if (timer !== null) window.clearInterval(timer);
      window.removeEventListener(BRIDGE_CHANGED_EVENT, again);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [refresh, hasEnrolledComputer]);

  const pending = view?.requests.filter((request) => request.status === "pending") ?? [];
  if (!view || pending.length === 0) return null;

  async function decide(requestId: string, decision: "approve" | "deny" | "allow_hour") {
    setBusy(true); setError(null);
    const result = await post({ action: "decide", requestId, decision });
    setBusy(false);
    if (!result.ok) setError(result.message);
    await refresh();
    window.dispatchEvent(new Event(BRIDGE_CHANGED_EVENT));
  }

  return <section className={styles.section} aria-labelledby="pending-bridge-heading" data-testid="pending-bridge-card"
    style={{ margin: "12px 16px 0", flex: "none" }}>
    <div className={styles.panel}>
      <h3 id="pending-bridge-heading" className={styles.heading} style={{ margin: 0 }}>Waiting for your OK</h3>
      {error ? <p className={styles.note} role="alert">{error}</p> : null}
      <PendingRequests requests={pending} agents={view.agents} computers={view.computers} busy={busy} onDecide={(id, decision) => void decide(id, decision)} />
    </div>
  </section>;
}
