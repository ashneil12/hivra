"use client";

import { useMemo, useState } from "react";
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
  agents: PoolAgentAllocation[];
  initialMode?: PoolControlMode;
}

/**
 * Basic vs. Advanced Pool Controls:
 * - Basic (default): hides complexity behind a 1-line summary with automatic 2x pool packing.
 * - Advanced: exposes live oversubscription tuning (1.0x–3.0x bounded to the user's own pool),
 *   strict SSD storage usage, gVisor vs. KVM footprint comparison, and per-agent runtime breakdown.
 */
export function PoolControlPanel({ planKey, agents, initialMode = "basic" }: PoolControlPanelProps) {
  const [mode, setMode] = useState<PoolControlMode>(initialMode);
  const [oversub, setOversub] = useState<number>(2.0);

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

  return (
    <section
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
            {telemetry.agentCount} of {telemetry.maxAgents} agents
          </strong>{" "}
          · {telemetry.storageUsedGb} / {telemetry.storagePoolGb} GB SSD ·{" "}
          {mode === "basic"
            ? `Auto-packed pool (${telemetry.appliedOversubscriptionRatio}×)`
            : `Oversubscription cap ${telemetry.appliedOversubscriptionRatio}× (live ${telemetry.currentOversubscriptionRatio}×)`}
        </div>
        <button
          type="button"
          onClick={() => setMode((m) => (m === "basic" ? "advanced" : "basic"))}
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
          {mode === "basic" ? "Advanced pool controls" : "Back to basic view"}
        </button>
      </div>

      {mode === "advanced" && (
        <div style={{ display: "grid", gap: 14, borderTop: "1px solid var(--etched-border)", paddingTop: 12 }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 10, fontSize: 13 }}>
            <div>
              <div style={{ color: "var(--text-muted)", fontSize: 12 }}>Active CPU pool</div>
              <strong>
                {telemetry.activeCpuUsed} / {telemetry.effectiveCpuCap} vCPU
              </strong>{" "}
              <span style={{ color: "var(--text-secondary)", fontSize: 12 }}>(base {telemetry.baseCpu})</span>
            </div>
            <div>
              <div style={{ color: "var(--text-muted)", fontSize: 12 }}>Active RAM pool</div>
              <strong>
                {(telemetry.activeRamMbUsed / 1024).toFixed(1)} / {(telemetry.effectiveRamMbCap / 1024).toFixed(1)} GB
              </strong>{" "}
              <span style={{ color: "var(--text-secondary)", fontSize: 12 }}>
                (base {telemetry.baseRamMb / 1024} GB)
              </span>
            </div>
            <div>
              <div style={{ color: "var(--text-muted)", fontSize: 12 }}>SSD Storage (hard cap)</div>
              <strong>
                {telemetry.storageUsedGb} / {telemetry.storagePoolGb} GB
              </strong>
            </div>
            <div>
              <div style={{ color: "var(--text-muted)", fontSize: 12 }}>Active vs. sleeping</div>
              <strong>
                {telemetry.activeAgentCount} active · {telemetry.sleepingAgentCount} sleeping
              </strong>
            </div>
          </div>

          {telemetry.maxOversubscriptionRatio > 1.0 && (
            <label style={{ display: "grid", gap: 6, fontSize: 13 }}>
              <span>
                Pool oversubscription: <strong>{telemetry.appliedOversubscriptionRatio}×</strong>{" "}
                <span style={{ color: "var(--text-secondary)", fontSize: 12 }}>
                  (1.0× dedicated → {telemetry.maxOversubscriptionRatio}× max within your own pool)
                </span>
              </span>
              <input
                type="range"
                min={1.0}
                max={telemetry.maxOversubscriptionRatio}
                step={0.5}
                value={telemetry.appliedOversubscriptionRatio}
                onChange={(e) => setOversub(Number(e.target.value))}
              />
            </label>
          )}

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 8, fontSize: 12 }}>
            {(["gvisor", "kvm"] as const).map((key) => {
              const p = ISOLATION_PROFILES[key];
              return (
                <div key={key} style={{ border: "1px solid var(--etched-border)", borderRadius: 10, padding: "8px 10px" }}>
                  <strong>{p.label}</strong> · from {p.minCpu} vCPU / {p.minRamMb} MB / {p.defaultDiskGb} GB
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
                      <td style={{ padding: "6px 8px 6px 0", fontWeight: 600 }}>{a.name}</td>
                      <td style={{ padding: "6px 8px" }}>{a.status}</td>
                      <td style={{ padding: "6px 8px" }}>{ISOLATION_PROFILES[a.isolation].label}</td>
                      <td style={{ padding: "6px 8px" }}>
                        {a.cpu} vCPU · {(a.ramMb / 1024).toFixed(1)} GB
                      </td>
                      <td style={{ padding: "6px 8px" }}>
                        {a.diskGb} GB ({a.storageSharePercent}%)
                      </td>
                      <td style={{ padding: "6px 0 6px 8px" }}>
                        {a.activeRuntimeMinutes}m ({a.runtimeSharePercent}%)
                      </td>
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
