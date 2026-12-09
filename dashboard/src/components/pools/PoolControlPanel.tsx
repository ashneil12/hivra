"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { SlidersHorizontal } from "lucide-react";

import {
  ISOLATION_PROFILES,
  computePoolTelemetry,
  type PoolAgentAllocation,
  type PoolControlMode,
} from "@/lib/pools/pool-oversubscription";
import type { PlanKey } from "@/lib/subscription/plans";

interface PoolControlPanelProps {
  planKey: PlanKey;
  maxAgents?: number;
  agents: PoolAgentAllocation[];
  initialMode?: PoolControlMode;
  persistPreference?: boolean;
}

/**
 * Pool controls in plain English:
 * - Basic (default): one clean line showing running agents and storage.
 * - Advanced: shows live CPU, memory, fixed storage, shared headroom slider
 *   (1.0x dedicated up to 3.0x within your own plan), and each agent's usage.
 */
export function PoolControlPanel({
  planKey,
  maxAgents,
  agents,
  initialMode = "basic",
  persistPreference = false,
}: PoolControlPanelProps) {
  const [mode, setMode] = useState<PoolControlMode>(initialMode);
  const [oversub, setOversub] = useState<number>(2.0);
  const [saveNote, setSaveNote] = useState<string | null>(null);
  const userMutatedRef = useRef(false);
  const saveSeqRef = useRef(0);
  const saveAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    if (!persistPreference) return () => { mountedRef.current = false; saveAbortRef.current?.abort(); };
    const controller = new AbortController();
    fetch("/api/pools/telemetry", { cache: "no-store", signal: controller.signal })
      .then((res) => (res.ok ? res.json().catch(() => null) : null))
      .then((data: { preference?: { mode?: PoolControlMode; oversubscriptionRatio?: number } } | null) => {
        if (controller.signal.aborted || userMutatedRef.current || !data?.preference) return;
        if (data.preference.mode === "basic" || data.preference.mode === "advanced") {
          setMode(data.preference.mode);
        }
        if (typeof data.preference.oversubscriptionRatio === "number" && data.preference.oversubscriptionRatio >= 1) {
          setOversub(data.preference.oversubscriptionRatio);
        }
      })
      .catch(() => {
        // Keep local defaults if preference read fails.
      });
    return () => {
      mountedRef.current = false;
      controller.abort();
      saveAbortRef.current?.abort();
    };
  }, [persistPreference]);

  const save = (nextMode: PoolControlMode, nextRatio: number) => {
    userMutatedRef.current = true;
    if (!persistPreference) return;
    saveAbortRef.current?.abort();
    const controller = new AbortController();
    saveAbortRef.current = controller;
    const seq = ++saveSeqRef.current;
    setSaveNote("Saving...");
    fetch("/api/pools/telemetry", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: nextMode, oversubscriptionRatio: nextRatio }),
      signal: controller.signal,
    })
      .then((res) => {
        if (!mountedRef.current || seq !== saveSeqRef.current || controller.signal.aborted) return;
        setSaveNote(res.ok ? "Saved" : "Could not save right now");
      })
      .catch(() => {
        if (!mountedRef.current || seq !== saveSeqRef.current || controller.signal.aborted) return;
        setSaveNote("Could not save right now");
      });
  };

  const telemetry = useMemo(
    () =>
      computePoolTelemetry({
        planKey,
        mode,
        requestedOversubscription: oversub,
        agents,
      }),
    [planKey, mode, oversub, agents],
  );
  const resolvedMaxAgents =
    typeof maxAgents === "number" && Number.isFinite(maxAgents) && maxAgents >= 0
      ? maxAgents
      : telemetry.maxAgents;

  return (
    <section
      aria-label="Pool controls"
      style={{
        border: "1px solid var(--etched-border)",
        background: "var(--hg-fill-1)",
        borderRadius: 16,
        padding: "1rem 1.25rem",
        display: "grid",
        gap: 12,
      }}
    >
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>
          <strong style={{ color: "var(--text-primary)" }}>
            {resolvedMaxAgents >= 999
              ? `${telemetry.agentCount} agents`
              : `${telemetry.agentCount} of ${resolvedMaxAgents} agents`}
          </strong>{" "}
          · {telemetry.storageUsedGb} of {telemetry.storagePoolGb} GB storage
          {mode === "advanced" ? ` · ${telemetry.appliedOversubscriptionRatio}× shared headroom` : ""}
        </div>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
          {saveNote && <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{saveNote}</span>}
          <button
            type="button"
            onClick={() => {
              const nextMode: PoolControlMode = mode === "basic" ? "advanced" : "basic";
              setMode(nextMode);
              save(nextMode, oversub);
            }}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "6px 12px",
              borderRadius: 999,
              border: "1px solid var(--etched-border)",
              background: "transparent",
              color: "var(--text-primary)",
              fontSize: 12,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            <SlidersHorizontal size={13} />
            {mode === "basic" ? "Pool controls" : "Simple view"}
          </button>
        </div>
      </div>

      {mode === "advanced" && (
        <div style={{ display: "grid", gap: 14, borderTop: "1px solid var(--etched-border)", paddingTop: 12 }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 10, fontSize: 13 }}>
            <div>
              <div style={{ color: "var(--text-muted)", fontSize: 12 }}>Active CPU</div>
              <strong>
                {telemetry.activeCpuUsed} / {telemetry.effectiveCpuCap} vCPU
              </strong>{" "}
              <span style={{ color: "var(--text-secondary)", fontSize: 12 }}>({telemetry.baseCpu} base)</span>
            </div>
            <div>
              <div style={{ color: "var(--text-muted)", fontSize: 12 }}>Active memory</div>
              <strong>
                {(telemetry.activeRamMbUsed / 1024).toFixed(1)} / {(telemetry.effectiveRamMbCap / 1024).toFixed(1)} GB
              </strong>{" "}
              <span style={{ color: "var(--text-secondary)", fontSize: 12 }}>
                ({telemetry.baseRamMb / 1024} GB base)
              </span>
            </div>
            <div>
              <div style={{ color: "var(--text-muted)", fontSize: 12 }}>Storage (fixed)</div>
              <strong>
                {telemetry.storageUsedGb} / {telemetry.storagePoolGb} GB
              </strong>
            </div>
            <div>
              <div style={{ color: "var(--text-muted)", fontSize: 12 }}>Status</div>
              <strong>
                {telemetry.activeAgentCount} active · {telemetry.sleepingAgentCount} asleep
              </strong>
            </div>
          </div>

          {telemetry.maxOversubscriptionRatio > 1.0 && (
            <label style={{ display: "grid", gap: 6, fontSize: 13 }}>
              <span>
                Shared headroom: <strong>{telemetry.appliedOversubscriptionRatio}×</strong>{" "}
                <span style={{ color: "var(--text-secondary)", fontSize: 12 }}>
                  (1.0× dedicated, up to {telemetry.maxOversubscriptionRatio}× shared across your plan. Storage stays fixed.)
                </span>
              </span>
              <input
                type="range"
                min={1.0}
                max={telemetry.maxOversubscriptionRatio}
                step={0.5}
                value={telemetry.appliedOversubscriptionRatio}
                onChange={(e) => {
                  const nextRatio = Number(e.target.value);
                  setOversub(nextRatio);
                  save(mode, nextRatio);
                }}
              />
            </label>
          )}

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 8, fontSize: 12 }}>
            {(["gvisor", "kvm"] as const).map((key) => {
              const p = ISOLATION_PROFILES[key];
              return (
                <div key={key} style={{ border: "1px solid var(--etched-border)", borderRadius: 10, padding: "8px 10px" }}>
                  <strong>{p.label}</strong> · from {p.minCpu} vCPU, {p.minRamMb} MB RAM, {p.defaultDiskGb} GB disk
                  <div style={{ color: "var(--text-secondary)", marginTop: 2 }}>{p.densityHint}</div>
                </div>
              );
            })}
          </div>

          {telemetry.agents.length > 0 && (
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                <thead>
                  <tr style={{ textAlign: "left", color: "var(--text-muted)", borderBottom: "1px solid var(--etched-border)" }}>
                    <th style={{ padding: "6px 8px 6px 0" }}>Agent</th>
                    <th style={{ padding: "6px 8px" }}>State</th>
                    <th style={{ padding: "6px 8px" }}>Isolation</th>
                    <th style={{ padding: "6px 8px" }}>CPU / RAM</th>
                    <th style={{ padding: "6px 8px" }}>Disk</th>
                    <th style={{ padding: "6px 0 6px 8px" }}>Active time</th>
                  </tr>
                </thead>
                <tbody>
                  {telemetry.agents.map((a) => (
                    <tr key={a.id} style={{ borderBottom: "1px solid var(--etched-border)" }}>
                      <td style={{ padding: "6px 8px 6px 0", fontWeight: 500 }}>{a.name}</td>
                      <td style={{ padding: "6px 8px" }}>{a.status}</td>
                      <td style={{ padding: "6px 8px" }}>{a.isolation === "gvisor" ? "gVisor sandbox" : "Full VM"}</td>
                      <td style={{ padding: "6px 8px" }}>
                        {a.cpu} vCPU / {(a.ramMb / 1024).toFixed(1)} GB
                      </td>
                      <td style={{ padding: "6px 8px" }}>{a.diskGb} GB</td>
                      <td style={{ padding: "6px 0 6px 8px" }}>{a.activeRuntimeMinutes}m</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
