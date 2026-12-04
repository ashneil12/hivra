"use client";

import { useId, useState } from "react";
import Image from "next/image";
import { Check, ChevronDown, ChevronUp, Cpu, Monitor, Square } from "lucide-react";

import { usePolling } from "@/hooks/primitives";
import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import type { BackgroundTask, CuaGrant } from "./types";
import styles from "./LiteAgentApp.module.css";

const SAFE_PREVIEW_DATA_URL = /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

export type TaskActionKind = "approve" | "approve_10m" | "deny" | "cancel";

function computeGrantRemainingMs(grant: CuaGrant, nowMs: number): number {
  const parsedExpiry = Date.parse(grant.expiresAt);
  if (Number.isFinite(parsedExpiry)) {
    return Math.max(0, parsedExpiry - nowMs);
  }
  return Math.max(0, grant.remainingMs);
}

function formatRemainingTime(ms: number): string {
  if (ms < 60_000) return "< 1m left";
  const mins = Math.ceil(ms / 60_000);
  return `${mins}m left`;
}

function safePreviewUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || !raw) return null;
  return SAFE_PREVIEW_DATA_URL.test(raw) ? raw : null;
}

export function ActiveTasksBanner({
  tasks,
  cuaGrants = [],
  currentSessionId = null,
  targetNames = {},
  busyTaskId,
  busyGrantTargetId = null,
  onActOnTask,
  onRevokeGrant,
  onPreviewImage,
}: {
  tasks: BackgroundTask[];
  cuaGrants?: CuaGrant[];
  currentSessionId?: string | null;
  targetNames?: Record<string, string>;
  busyTaskId: string | null;
  busyGrantTargetId?: string | null;
  onActOnTask: (taskId: string, action: TaskActionKind) => void;
  onRevokeGrant?: (targetId: string) => void;
  onPreviewImage?: (dataUrl: string, title: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const baseId = useId();
  const groupListId = `${baseId}-running-tasks`;

  usePolling(
    () => {
      setNowMs(Date.now());
    },
    {
      intervalMs: 10_000,
      enabled: cuaGrants.length > 0,
      immediate: true,
      pauseWhenHidden: true,
    },
  );

  const visibleGrants = cuaGrants
    .map((grant) => ({ grant, remainingMs: computeGrantRemainingMs(grant, nowMs) }))
    .filter((entry) => entry.remainingMs > 0);
  const approvals = tasks.filter((t) => t.status === "awaiting_approval");
  const running = tasks.filter((t) => t.status === "queued" || t.status === "running");

  if (approvals.length === 0 && running.length === 0 && visibleGrants.length === 0) return null;

  const isExpanded = expanded && running.length > 1;
  const anyTaskBusy = busyTaskId !== null;

  const renderPreviewThumb = (task: BackgroundTask) => {
    const preview = safePreviewUrl(task.previewImageUrl);
    if (!preview || !onPreviewImage) return null;
    return (
      <button
        type="button"
        className={styles.taskPreviewBtn}
        onClick={() => onPreviewImage(preview, task.title)}
        aria-label={`Inspect live desktop preview for ${task.title}`}
      >
        <Image
          src={preview}
          alt={`Live desktop preview for ${task.title}`}
          className={styles.taskPreviewImg}
          width={44}
          height={28}
          unoptimized
        />
      </button>
    );
  };

  const renderRunningRow = (t: BackgroundTask) => {
    const titleId = `${baseId}-task-${t.id}`;
    return (
      <div key={t.id} className={styles.taskPill}>
        <div className={styles.taskCardMain}>
          <span className={styles.taskPillIcon} aria-hidden="true">
            <ThinkingOrb state="working" size={16} />
          </span>
          <div className={styles.taskCardCopy}>
            <strong id={titleId}>{t.title}</strong>
            <small>
              {t.status === "running"
                ? t.progressText
                  ? `${t.progressText} · keep chatting`
                  : "Worker running in the background · keep chatting"
                : "Worker starting · keep chatting"}
            </small>
          </div>
        </div>
        <div className={styles.taskCardActions}>
          {renderPreviewThumb(t)}
          <button
            type="button"
            className={styles.taskNeutralBtn}
            disabled={anyTaskBusy}
            aria-describedby={titleId}
            onClick={() => onActOnTask(t.id, "cancel")}
          >
            Cancel
          </button>
        </div>
      </div>
    );
  };

  const primaryRunning = running[0];
  const primaryRunningPreview = running.find((t) => safePreviewUrl(t.previewImageUrl));

  return (
    <div className={styles.decisionStack} role="region" aria-label="Active tasks and computer controls">
      {visibleGrants.map(({ grant, remainingMs }) => {
        const label = targetNames[grant.targetId] || "your computer";
        const otherChat = Boolean(currentSessionId && grant.sessionId && grant.sessionId !== currentSessionId);
        return (
          <div key={grant.targetId} className={styles.cuaGrantPill}>
            <div className={styles.cuaGrantInfo}>
              <span className={styles.cuaGrantDot} aria-hidden="true" />
              <Monitor size={13} aria-hidden="true" />
              <span className={styles.cuaGrantText}>
                Screen control active on <strong>{label}</strong>
                {otherChat ? " (another chat)" : ""}
              </span>
              <span className={styles.cuaGrantTimer}>· {formatRemainingTime(remainingMs)}</span>
            </div>
            {onRevokeGrant && (
              <button
                type="button"
                className={styles.cuaGrantStopBtn}
                disabled={busyGrantTargetId === grant.targetId}
                onClick={() => onRevokeGrant(grant.targetId)}
                aria-label={`Stop screen control on ${label}`}
              >
                <Square size={10} aria-hidden="true" /> Stop
              </button>
            )}
          </div>
        );
      })}

      {approvals.map((t) => {
        const isHomeCua = t.approvalKind === "home_cua";
        const computerName = t.approvalTargetId ? targetNames[t.approvalTargetId] : undefined;
        const titleId = `${baseId}-approve-${t.id}`;
        return (
          <div key={t.id} className={styles.taskCard}>
            <div className={styles.taskCardMain}>
              <span className={styles.taskCardIcon} aria-hidden="true">
                {isHomeCua ? <Monitor size={15} /> : <Cpu size={16} />}
              </span>
              <div className={styles.taskCardCopy}>
                <strong id={titleId}>{t.title}</strong>
                <small>
                  {t.approvalSummary || "Waiting for your approval"}
                  {isHomeCua && computerName ? ` · ${computerName}` : ""}
                </small>
              </div>
            </div>
            <div className={styles.taskCardActions}>
              {renderPreviewThumb(t)}
              {isHomeCua ? (
                <>
                  <button
                    type="button"
                    className={styles.taskApproveBtn}
                    disabled={anyTaskBusy}
                    aria-describedby={titleId}
                    onClick={() => onActOnTask(t.id, "approve_10m")}
                  >
                    <Check size={13} aria-hidden="true" /> Allow 10 min
                  </button>
                  <button
                    type="button"
                    className={styles.taskNeutralBtn}
                    disabled={anyTaskBusy}
                    aria-describedby={titleId}
                    onClick={() => onActOnTask(t.id, "approve")}
                  >
                    Once
                  </button>
                  <button
                    type="button"
                    className={styles.taskNeutralBtn}
                    disabled={anyTaskBusy}
                    aria-describedby={titleId}
                    onClick={() => onActOnTask(t.id, "deny")}
                  >
                    Deny
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className={styles.taskApproveBtn}
                    disabled={anyTaskBusy}
                    aria-describedby={titleId}
                    onClick={() => onActOnTask(t.id, "approve")}
                  >
                    <Check size={13} aria-hidden="true" /> Approve
                  </button>
                  <button
                    type="button"
                    className={styles.taskNeutralBtn}
                    disabled={anyTaskBusy}
                    aria-describedby={titleId}
                    onClick={() => onActOnTask(t.id, "deny")}
                  >
                    Deny
                  </button>
                </>
              )}
            </div>
          </div>
        );
      })}

      {running.length === 1 && renderRunningRow(running[0])}

      {running.length > 1 && (
        <div className={styles.taskGroup}>
          <div className={styles.taskPill}>
            <div className={styles.taskCardMain}>
              <span className={styles.taskPillIcon} aria-hidden="true">
                <ThinkingOrb state="working" size={16} />
              </span>
              <div className={styles.taskCardCopy}>
                <strong>{running.length} tasks running</strong>
                <small>
                  {primaryRunning?.progressText
                    ? `${primaryRunning.progressText} · keep chatting`
                    : `${primaryRunning?.title || "Working"} · keep chatting`}
                </small>
              </div>
            </div>
            <div className={styles.taskCardActions}>
              {primaryRunningPreview ? renderPreviewThumb(primaryRunningPreview) : null}
              <button
                type="button"
                className={styles.taskNeutralBtn}
                aria-expanded={isExpanded}
                aria-controls={groupListId}
                aria-label={isExpanded ? `Hide ${running.length} running tasks` : `Details for ${running.length} running tasks`}
                onClick={() => setExpanded((prev) => !prev)}
              >
                {isExpanded ? (
                  <>
                    Hide <ChevronUp size={13} aria-hidden="true" />
                  </>
                ) : (
                  <>
                    Details <ChevronDown size={13} aria-hidden="true" />
                  </>
                )}
              </button>
            </div>
          </div>
          {isExpanded && (
            <div id={groupListId} className={styles.taskGroupList}>
              {running.map(renderRunningRow)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
