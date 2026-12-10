"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Cpu,
  Laptop,
  Server,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";

import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import type { Agent, EnsureSandboxResponse } from "./types";
import styles from "./LiteAgentApp.module.css";

export function useModalBehavior(open: boolean, onClose: () => void, containerRef: React.RefObject<HTMLDivElement | null>) {
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return;
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const root = containerRef.current;
    if (root && !root.contains(document.activeElement)) {
      const focusable = root.querySelector<HTMLElement>(
        "button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex='-1'])",
      );
      (focusable ?? root).focus();
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeRef.current();
        return;
      }
      if (e.key === "Tab" && root) {
        const items = Array.from(
          root.querySelectorAll<HTMLElement>(
            "button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex='-1'])",
          ),
        );
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (prevFocus && prevFocus.isConnected) {
        prevFocus.focus();
      }
    };
  }, [open, containerRef]);
}

export function DeleteAgentModal({
  open,
  agentName,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  agentName: string;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  const [typed, setTyped] = useState("");
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalBehavior(open, () => { if (!busy) onCancel(); }, dialogRef);

  if (!open) return null;
  const matches = typed.trim().toLowerCase() === agentName.trim().toLowerCase();

  return (
    <div
      className={styles.modalBackdrop}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={styles.modalCard}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="lite-delete-title"
        aria-describedby="lite-delete-desc"
      >
        <div className={styles.modalHeader}>
          <div className={styles.modalTitleRow}>
            <span className={styles.modalDangerIcon} aria-hidden="true">
              <AlertTriangle size={17} />
            </span>
            <h2 id="lite-delete-title" className={styles.modalTitle}>
              Delete {agentName}?
            </h2>
          </div>
          <button
            type="button"
            className={styles.drawerClose}
            onClick={onCancel}
            disabled={busy}
            aria-label="Cancel deletion"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <p id="lite-delete-desc" className={styles.modalBody}>
          This permanently deletes <strong>{agentName}</strong>, its chat history, check-ins, and saved channel links. Shared memory in your Hivra account stays safe.
        </p>

        <label className={styles.field}>
          Type <strong>{agentName}</strong> to confirm
          <input
            className={styles.input}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={agentName}
            autoComplete="off"
            disabled={busy}
          />
        </label>

        {error && <p className={styles.composerError} role="alert" style={{ paddingLeft: 0 }}>{error}</p>}

        <div className={styles.modalActions}>
          <button
            type="button"
            className={styles.secondaryBtn}
            onClick={onCancel}
            disabled={busy}
            autoFocus
          >
            Cancel
          </button>
          <button
            type="button"
            className={styles.dangerSolidBtn}
            disabled={!matches || busy}
            onClick={() => void onConfirm()}
          >
            {busy ? <ThinkingOrb state="working" size={15} /> : null}
            Delete {agentName}
          </button>
        </div>
      </div>
    </div>
  );
}

export function ComputeSetupModal({
  open,
  agent,
  spinningSandbox,
  sandboxStatus,
  onSpinSandbox,
  onStartCloudComputer,
  onClose,
}: {
  open: boolean;
  agent: Agent;
  spinningSandbox: boolean;
  sandboxStatus: { tone: "ok" | "error" | "info"; text: string } | null;
  onSpinSandbox: () => Promise<EnsureSandboxResponse | null>;
  onStartCloudComputer?: (computerId: string, computerName: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const [startingComputerId, setStartingComputerId] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalBehavior(open, onClose, dialogRef);
  if (!open) return null;

  const targets = agent.compute?.targets ?? [];
  const onlineSandboxes = targets.filter((t) => t.kind === "gvisor_sandbox" && t.online);
  const homeMachines = targets.filter((t) => t.kind === "home_computer");
  const cloudComputers = targets.filter((t) => t.kind === "cloud_computer");
  const canUseSandbox = agent.compute?.canUseCloudSandbox === true;
  const canUseHome = agent.compute?.canUseHomeComputer === true;

  return (
    <div
      className={styles.modalBackdrop}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={`${styles.modalCard} ${styles.modalCardWide}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="lite-compute-title"
      >
        <div className={styles.modalHeader}>
          <div className={styles.modalTitleRow}>
            <Cpu size={18} aria-hidden="true" />
            <h2 id="lite-compute-title" className={styles.modalTitle}>
              Give {agent.name} a computer or sandbox
            </h2>
          </div>
          <button
            type="button"
            className={styles.drawerClose}
            onClick={onClose}
            aria-label="Close computer options"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <p className={styles.modalBody}>
          By default {agent.name} chats, remembers, searches the web, and sends check-ins. Connect a sandbox or computer whenever you want it to run real code, shell commands, or delegate coding tasks to Claude Code or Codex CLI while you keep chatting.
        </p>

        {sandboxStatus && (
          <div
            role="status"
            className={
              sandboxStatus.tone === "error"
                ? styles.modalAlertError
                : sandboxStatus.tone === "ok"
                  ? styles.modalAlertOk
                  : styles.modalAlertInfo
            }
          >
            {sandboxStatus.text}
          </div>
        )}

        <div className={styles.computeOptions}>
          <div className={styles.computeOptionCard}>
            <div className={styles.computeOptionHead}>
              <div className={styles.computeOptionTitle}>
                <Sparkles size={15} aria-hidden="true" />
                <strong>Automatic Cloud Sandbox</strong>
              </div>
              <span className={onlineSandboxes.length > 0 ? styles.tagOk : styles.tagMuted}>
                {onlineSandboxes.length > 0
                  ? `${onlineSandboxes.length} running`
                  : canUseSandbox
                    ? "Auto-ready"
                    : "Paid plans"}
              </span>
            </div>
            <p className={styles.drawerHint}>
              An isolated Linux workspace for running scripts, Python, git, and terminal tools. On paid plans, {agent.name} can spin one up automatically the moment you ask it to run code.
            </p>
            <div className={styles.inlineActions}>
              {canUseSandbox ? (
                <button
                  type="button"
                  className={styles.primaryPillSmall}
                  disabled={spinningSandbox}
                  onClick={() => void onSpinSandbox()}
                >
                  {spinningSandbox ? <ThinkingOrb state="working" size={14} /> : null}
                  {onlineSandboxes.length > 0 ? "Check sandbox" : "Spin up cloud sandbox"}
                </button>
              ) : (
                <Link href="/dashboard/billing?tab=plans" className={styles.primaryPillSmall}>
                  Upgrade for auto-sandbox <ArrowUpRight size={13} aria-hidden="true" />
                </Link>
              )}
            </div>
          </div>

          <div className={styles.computeOptionCard}>
            <div className={styles.computeOptionHead}>
              <div className={styles.computeOptionTitle}>
                <Laptop size={15} aria-hidden="true" />
                <strong>Your Mac or PC (Hivra Desktop)</strong>
              </div>
              <span className={homeMachines.some((m) => m.online) ? styles.tagOk : styles.tagMuted}>
                {homeMachines.some((m) => m.online)
                  ? `${homeMachines.filter((m) => m.online).length} online`
                  : canUseHome
                    ? "Not connected"
                    : "Builder+"}
              </span>
            </div>
            <p className={styles.drawerHint}>
              Let {agent.name} run commands or delegate coding tasks to Claude Code / Codex CLI installed on your computer. Every run pauses for your explicit Approve click above chat.
            </p>
            {homeMachines.length > 0 && (
              <div className={styles.targetList}>
                {homeMachines.map((m) => (
                  <div key={m.id} className={styles.targetRow}>
                    <span className={m.online ? styles.dotOn : styles.dotOff} />
                    <span className={styles.targetName}>{m.name}</span>
                    <span className={styles.targetMeta}>{m.online ? "Online" : "Offline"}</span>
                  </div>
                ))}
              </div>
            )}
            <div className={styles.inlineActions}>
              <Link href="/dashboard/computers" className={styles.secondaryBtn}>
                {homeMachines.length > 0 ? "Manage computers" : "Connect your Mac or PC"}{" "}
                <ArrowUpRight size={13} aria-hidden="true" />
              </Link>
            </div>
          </div>

          <div className={styles.computeOptionCard}>
            <div className={styles.computeOptionHead}>
              <div className={styles.computeOptionTitle}>
                <Server size={15} aria-hidden="true" />
                <strong>Dedicated 24/7 Cloud Computer</strong>
              </div>
              <span className={cloudComputers.some((c) => c.online) ? styles.tagOk : styles.tagMuted}>
                {cloudComputers.some((c) => c.online)
                  ? `${cloudComputers.filter((c) => c.online).length} running`
                  : "Optional"}
              </span>
            </div>
            <p className={styles.drawerHint}>
              Full persistent Ubuntu Linux or Desktop VM with a real browser and always-on services that {agent.name} can operate directly.
            </p>
            {cloudComputers.length > 0 && (
              <div className={styles.targetList}>
                {cloudComputers.map((c) => {
                  const canStart = !c.online && (c.status === "stopped" || c.status === "paused") && Boolean(onStartCloudComputer);
                  const isStartingThis = startingComputerId === c.id;
                  return (
                    <div key={c.id} className={styles.targetRow}>
                      <span className={c.online ? styles.dotOn : styles.dotOff} />
                      <span className={styles.targetName}>{c.name}</span>
                      {canStart ? (
                        <button
                          type="button"
                          className={styles.secondaryBtn}
                          style={{ padding: "3px 10px", fontSize: "12px", minHeight: "30px" }}
                          disabled={startingComputerId !== null}
                          onClick={async () => {
                            if (!onStartCloudComputer) return;
                            setStartingComputerId(c.id);
                            try {
                              await onStartCloudComputer(c.id, c.name);
                            } finally {
                              setStartingComputerId(null);
                            }
                          }}
                        >
                          {isStartingThis ? "Starting…" : "Start"}
                        </button>
                      ) : (
                        <span className={styles.targetMeta}>{c.online ? "Running" : c.status || "Stopped"}</span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            <div className={styles.inlineActions}>
              <Link
                href="/dashboard/launch?kind=computer&start=1"
                className={styles.secondaryBtn}
              >
                {cloudComputers.length > 0 ? "Launch another computer" : "Launch cloud computer"}{" "}
                <ArrowUpRight size={13} aria-hidden="true" />
              </Link>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function AgentLimitModal({
  open,
  currentCount,
  maxAgents,
  tier,
  onClose,
}: {
  open: boolean;
  currentCount: number;
  maxAgents: number;
  tier?: "paid" | "starter" | "builder" | null;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalBehavior(open, onClose, dialogRef);
  if (!open) return null;

  return (
    <div
      className={styles.modalBackdrop}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={styles.modalCard}
        role="dialog"
        aria-modal="true"
        aria-labelledby="lite-limit-title"
      >
        <div className={styles.modalHeader}>
          <div className={styles.modalTitleRow}>
            <ShieldAlert size={17} aria-hidden="true" />
            <h2 id="lite-limit-title" className={styles.modalTitle}>
              Agent limit reached ({currentCount}/{maxAgents})
            </h2>
          </div>
          <button type="button" className={styles.drawerClose} onClick={onClose} aria-label="Close">
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <p className={styles.modalBody}>
          {maxAgents <= 1
            ? "Your current tier includes 1 personal cloud agent. Upgrade to Builder or any paid Hivra plan to run up to 5 separate personal agents (each with its own name, avatar, channels, and check-ins)."
            : `Your ${tier === "paid" ? "paid" : tier === "builder" ? "Builder" : "current"} plan currently includes up to ${maxAgents} personal agents (${currentCount} active). Delete an unused agent or check your plan in Billing.`}
        </p>

        <div className={styles.modalActions}>
          <button type="button" className={styles.secondaryBtn} onClick={onClose}>
            Close
          </button>
          <Link href="/dashboard/billing?tab=plans" className={styles.primaryPillSmall}>
            <CheckCircle2 size={14} aria-hidden="true" /> View plans
          </Link>
        </div>
      </div>
    </div>
  );
}

export function ImageLightboxModal({
  image,
  onClose,
}: {
  image: { name: string; dataUrl: string } | null;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalBehavior(image !== null, onClose, dialogRef);
  if (!image) return null;

  return (
    <div
      className={styles.modalBackdrop}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={dialogRef} tabIndex={-1} className={styles.lightboxCard} role="dialog" aria-modal="true" aria-label={image.name}>
        <button
          type="button"
          className={styles.lightboxClose}
          onClick={onClose}
          aria-label="Close image preview"
        >
          <X size={18} aria-hidden="true" />
        </button>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={image.dataUrl} alt={image.name} className={styles.lightboxImg} />
        <span className={styles.lightboxCaption}>{image.name}</span>
      </div>
    </div>
  );
}
