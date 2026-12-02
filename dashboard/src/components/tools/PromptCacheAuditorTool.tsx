"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";

import styles from "@/app/tools/tools.module.css";
import { monthYear } from "@/lib/tools/month-year";
import {
  CACHE_AUDIT_MODELS,
  CACHE_AUDIT_MODEL_RATES,
  CACHE_AUDIT_PRESETS,
  CACHE_AUDIT_PRESET_TEXT,
  PROMPT_CACHE_DEFAULTS,
  PROMPT_CACHE_FACTS,
  auditPromptCache,
  formatAuditUsd,
  formatPromptCacheSummary,
  type CacheAuditModel,
  type CacheAuditPreset,
  type PromptCacheInput,
} from "@/lib/tools/prompt-cache-audit";
import { trackToolCopy, trackToolCta, trackToolShare } from "@/lib/tools/tool-analytics";
import {
  PROMPT_CACHE_PARAM_KEYS,
  absoluteLinkFor,
  currentSearch,
  parsePromptCacheParams,
  replaceToolSearch,
  serializePromptCacheParams,
} from "@/lib/tools/tool-params";
import CopyButton from "./CopyButton";

const SLUG = "prompt-cache-auditor";

const SEVERITY_META = {
  high: { label: "Breaks cache", tone: styles.toneBad },
  warn: { label: "Worth trimming", tone: styles.toneWarn },
  ok: { label: "Cache-safe", tone: styles.toneGood },
} as const;

export default function PromptCacheAuditorTool() {
  const [input, setInput] = useState<PromptCacheInput>(PROMPT_CACHE_DEFAULTS);
  // Pasted prompt text stays strictly in the browser and never enters share URLs.
  const [promptText, setPromptText] = useState<string>(
    CACHE_AUDIT_PRESET_TEXT[PROMPT_CACHE_DEFAULTS.preset].text,
  );
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    const parsed = parsePromptCacheParams(currentSearch());
    // Reading an external system (the address bar) once after hydration.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setInput(parsed);
    setPromptText(CACHE_AUDIT_PRESET_TEXT[parsed.preset].text);
    setHydrated(true);
  }, []);

  const shareSearch = serializePromptCacheParams(input);

  useEffect(() => {
    if (!hydrated) return;
    replaceToolSearch(shareSearch, PROMPT_CACHE_PARAM_KEYS);
  }, [hydrated, shareSearch]);

  const result = auditPromptCache(input, promptText);

  const shareUrl = () =>
    typeof window === "undefined"
      ? `https://hivra.cloud/tools/${SLUG}${shareSearch ? `?${shareSearch}` : ""}`
      : absoluteLinkFor(shareSearch);

  function handlePresetChange(nextPreset: CacheAuditPreset) {
    setInput((prev) => ({ ...prev, preset: nextPreset }));
    setPromptText(CACHE_AUDIT_PRESET_TEXT[nextPreset].text);
  }

  return (
    <div className={styles.tool}>
      <div className={styles.inputsTwo}>
        <div>
          <label className={styles.label} htmlFor="pca-preset">
            Sample prefix preset
          </label>
          <select
            id="pca-preset"
            className={styles.field}
            value={input.preset}
            onChange={(e) => handlePresetChange(e.target.value as CacheAuditPreset)}
          >
            {CACHE_AUDIT_PRESETS.map((key) => (
              <option key={key} value={key}>
                {CACHE_AUDIT_PRESET_TEXT[key].label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="pca-model">
            Model input rate
          </label>
          <select
            id="pca-model"
            className={styles.field}
            value={input.model}
            onChange={(e) => setInput((prev) => ({ ...prev, model: e.target.value as CacheAuditModel }))}
          >
            {CACHE_AUDIT_MODELS.map((key) => (
              <option key={key} value={key}>
                {CACHE_AUDIT_MODEL_RATES[key].label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="pca-turns">
            Turns per session (5 to 100)
          </label>
          <input
            id="pca-turns"
            className={styles.field}
            type="number"
            min={5}
            max={100}
            step={5}
            value={input.turnsPerSession}
            onChange={(e) => setInput((prev) => ({ ...prev, turnsPerSession: Number(e.target.value) }))}
          />
        </div>

        <div>
          <label className={styles.label} htmlFor="pca-sessions">
            Sessions per month (5 to 300)
          </label>
          <input
            id="pca-sessions"
            className={styles.field}
            type="number"
            min={5}
            max={300}
            step={5}
            value={input.sessionsPerMonth}
            onChange={(e) => setInput((prev) => ({ ...prev, sessionsPerMonth: Number(e.target.value) }))}
          />
        </div>
      </div>

      <div style={{ marginBottom: 20 }}>
        <label className={styles.label} htmlFor="pca-text">
          System prompt, AGENTS.md, or tool prefix (runs locally in your browser)
        </label>
        <textarea
          id="pca-text"
          className={styles.field}
          rows={9}
          value={promptText}
          onChange={(e) => setPromptText(e.target.value)}
          style={{ fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)", fontSize: 13 }}
        />
        <p className={styles.hint}>Nothing pasted here leaves your browser or enters shared links.</p>
      </div>

      <div className={styles.stats}>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Cache-safe prefix</span>
          <span
            className={[
              styles.statValue,
              result.cacheSafePct >= 80 ? styles.toneGood : result.cacheSafePct >= 40 ? styles.toneWarn : styles.toneBad,
            ].join(" ")}
            data-testid="pca-safe-pct"
          >
            {result.cacheSafePct}%
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Prefix size</span>
          <span className={styles.statValue} data-testid="pca-tokens">
            ~{result.totalTokens} tok
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Est. monthly savings</span>
          <span className={[styles.statValue, styles.toneGood].join(" ")} data-testid="pca-savings">
            {formatAuditUsd(result.monthlySavingsUsd)}/mo
          </span>
        </div>
      </div>

      <p className={styles.verdict} data-testid="pca-verdict">
        {result.verdict}
      </p>

      <div className={styles.actionBar}>
        <span className={styles.actionBarLabel}>Share this benchmark setup (excludes pasted text)</span>
        <div className={styles.citeActions}>
          <CopyButton
            text={shareUrl}
            label="Copy link"
            copiedLabel="Link copied"
            onCopied={() => trackToolShare(SLUG)}
          />
          <CopyButton
            text={() => formatPromptCacheSummary(input, result, shareUrl())}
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

      <div className={styles.pre}>
        <div className={styles.preHead}>
          <span className={styles.preLabel}>Reordered cache-friendly prefix</span>
          <CopyButton
            text={result.reorderedPrompt}
            label="Copy reordered"
            copiedLabel="Copied"
            onCopied={() => trackToolCopy(SLUG, "config")}
          />
        </div>
        <pre data-testid="pca-reordered">{result.reorderedPrompt}</pre>
      </div>

      <p className={styles.note}>
        <strong className={styles.noteLead}>How caching works:</strong> Anthropic and OpenAI cache exact matching
        prefixes from token 0. Putting a live timestamp or session ID at the top invalidates everything below it on
        every turn. Caching rules checked as of {monthYear(PROMPT_CACHE_FACTS.lastVerified)}.
      </p>

      <div className={styles.bridge}>
        <p>
          Want a clean, concise repository instruction file from scratch? Generate a short AGENTS.md and CLAUDE.md
          pointer built to stay well inside your prompt-cache budget.
        </p>
        <Link
          href="/tools/agents-md-generator"
          className={styles.bridgeLink}
          onClick={() => trackToolCta(SLUG, "inline", "/tools/agents-md-generator", input.preset)}
        >
          Open AGENTS.md generator
          <ArrowUpRight size={18} aria-hidden="true" />
        </Link>
      </div>
    </div>
  );
}
