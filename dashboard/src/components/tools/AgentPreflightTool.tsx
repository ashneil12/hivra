"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";

import styles from "@/app/tools/tools.module.css";
import {
  PREFLIGHT_DEFAULTS,
  PREFLIGHT_FACTS,
  PREFLIGHT_SAMPLES,
  PREFLIGHT_SAMPLE_REPORTS,
  decodePreflightReport,
  formatPreflightSummary,
  type PreflightInput,
  type PreflightSampleKey,
  type PreflightTarget,
  type PreflightWorkload,
} from "@/lib/tools/agent-preflight";
import { monthYear } from "@/lib/tools/month-year";
import { trackToolCopy, trackToolCta, trackToolShare } from "@/lib/tools/tool-analytics";
import {
  PREFLIGHT_PARAM_KEYS,
  absoluteLinkFor,
  currentSearch,
  parsePreflightParams,
  replaceToolSearch,
  serializePreflightParams,
} from "@/lib/tools/tool-params";
import CopyButton from "./CopyButton";

const SLUG = "agent-preflight";

const SEVERITY_META = {
  block: { label: "Blocker", tone: styles.toneBad },
  warn: { label: "Warning", tone: styles.toneWarn },
  pass: { label: "Ready", tone: styles.toneGood },
} as const;

export default function AgentPreflightTool() {
  const [input, setInput] = useState<PreflightInput>(PREFLIGHT_DEFAULTS);
  const [reportText, setReportText] = useState<string>(
    JSON.stringify(PREFLIGHT_SAMPLE_REPORTS[PREFLIGHT_DEFAULTS.sample].report, null, 2),
  );
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    const parsed = parsePreflightParams(currentSearch());
    // Reading an external system (the address bar) once after hydration.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setInput(parsed);
    setReportText(JSON.stringify(PREFLIGHT_SAMPLE_REPORTS[parsed.sample].report, null, 2));
    setHydrated(true);
  }, []);

  const shareSearch = serializePreflightParams(input);

  useEffect(() => {
    if (!hydrated) return;
    replaceToolSearch(shareSearch, PREFLIGHT_PARAM_KEYS);
  }, [hydrated, shareSearch]);

  const origin = typeof window === "undefined" ? "https://hivra.cloud" : window.location.origin;
  const oneLiner = `curl -fsSL ${origin}/preflight.sh | bash`;
  const inspectFirst = `curl -fsSLO ${origin}/preflight.sh && less preflight.sh && bash preflight.sh`;

  const result = decodePreflightReport(reportText, input.target, input.workload);

  const shareUrl = () =>
    typeof window === "undefined"
      ? `https://hivra.cloud/tools/${SLUG}${shareSearch ? `?${shareSearch}` : ""}`
      : absoluteLinkFor(shareSearch);

  function handleSampleChange(nextSample: PreflightSampleKey) {
    setInput((prev) => ({ ...prev, sample: nextSample }));
    setReportText(JSON.stringify(PREFLIGHT_SAMPLE_REPORTS[nextSample].report, null, 2));
  }

  return (
    <div className={styles.tool}>
      <div className={styles.pre}>
        <div className={styles.preHead}>
          <span className={styles.preLabel}>Run read-only preflight (outputs JSON)</span>
          <CopyButton
            text={oneLiner}
            label="Copy one-liner"
            copiedLabel="Copied"
            onCopied={() => trackToolCopy(SLUG, "command")}
          />
        </div>
        <pre data-testid="pf-oneliner">{oneLiner}</pre>
      </div>

      <div className={styles.pre}>
        <div className={styles.preHead}>
          <span className={styles.preLabel}>Inspect-first command (recommended before running)</span>
          <CopyButton
            text={inspectFirst}
            label="Copy inspect-first"
            copiedLabel="Copied"
            onCopied={() => trackToolCopy(SLUG, "command")}
          />
        </div>
        <pre>{inspectFirst}</pre>
      </div>

      <div className={styles.inputsTwo}>
        <div>
          <label className={styles.label} htmlFor="pf-target">
            Target agent CLI
          </label>
          <select
            id="pf-target"
            className={styles.field}
            value={input.target}
            onChange={(e) => setInput((prev) => ({ ...prev, target: e.target.value as PreflightTarget }))}
          >
            <option value="both">Both Claude Code and Codex</option>
            <option value="claude-code">Claude Code only</option>
            <option value="codex">Codex CLI only</option>
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="pf-workload">
            Run mode
          </label>
          <select
            id="pf-workload"
            className={styles.field}
            value={input.workload}
            onChange={(e) => setInput((prev) => ({ ...prev, workload: e.target.value as PreflightWorkload }))}
          >
            <option value="unattended">Unattended 24/7 / overnight runs</option>
            <option value="interactive">Interactive daytime coding</option>
          </select>
        </div>
      </div>

      <div style={{ marginBottom: 20 }}>
        <label className={styles.label} htmlFor="pf-sample">
          Load a sample report or paste your own JSON below
        </label>
        <select
          id="pf-sample"
          className={styles.field}
          value={input.sample}
          onChange={(e) => handleSampleChange(e.target.value as PreflightSampleKey)}
        >
          {PREFLIGHT_SAMPLES.map((key) => (
            <option key={key} value={key}>
              {PREFLIGHT_SAMPLE_REPORTS[key].label}
            </option>
          ))}
        </select>
      </div>

      <div style={{ marginBottom: 20 }}>
        <label className={styles.label} htmlFor="pf-json">
          Preflight JSON output (decoded locally in your browser)
        </label>
        <textarea
          id="pf-json"
          className={styles.field}
          rows={7}
          value={reportText}
          onChange={(e) => setReportText(e.target.value)}
          style={{ fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)", fontSize: 13 }}
        />
        <p className={styles.hint}>Pasted JSON stays in your browser and never enters shared links.</p>
      </div>

      <div className={styles.stats}>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Readiness score</span>
          <span
            className={[
              styles.statValue,
              result.score >= 85 ? styles.toneGood : result.score >= 60 ? styles.toneWarn : styles.toneBad,
            ].join(" ")}
            data-testid="pf-score"
          >
            {result.score}/100
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Blockers</span>
          <span
            className={[styles.statValue, result.blockers > 0 ? styles.toneBad : styles.toneGood].join(" ")}
            data-testid="pf-blockers"
          >
            {result.blockers}
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Warnings</span>
          <span className={styles.statValue}>{result.warnings}</span>
        </div>
      </div>

      <p className={styles.verdict} data-testid="pf-verdict">
        {result.verdict}
      </p>

      <div className={styles.actionBar}>
        <span className={styles.actionBarLabel}>Share this preflight preset (excludes pasted JSON)</span>
        <div className={styles.citeActions}>
          <CopyButton
            text={shareUrl}
            label="Copy link"
            copiedLabel="Link copied"
            onCopied={() => trackToolShare(SLUG)}
          />
          <CopyButton
            text={() => formatPreflightSummary(input, result, shareUrl())}
            label="Copy summary"
            copiedLabel="Summary copied"
            onCopied={() => trackToolCopy(SLUG, "summary")}
          />
        </div>
      </div>

      <div className={styles.findingList}>
        {result.findings.map((finding) => {
          const meta = SEVERITY_META[finding.severity];
          return (
            <div key={finding.id} className={styles.findingCard}>
              <div className={styles.findingHead}>
                <span className={styles.findingTitle}>{finding.title}</span>
                <span className={[styles.badge, meta.tone].join(" ")}>{meta.label}</span>
              </div>
              <p className={styles.findingDetail}>{finding.detail}</p>
              <p className={styles.findingFix}>Fix: {finding.fix}</p>
            </div>
          );
        })}
      </div>

      <p className={styles.note}>
        <strong className={styles.noteLead}>Read-only by design:</strong> <code>/preflight.sh</code> never reads
        file contents of <code>.env</code>, SSH keys, or credentials. It checks permission bits only via{" "}
        <code>stat</code>. Requirements checked as of {monthYear(PREFLIGHT_FACTS.lastVerified)}.
      </p>

      <div className={styles.bridge}>
        <p>{result.cta.body}</p>
        <Link
          href={result.cta.href}
          className={styles.bridgeLink}
          onClick={() => trackToolCta(SLUG, "inline", result.cta.href, input.sample)}
        >
          {result.cta.linkLabel}
          <ArrowUpRight size={18} aria-hidden="true" />
        </Link>
      </div>
    </div>
  );
}
