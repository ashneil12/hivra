"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Download } from "lucide-react";

import styles from "@/app/tools/tools.module.css";
import {
  DAEMON_AGENT_OPTIONS,
  DAEMON_CADENCE_OPTIONS,
  DAEMON_SAFETY_OPTIONS,
  DAEMON_SCHEDULER_OPTIONS,
  HEADLESS_DAEMON_DEFAULTS,
  HEADLESS_DAEMON_FACTS,
  buildHeadlessDaemon,
  clampMaxTurns,
  formatHeadlessDaemonSummary,
  type DaemonAgent,
  type DaemonCadence,
  type DaemonSafety,
  type DaemonScheduler,
  type HeadlessDaemonInput,
} from "@/lib/tools/headless-daemon";
import { monthYear } from "@/lib/tools/month-year";
import { trackToolCopy, trackToolCta, trackToolShare } from "@/lib/tools/tool-analytics";
import {
  HEADLESS_DAEMON_PARAM_KEYS,
  absoluteLinkFor,
  currentSearch,
  parseHeadlessDaemonParams,
  replaceToolSearch,
  serializeHeadlessDaemonParams,
} from "@/lib/tools/tool-params";
import CopyButton from "./CopyButton";

const SLUG = "headless-agent-daemon-builder";

function downloadText(filename: string, content: string) {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export default function HeadlessDaemonBuilderTool() {
  const [input, setInput] = useState<HeadlessDaemonInput>(HEADLESS_DAEMON_DEFAULTS);
  const [workdir, setWorkdir] = useState("");
  const [prompt, setPrompt] = useState("");
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    const parsed = parseHeadlessDaemonParams(currentSearch());
    // Reading an external system (the address bar) once after hydration.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setInput(parsed);
    setHydrated(true);
  }, []);

  const shareSearch = serializeHeadlessDaemonParams(input);

  useEffect(() => {
    if (!hydrated) return;
    replaceToolSearch(shareSearch, HEADLESS_DAEMON_PARAM_KEYS);
  }, [hydrated, shareSearch]);

  const result = buildHeadlessDaemon(input, { workdir, prompt });

  const shareUrl = () =>
    typeof window === "undefined"
      ? `https://hivra.cloud/tools/${SLUG}${shareSearch ? `?${shareSearch}` : ""}`
      : absoluteLinkFor(shareSearch);

  return (
    <div className={styles.tool}>
      <div className={styles.inputsTwo}>
        <div>
          <label className={styles.label} htmlFor="hd-agent">
            Coding agent CLI
          </label>
          <select
            id="hd-agent"
            className={styles.field}
            value={input.agent}
            onChange={(e) => setInput((prev) => ({ ...prev, agent: e.target.value as DaemonAgent }))}
          >
            {DAEMON_AGENT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="hd-scheduler">
            Scheduler
          </label>
          <select
            id="hd-scheduler"
            className={styles.field}
            value={input.scheduler}
            onChange={(e) => setInput((prev) => ({ ...prev, scheduler: e.target.value as DaemonScheduler }))}
          >
            {DAEMON_SCHEDULER_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="hd-cadence">
            Schedule cadence
          </label>
          <select
            id="hd-cadence"
            className={styles.field}
            value={input.cadence}
            onChange={(e) => setInput((prev) => ({ ...prev, cadence: e.target.value as DaemonCadence }))}
          >
            {DAEMON_CADENCE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="hd-safety">
            Permission boundary
          </label>
          <select
            id="hd-safety"
            className={styles.field}
            value={input.safety}
            onChange={(e) => setInput((prev) => ({ ...prev, safety: e.target.value as DaemonSafety }))}
          >
            {DAEMON_SAFETY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="hd-turns">
            Max turns per run (5 to 100)
          </label>
          <input
            id="hd-turns"
            className={styles.field}
            type="number"
            min={5}
            max={100}
            step={5}
            value={input.maxTurns}
            onChange={(e) => setInput((prev) => ({ ...prev, maxTurns: clampMaxTurns(Number(e.target.value)) }))}
          />
          <p className={styles.hint}>Passed as --max-turns for Claude Code; 30-minute wall timeout applies to both.</p>
        </div>

        <div>
          <span className={styles.label}>Overlap protection</span>
          <label className={styles.checkCard} style={{ marginTop: 2 }}>
            <input
              type="checkbox"
              checked={input.useFlock}
              onChange={(e) => setInput((prev) => ({ ...prev, useFlock: e.target.checked }))}
            />
            <span>Prevent overlapping runs with flock -n</span>
          </label>
        </div>
      </div>

      <div className={styles.inputsTwo}>
        <div>
          <label className={styles.label} htmlFor="hd-workdir">
            Repository path (optional, local only)
          </label>
          <input
            id="hd-workdir"
            className={styles.field}
            type="text"
            value={workdir}
            placeholder="/home/agent/repo"
            onChange={(e) => setWorkdir(e.target.value)}
          />
          <p className={styles.hint}>Stays in your browser and never enters share links.</p>
        </div>

        <div>
          <label className={styles.label} htmlFor="hd-prompt">
            Task prompt (optional, local only)
          </label>
          <input
            id="hd-prompt"
            className={styles.field}
            type="text"
            value={prompt}
            placeholder="Run tests, fix failures on a new branch, print summary."
            onChange={(e) => setPrompt(e.target.value)}
          />
        </div>
      </div>

      <div className={styles.stats}>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Scheduler</span>
          <span className={styles.statValue} data-testid="hd-scheduler-stat">
            {input.scheduler}
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Overlap guard</span>
          <span
            className={[styles.statValue, input.useFlock ? styles.toneGood : styles.toneWarn].join(" ")}
            data-testid="hd-overlap"
          >
            {result.overlapLabel}
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Runaway cap</span>
          <span className={styles.statValue} data-testid="hd-cap">
            {result.capLabel}
          </span>
        </div>
      </div>

      <p className={styles.verdict} data-testid="hd-verdict">
        {result.verdict}
      </p>

      <div className={styles.pre}>
        <div className={styles.preHead}>
          <span className={styles.preLabel}>{result.wrapperFilename}</span>
          <div className={styles.citeActions}>
            <button
              type="button"
              className={[styles.smallButton, styles.iconButton].join(" ")}
              onClick={() => {
                downloadText(result.wrapperFilename, result.wrapperScript);
                trackToolCopy(SLUG, "command");
              }}
            >
              <Download size={14} aria-hidden="true" />
              Download .sh
            </button>
            <CopyButton
              text={result.wrapperScript}
              label="Copy wrapper"
              copiedLabel="Copied"
              onCopied={() => trackToolCopy(SLUG, "command")}
            />
          </div>
        </div>
        <pre data-testid="hd-wrapper">{result.wrapperScript}</pre>
      </div>

      <div className={styles.pre}>
        <div className={styles.preHead}>
          <span className={styles.preLabel}>{result.scheduleLabel}</span>
          <div className={styles.citeActions}>
            <button
              type="button"
              className={[styles.smallButton, styles.iconButton].join(" ")}
              onClick={() => {
                downloadText(result.scheduleFilename, result.scheduleConfig);
                trackToolCopy(SLUG, "config");
              }}
            >
              <Download size={14} aria-hidden="true" />
              Download file
            </button>
            <CopyButton
              text={result.scheduleConfig}
              label="Copy schedule"
              copiedLabel="Copied"
              onCopied={() => trackToolCopy(SLUG, "config")}
            />
          </div>
        </div>
        <pre data-testid="hd-schedule">{result.scheduleConfig}</pre>
      </div>

      <div className={styles.pre}>
        <div className={styles.preHead}>
          <span className={styles.preLabel}>Enable and verify</span>
          <CopyButton
            text={result.activateCmd}
            label="Copy command"
            copiedLabel="Copied"
            onCopied={() => trackToolCopy(SLUG, "command")}
          />
        </div>
        <pre>{result.activateCmd}</pre>
      </div>

      <div className={styles.actionBar}>
        <span className={styles.actionBarLabel}>Share this daemon preset (excludes local path and prompt)</span>
        <div className={styles.citeActions}>
          <CopyButton
            text={shareUrl}
            label="Copy link"
            copiedLabel="Link copied"
            onCopied={() => trackToolShare(SLUG)}
          />
          <CopyButton
            text={() => formatHeadlessDaemonSummary(input, result, shareUrl())}
            label="Copy summary"
            copiedLabel="Summary copied"
            onCopied={() => trackToolCopy(SLUG, "summary")}
          />
        </div>
      </div>

      <p className={styles.note}>
        <strong className={styles.noteLead}>Notes:</strong> cron and systemd start with a minimal PATH, which is the
        most common reason scheduled agent jobs fail silently. The wrapper exports standard user bin paths and logs
        stdout and stderr to <code>~/agent-daemon.log</code>. CLI flags checked as of{" "}
        {monthYear(HEADLESS_DAEMON_FACTS.lastVerified)}.
      </p>

      <div className={styles.bridge}>
        <p>{result.cta.body}</p>
        <Link
          href={result.cta.href}
          className={styles.bridgeLink}
          onClick={() => trackToolCta(SLUG, "inline", result.cta.href, input.scheduler)}
        >
          {result.cta.linkLabel}
          <ArrowUpRight size={18} aria-hidden="true" />
        </Link>
      </div>
    </div>
  );
}
