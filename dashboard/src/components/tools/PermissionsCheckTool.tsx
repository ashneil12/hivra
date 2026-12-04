"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";

import styles from "@/app/tools/tools.module.css";
import { monthYear } from "@/lib/tools/month-year";
import {
  PERMISSIONS_AGENT_OPTIONS,
  PERMISSIONS_CRED_OPTIONS,
  PERMISSIONS_DEFAULTS,
  PERMISSIONS_FACTS,
  PERMISSIONS_HOST_OPTIONS,
  PERMISSIONS_MODE_OPTIONS,
  PERMISSIONS_REPO_OPTIONS,
  evaluatePermissionsRisk,
  formatPermissionsSummary,
  type PermissionsAgent,
  type PermissionsCredKey,
  type PermissionsHost,
  type PermissionsInput,
  type PermissionsMode,
  type PermissionsRepoTrust,
  type RiskLevel,
} from "@/lib/tools/permissions-check";
import { trackToolCopy, trackToolCta, trackToolShare } from "@/lib/tools/tool-analytics";
import {
  PERMISSIONS_PARAM_KEYS,
  absoluteLinkFor,
  currentSearch,
  parsePermissionsParams,
  replaceToolSearch,
  serializePermissionsParams,
} from "@/lib/tools/tool-params";
import CopyButton from "./CopyButton";

const SLUG = "claude-code-permissions-check";

const LEVEL_TONE: Record<RiskLevel, string | undefined> = {
  lower: styles.toneGood,
  moderate: styles.toneWarn,
  high: styles.toneBad,
};

export default function PermissionsCheckTool() {
  const [input, setInput] = useState<PermissionsInput>(PERMISSIONS_DEFAULTS);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    // Reading an external system (the address bar) once after hydration.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setInput(parsePermissionsParams(currentSearch()));
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    replaceToolSearch(serializePermissionsParams(input), PERMISSIONS_PARAM_KEYS);
  }, [hydrated, input]);

  const toggleCred = (key: PermissionsCredKey) => {
    setInput((prev) => ({
      ...prev,
      creds: prev.creds.includes(key) ? prev.creds.filter((c) => c !== key) : [...prev.creds, key],
    }));
  };

  const result = evaluatePermissionsRisk(input);
  const shareSearch = serializePermissionsParams(input);
  const shareUrl = () =>
    typeof window === "undefined"
      ? `https://hivra.cloud/tools/${SLUG}${shareSearch ? `?${shareSearch}` : ""}`
      : absoluteLinkFor(shareSearch);

  return (
    <div className={styles.tool}>
      <div className={styles.inputsTwo}>
        <div>
          <label className={styles.label} htmlFor="pm-agent">
            Agent CLI
          </label>
          <select
            id="pm-agent"
            className={styles.field}
            value={input.agent}
            onChange={(e) => setInput((prev) => ({ ...prev, agent: e.target.value as PermissionsAgent }))}
          >
            {PERMISSIONS_AGENT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="pm-mode">
            Permission mode
          </label>
          <select
            id="pm-mode"
            className={styles.field}
            value={input.mode}
            onChange={(e) => setInput((prev) => ({ ...prev, mode: e.target.value as PermissionsMode }))}
          >
            {PERMISSIONS_MODE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="pm-host">
            Where the agent runs
          </label>
          <select
            id="pm-host"
            className={styles.field}
            value={input.host}
            onChange={(e) => setInput((prev) => ({ ...prev, host: e.target.value as PermissionsHost }))}
          >
            {PERMISSIONS_HOST_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="pm-repo">
            What the agent reads
          </label>
          <select
            id="pm-repo"
            className={styles.field}
            value={input.repoTrust}
            onChange={(e) => setInput((prev) => ({ ...prev, repoTrust: e.target.value as PermissionsRepoTrust }))}
          >
            {PERMISSIONS_REPO_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className={styles.panel}>
        <span className={styles.panelTitle}>Credentials reachable on that machine</span>
        <div className={styles.checkGrid}>
          {PERMISSIONS_CRED_OPTIONS.map((cred) => {
            const checked = input.creds.includes(cred.key);
            return (
              <label key={cred.key} className={styles.checkCard} data-checked={checked}>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleCred(cred.key)}
                />
                <span>{cred.label}</span>
              </label>
            );
          })}
        </div>
      </div>

      <div className={styles.stats}>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Risk level</span>
          <span
            className={[styles.statValue, LEVEL_TONE[result.level]].filter(Boolean).join(" ")}
            data-testid="pm-level"
          >
            {result.levelLabel}
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Exposed items</span>
          <span className={styles.statValue}>{result.findings.length}</span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Host boundary</span>
          <span className={styles.statValue}>
            {input.host === "laptop" ? "Daily laptop" : input.host === "container" ? "Container" : "Separate VM"}
          </span>
        </div>
      </div>

      <p className={styles.verdict} data-testid="pm-verdict">
        {result.verdict}
      </p>

      <div className={styles.actionBar}>
        <span className={styles.actionBarLabel}>Share this permissions check</span>
        <div className={styles.citeActions}>
          <CopyButton
            text={shareUrl}
            label="Copy link"
            copiedLabel="Link copied"
            onCopied={() => trackToolShare(SLUG)}
          />
          <CopyButton
            text={() => formatPermissionsSummary(input, result, shareUrl())}
            label="Copy summary"
            copiedLabel="Summary copied"
            onCopied={() => trackToolCopy(SLUG, "summary")}
          />
        </div>
      </div>

      {result.findings.length > 0 && (
        <div className={styles.findingList}>
          {result.findings.map((finding) => (
            <div key={finding.id} className={styles.findingCard}>
              <div className={styles.findingHead}>
                <h3 className={styles.findingTitle}>{finding.title}</h3>
                <span
                  className={[
                    styles.badge,
                    finding.severity === "high" ? styles.toneBad : styles.toneWarn,
                  ]
                    .filter(Boolean)
                    .join(" ")}
                >
                  {finding.severity === "high" ? "High risk" : "Moderate"}
                </span>
              </div>
              <p className={styles.findingDetail}>{finding.detail}</p>
              <p className={styles.findingFix}>
                <strong>Fix:</strong> {finding.fix}
              </p>
            </div>
          ))}
        </div>
      )}

      <div className={styles.panel}>
        <div className={styles.headWrap}>
          <span className={styles.panelTitle} style={{ margin: 0 }}>
            {result.configTitle}
          </span>
          <span className={styles.citeActions}>
            <CopyButton
              text={result.starterConfig}
              label={input.agent === "codex" ? "Copy command" : "Copy settings.json"}
              onCopied={() => trackToolCopy(SLUG, input.agent === "codex" ? "command" : "config")}
            />
            <CopyButton
              text={result.agentPrompt}
              label="Copy for agent"
              onCopied={() => trackToolCopy(SLUG, "agent_prompt")}
            />
          </span>
        </div>
        <pre className={[styles.pre, styles.preWrap].join(" ")} data-testid="pm-config">
          {result.starterConfig}
        </pre>
      </div>

      <p className={styles.note}>
        <strong className={styles.noteLead}>Checked in your browser only.</strong> Nothing you select is sent to a
        server. Flag names and permission modes as of {monthYear(PERMISSIONS_FACTS.lastVerified)}, from Anthropic and
        OpenAI documentation.
      </p>

      <div className={styles.bridge}>
        <p>{result.cta.body}</p>
        {result.cta.href && result.cta.linkLabel && (
          <Link
            href={result.cta.href}
            className={styles.bridgeLink}
            onClick={() => trackToolCta(SLUG, "inline", result.cta.href!, `${input.agent}:${result.level}`)}
          >
            {result.cta.linkLabel}
            <ArrowUpRight size={18} aria-hidden="true" />
          </Link>
        )}
      </div>
    </div>
  );
}
