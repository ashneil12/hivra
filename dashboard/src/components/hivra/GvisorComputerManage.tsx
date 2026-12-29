"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Loader2, Play, RefreshCw, Square, TerminalSquare } from "lucide-react";
import { useHitstopPress, useImpactFrame } from "@/components/ui/tactile";
import type { HivraAgent } from "@/lib/hivra/agent-api";
import { gvisorIsolationDisclosure } from "@/lib/hivra/gvisor-computer-contract";
import { COMPUTER_PLACEMENT_LABEL, computerPlacementFor } from "@/lib/agent-computers/agent-surfaces";
import type { ManageSectionId } from "@/lib/hivra/manage-sections";
import { ComputerAgentSlot } from "./ComputerContractPanel";
import { ManageLayout, ManageNotice, ManagePanel } from "./ManageLayout";
import { useManageSection } from "./useManageSection";
import { ManageHeader } from "./manage/ManageHeader";
import { ManageDangerZone } from "./manage/ManageDangerZone";
import { ManageDetails, ManageHistory, ManageNotAvailable } from "./manage/ManageAdvancedParts";

type Observation = { state: "running" | "stopped" | "absent"; cpu?: number; memoryMb?: number; adapterVersion?: string;
  tierState?: "eligible" | "checkpointing" | "sleeping" | "moved" | "retiring";
  isolationClass?: "application-kernel"; isolationDriver?: "gvisor-runsc"; outerHostBoundary?: "operator-owned-host";
  reservationEqualsMaximum?: true; cpuOvercommitRatio?: number; publicPorts?: never[] };

const box: React.CSSProperties = { border: "1px solid var(--hg-stroke)", borderRadius: 14, background: "var(--hg-glass)", backdropFilter: "blur(var(--hg-glass-blur)) saturate(1.3)", WebkitBackdropFilter: "blur(var(--hg-glass-blur)) saturate(1.3)", boxShadow: "var(--hg-glass-edge), var(--hg-shadow-sm)", padding: 18,
  display: "grid", gap: 14, marginBottom: 20 };
const button: React.CSSProperties = { border: "1px solid var(--etched-border)", background: "transparent", color: "var(--ink-black)",
  padding: "9px 14px", minHeight: 40, display: "inline-flex", gap: 7, alignItems: "center", fontSize: 11, fontWeight: 700 };
const field: React.CSSProperties = { display: "grid", gap: 6 };
const control: React.CSSProperties = { width: "100%", boxSizing: "border-box", padding: "10px 12px", border: "1px solid var(--etched-border)",
  borderRadius: 0, background: "var(--bg-surface)", color: "var(--ink-black)" };
// A double tap on Destroy must not also land on the confirm button.
const CONFIRM_ARM_MS = 600;
const label: React.CSSProperties = { fontFamily: "var(--font-mono)", fontSize: 10, fontWeight: 700,
  textTransform: "uppercase", letterSpacing: "0.16em", color: "var(--text-muted)", marginBottom: 10 };
const errorStyle: React.CSSProperties = { display: "flex", gap: 8, alignItems: "flex-start", border: "1px solid var(--hg-bad)",
  background: "color-mix(in srgb, var(--hg-bad) 8%, transparent)", color: "var(--hg-bad)", fontSize: 12.5, padding: "9px 13px", fontFamily: "var(--font-mono)",
  lineHeight: 1.5, overflowWrap: "anywhere" };

type Slot = "header" | "computer" | "terminal" | "resources" | "danger" | "updates";
const SLOT_SECTION: Record<Slot, ManageSectionId | null> = { header: null, computer: "overview", terminal: "command", resources: "resources", danger: "advanced", updates: "updates" };
const ACTION_SLOT: Record<"start" | "stop" | "resize" | "delete" | "rename" | "update_runtime", Slot> = { start: "computer", stop: "computer", resize: "resources", delete: "danger", rename: "header", update_runtime: "updates" };
const FALLBACK_SECTIONS: ManageSectionId[] = ["overview", "resources", "command", "advanced"];
type Busy = "start" | "stop" | "resize" | "delete" | "rename" | "exec" | "update_runtime" | "tier-sleep";
// What an action is doing, shown in the section that started it and, while
// another section is open, as a banner that opens it. A rename shows in the header.
const PROGRESS: Record<Exclude<Busy, "rename">, { section: ManageSectionId; message: string }> = {
  start: { section: "overview", message: "Starting this sandbox…" },
  stop: { section: "overview", message: "Stopping this sandbox…" },
  "tier-sleep": { section: "overview", message: "Verifying this workspace in shared storage…" },
  resize: { section: "resources", message: "Applying the new limits…" },
  exec: { section: "command", message: "Running the command…" },
  delete: { section: "advanced", message: "Deleting this sandbox…" },
  update_runtime: { section: "updates", message: "Updating this sandbox…" },
};

// Shown under the control that failed and scrolled into view, so it never covers a field.
function SectionError({ message }: { message: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (node && typeof node.scrollIntoView === "function") node.scrollIntoView({ block: "nearest" });
  }, [message]);
  return <div ref={ref} role="alert" style={errorStyle}><AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} /><span>{message}</span></div>;
}

async function jsonRequest(url: string, init?: RequestInit) {
  const response = await fetch(url, { cache: "no-store", ...init, headers: { ...(init?.body ? { "Content-Type": "application/json" } : {}), ...init?.headers } });
  const payload = await response.json().catch(() => null) as { success?: boolean; error?: string; data?: Record<string, unknown> } | null;
  if (!response.ok || payload?.success !== true) throw new Error(payload?.error || `Computer request failed (${response.status})`);
  return payload.data ?? {};
}

/** Manage for a Linux Sandbox (gVisor): the shared sections, with its own one-shot command runner. */
export function GvisorComputerManage({ agent, onChanged, onDestroyed }: { agent: HivraAgent; onChanged: () => void; onDestroyed: () => void }) {
  const [observation, setObservation] = useState<Observation | null>(null);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<{ slot: Slot; message: string } | null>(null);
  const [cpu, setCpu] = useState(agent.cpu);
  const [ram, setRam] = useState(agent.ram);
  const [command, setCommand] = useState("python --version && id && pwd && ls -la");
  const [commandResult, setCommandResult] = useState<{ exitCode: number; stdout: string; stderr: string } | null>(null);
  const execHitstop = useHitstopPress();
  const exitImpact = useImpactFrame("ok");
  const disclosure = gvisorIsolationDisclosure();
  const manage = agent.manage;
  const sections = manage?.sections ?? FALLBACK_SECTIONS;
  const { selected, select, openAndFocus } = useManageSection(sections, Boolean(manage));
  const errorFor = (slot: Slot) => (error?.slot === slot ? <SectionError message={error.message} /> : null);
  const progress = busy && busy !== "rename" ? PROGRESS[busy] : null;
  const progressIn = (section: ManageSectionId) => progress?.section === section ? (
    <span role="status" style={{ display: "inline-flex", gap: 7, alignItems: "center" }}>
      <Loader2 size={14} aria-hidden="true" style={{ animation: "spin 1s linear infinite" }} /> {progress.message}
    </span>
  ) : null;
  const placement = manage?.placement.label ?? COMPUTER_PLACEMENT_LABEL[computerPlacementFor(agent)];

  const agentIdRef = useRef(agent.id);
  const busyRef = useRef(false);
  const refreshSeqRef = useRef(0);
  const refreshAbortRef = useRef<AbortController | null>(null);
  if (agentIdRef.current !== agent.id) {
    agentIdRef.current = agent.id;
    busyRef.current = false;
    refreshAbortRef.current?.abort();
  }

  const refresh = useCallback(async () => {
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    const seq = ++refreshSeqRef.current;
    const targetId = agent.id;
    try {
      const data = await jsonRequest(`/api/hivra/agents/${encodeURIComponent(targetId)}/gvisor`, { signal: controller.signal });
      if (seq !== refreshSeqRef.current || controller.signal.aborted || agentIdRef.current !== targetId) return;
      setObservation(data.observation as Observation); setError(null);
    } catch (cause) {
      if (seq !== refreshSeqRef.current || controller.signal.aborted || agentIdRef.current !== targetId) return;
      setError({ slot: "computer", message: cause instanceof Error ? cause.message : "Computer status could not be checked." });
    }
  }, [agent.id]);
  useEffect(() => {
    void refresh();
    return () => { refreshAbortRef.current?.abort(); };
  }, [refresh]);
  useEffect(() => { setCpu(agent.cpu); setRam(agent.ram); }, [agent.cpu, agent.ram]);

  const [confirmUpdate, setConfirmUpdate] = useState(false);
  const mutate = async (action: "start" | "stop" | "resize" | "delete" | "update_runtime") => {
    if (busyRef.current) return;
    busyRef.current = true;
    const targetId = agent.id;
    setConfirmUpdate(false);
    setBusy(action); setError(null);
    try {
      await jsonRequest(`/api/hivra/agents/${encodeURIComponent(targetId)}/action`, { method: "POST",
        body: JSON.stringify(action === "resize" ? { action, cpu, ram, maximumCpu: cpu, maximumRam: ram } : { action }) });
      if (agentIdRef.current !== targetId) return;
      if (action === "delete") { onDestroyed(); return; }
      await refresh(); onChanged();
    } catch (cause) {
      if (agentIdRef.current === targetId) {
        setError({ slot: ACTION_SLOT[action], message: cause instanceof Error ? cause.message : "Computer operation failed." });
      }
    } finally {
      if (agentIdRef.current === targetId) {
        busyRef.current = false;
        setBusy(null);
      }
    }
  };

  const rename = async (name: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    const targetId = agent.id;
    setBusy("rename"); setError(null);
    try {
      await jsonRequest(`/api/hivra/agents/${encodeURIComponent(targetId)}/action`, { method: "POST", body: JSON.stringify({ action: "rename", name }) });
      if (agentIdRef.current === targetId) onChanged();
    } catch (cause) {
      if (agentIdRef.current === targetId) {
        setError({ slot: "header", message: cause instanceof Error ? cause.message : "The name could not be changed." });
      }
    } finally {
      if (agentIdRef.current === targetId) {
        busyRef.current = false;
        setBusy(null);
      }
    }
  };

  const execute = async () => {
    if (!command.trim() || busyRef.current) return;
    busyRef.current = true;
    const targetId = agent.id;
    setBusy("exec"); setError(null); setCommandResult(null);
    try {
      const argv = ["/bin/sh", "-lc", command.trim()];
      const data = await jsonRequest(`/api/hivra/agents/${encodeURIComponent(targetId)}/gvisor/exec`, { method: "POST", body: JSON.stringify({ argv }) });
      if (agentIdRef.current !== targetId) return;
      const result = data.result as { exitCode: number; stdout: string; stderr: string } | null;
      setCommandResult(result);
      if (result?.exitCode === 0) exitImpact.trigger();
      if (observation?.tierState === "sleeping") await refresh();
    } catch (cause) {
      if (agentIdRef.current === targetId) {
        setError({ slot: "terminal", message: cause instanceof Error ? cause.message : "Command failed." });
      }
    } finally {
      if (agentIdRef.current === targetId) {
        busyRef.current = false;
        setBusy(null);
      }
    }
  };

  const tierSleep = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    const targetId = agent.id;
    setBusy("tier-sleep"); setError(null);
    try {
      await jsonRequest(`/api/hivra/agents/${encodeURIComponent(targetId)}/gvisor`, {
        method: "POST", body: JSON.stringify({ action: "sleep" }),
      });
      if (agentIdRef.current === targetId) await refresh();
    } catch (cause) {
      if (agentIdRef.current === targetId) {
        await refresh();
        setError({ slot: "computer", message: cause instanceof Error ? cause.message : "Workspace checkpoint failed." });
      }
    } finally {
      if (agentIdRef.current === targetId) {
        busyRef.current = false;
        setBusy(null);
      }
    }
  };

  const errorSection = error ? SLOT_SECTION[error.slot] : null;
  const errorNotice = error && errorSection && errorSection !== selected
    ? <ManageNotice kind="alert" message={error.message} section={errorSection} onOpen={openAndFocus} /> : null;
  const progressNotice = progress && progress.section !== selected && sections.includes(progress.section)
    ? <ManageNotice kind="status" message={progress.message} section={progress.section} onOpen={openAndFocus} /> : null;
  const dirty = cpu !== agent.cpu || ram !== agent.ram;
  const state = observation?.state ?? agent.status;
  const tierEnrolled = observation?.tierState !== undefined && observation.tierState !== "eligible";
  const canSleep = observation?.tierState === "eligible" || observation?.tierState === "checkpointing";
  const sleeping = observation?.tierState === "sleeping";
  const statusLabel = sleeping ? "Sleeping in shared storage"
    : observation?.tierState === "checkpointing" ? "Checkpointing workspace"
      : observation?.tierState === "retiring" ? "Removing pilot sandbox" : state;

  return (
    <ManageLayout
      label="Computer settings"
      sections={sections.map((id) => ({ id, unsaved: id === "resources" && dirty }))}
      selected={selected}
      onSelect={select}
      notice={errorNotice || progressNotice ? <>{errorNotice}{progressNotice}</> : null}
      header={
        <ManageHeader
          eyebrow="Computer settings"
          name={agent.name}
          status={state === "absent" ? "error" : state}
          statusLabel={statusLabel}
          subtitle={`${agent.gvisor_claude_terminal_image ? "Claude Code (sandbox)" : "Linux Sandbox"} · ${placement}`}
          renaming={busy === "rename"}
          disabled={Boolean(busy)}
          onRename={(name) => void rename(name)}
          error={errorFor("header")}
        />
      }
    >
      <ManagePanel id="overview" selected={selected}>
        <div style={label}>Computer</div>
        <section style={box}>
          <span>{statusLabel} · {agent.cpu} CPU · {agent.ram} GB</span>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {canSleep && <button style={button} disabled={Boolean(busy)} onClick={() => void tierSleep()}>
              {observation?.tierState === "checkpointing" ? "Verify checkpoint again" : "Sleep to shared storage"}
            </button>}
            {!tierEnrolled && (observation?.state === "stopped" ? <button style={button} disabled={Boolean(busy)} onClick={() => void mutate("start")}><Play size={14} />Start</button>
              : <button style={button} disabled={Boolean(busy) || observation?.state !== "running"} onClick={() => void mutate("stop")}><Square size={14} />Stop</button>)}
            <button style={button} disabled={Boolean(busy)} onClick={() => void refresh()}>Refresh</button>
            {progressIn("overview")}
          </div>
          {errorFor("computer")}
        </section>

        {agent.gvisor_claude_terminal_image ? (
          <section style={box}>
            <strong>Claude Code</strong>
            <span>Open the agent in a new tab. Claude Code handles Claude sign-in inside this sandbox.</span>
            <form method="post" action={`/api/hivra/agents/${encodeURIComponent(agent.id)}/gvisor/terminal`} target="_blank" rel="noopener">
              <button type="submit" style={button} disabled={state !== "running" || Boolean(busy)}>
                <TerminalSquare size={14} /> Open Claude Code
              </button>
            </form>
          </section>
        ) : <ComputerAgentSlot />}

        <div style={label}>Isolation</div>
        <section style={box}>
          <strong>{disclosure.title}</strong><span>{disclosure.boundary}</span>
          <span>Driver: gVisor runsc · Class: application-kernel · Outer host: operator-owned</span>
          <span>No public ports, host mounts, host namespaces, devices, Docker socket, or privileged mode.</span>
        </section>
      </ManagePanel>

      <ManagePanel id="resources" selected={selected}>
        <section id="resources" style={box}>
          <span>gVisor uses enforced cgroup limits. Reserved and maximum values are identical for this driver.</span>
          <label style={field}>CPU limit<select aria-label="CPU limit" value={cpu} onChange={event => setCpu(Number(event.target.value))} style={{ ...control, minHeight: 44 }}>
            {[0.5, 1, 2, 4, 8].map(value => <option key={value} value={value}>{value} CPU</option>)}</select></label>
          <label style={field}>Memory limit<select aria-label="Memory limit" value={ram} onChange={event => setRam(Number(event.target.value))} style={{ ...control, minHeight: 44 }}>
            {[1, 2, 4, 8, 16].map(value => <option key={value} value={value}>{value} GB</option>)}</select></label>
          <button style={button} disabled={Boolean(busy) || tierEnrolled || !dirty} onClick={() => void mutate("resize")}>Apply limits</button>
          {progressIn("resources")}
          {errorFor("resources")}
        </section>
      </ManagePanel>

      {!agent.gvisor_claude_terminal_image && (manage?.selfUpdate || manage?.connectionServiceUpdate) ? (
        <ManagePanel id="updates" selected={selected}>
          <section style={box} data-testid="manage-self-update">
            {manage.selfUpdate?.lines.map(line => <span key={line}>{line}</span>)}
            {manage.connectionServiceUpdate ? (
              confirmUpdate ? (
                <div role="group" aria-label="Confirm sandbox update" style={{ display: "grid", gap: 10 }}>
                  <span>Updating stops anything running in this sandbox and starts it again on the current image. Files in /workspace stay.</span>
                  <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                    <button style={button} disabled={Boolean(busy)} onClick={() => void mutate("update_runtime")}><RefreshCw size={14} />Update</button>
                    <button style={button} onClick={() => setConfirmUpdate(false)}>Cancel</button>
                  </div>
                </div>
              ) : (
                <div><button style={button} disabled={Boolean(busy) || manage.connectionServiceUpdate.state !== "available"}
                  onClick={() => setConfirmUpdate(true)}><RefreshCw size={14} />Update sandbox</button></div>
              )
            ) : null}
            {manage.connectionServiceUpdate && manage.connectionServiceUpdate.state !== "available" && "reason" in manage.connectionServiceUpdate
              ? <small>{manage.connectionServiceUpdate.reason}</small> : null}
            {progressIn("updates")}
            {errorFor("updates")}
          </section>
        </ManagePanel>
      ) : null}

      <ManagePanel id="command" selected={selected}>
        <section style={box}>
          <label style={field}>Command<textarea aria-label="Terminal command" value={command} onChange={event => setCommand(event.target.value)}
            autoCapitalize="none" autoCorrect="off" spellCheck={false}
            rows={5} maxLength={4096} style={{ ...control, fontFamily: "var(--font-mono)" }} /></label>
          <small>Python 3.13 and a POSIX shell are available. Commands run as a non-root user in the private persistent /workspace directory, with a 60-second limit and bounded output.</small>
          <button
            style={button}
            className={execHitstop.className || undefined}
            data-hitstop={execHitstop.active ? "true" : undefined}
            disabled={Boolean(busy) || (!sleeping && observation?.state !== "running") || !command.trim()}
            onClick={() => {
              execHitstop.trigger();
              void execute();
            }}
          >
            <TerminalSquare size={14} />{sleeping ? "Wake and run in /workspace" : "Run in /workspace"}</button>
          {progressIn("command")}
          {errorFor("terminal")}
          {commandResult ? (
            <div>
              <div
                className={commandResult.exitCode === 0 ? exitImpact.className || undefined : undefined}
                data-impact={commandResult.exitCode === 0 && exitImpact.active ? "ok" : undefined}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  padding: "2px 8px",
                  borderRadius: 6,
                  fontFamily: "var(--font-mono)",
                  fontSize: 12,
                  fontWeight: 700,
                  color: commandResult.exitCode === 0 ? "var(--hg-ok)" : "var(--hg-bad)",
                }}
              >
                Exit {commandResult.exitCode}
              </div>
              <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 260, overflow: "auto" }}>{commandResult.stdout}{commandResult.stderr}</pre>
            </div>
          ) : null}
        </section>
      </ManagePanel>

      <ManagePanel id="advanced" selected={selected}>
        <div style={{ display: "grid", gap: 20 }}>
          {manage ? <section style={{ ...box, marginBottom: 0 }}><ManageDetails details={manage.details} /></section> : null}
          <ManageHistory agentId={agent.id} />
          <ManageNotAvailable items={manage?.notAvailable ?? []} />
          <ManageDangerZone
            name={agent.name}
            title="Destroy this sandbox"
            description="Delete removes this sandbox and its private workspace volume. It does not alter the connected host or other computers."
            busy={Boolean(busy)}
            deleting={busy === "delete"}
            progress={busy === "delete" ? PROGRESS.delete.message : null}
            armDelayMs={CONFIRM_ARM_MS}
            onConfirm={() => void mutate("delete")}
            error={errorFor("danger")}
          />
        </div>
      </ManagePanel>
    </ManageLayout>
  );
}
