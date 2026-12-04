"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";

import styles from "@/app/tools/tools.module.css";
import { CODEX_PLAN_FACTS } from "@/lib/tools/codex-plan-facts";
import {
  CODEX_CADENCE_OPTIONS,
  CODEX_FIT_LABELS,
  CODEX_PLAN_DEFAULTS,
  CODEX_PLUS_STOP_OPTIONS,
  CODEX_SPEED_OPTIONS,
  CODEX_SURFACE_OPTIONS,
  computeCodexPlanResult,
  formatCodexSummary,
  type CodexCadence,
  type CodexFit,
  type CodexPlanInput,
  type CodexPlusStop,
  type CodexSpeed,
  type CodexSurface,
} from "@/lib/tools/codex-plan-calc";
import { monthYear } from "@/lib/tools/month-year";
import { trackToolCopy, trackToolCta, trackToolShare } from "@/lib/tools/tool-analytics";
import {
  CODEX_PLAN_PARAM_KEYS,
  absoluteLinkFor,
  currentSearch,
  parseCodexPlanParams,
  replaceToolSearch,
  serializeCodexPlanParams,
} from "@/lib/tools/tool-params";
import CopyButton from "./CopyButton";

const SLUG = "codex-pricing-calculator";

const FIT_TONE: Record<CodexFit, string | undefined> = {
  recommended: styles.toneGood,
  fits: styles.toneGood,
  tight: styles.toneWarn,
  missing: styles.toneBad,
};

export default function CodexPlanCalculatorTool() {
  const [input, setInput] = useState<CodexPlanInput>(CODEX_PLAN_DEFAULTS);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    const parsed = parseCodexPlanParams(currentSearch());
    // Reading an external system (the address bar) once after hydration.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setInput(parsed);
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    replaceToolSearch(serializeCodexPlanParams(input), CODEX_PLAN_PARAM_KEYS);
  }, [hydrated, input]);

  const result = computeCodexPlanResult(input);
  const shareSearch = serializeCodexPlanParams(input);
  const shareUrl = () =>
    typeof window === "undefined"
      ? `https://hivra.cloud/tools/${SLUG}${shareSearch ? `?${shareSearch}` : ""}`
      : absoluteLinkFor(shareSearch);

  return (
    <div className={styles.tool}>
      <div className={styles.inputsTwo}>
        <div>
          <label className={styles.label} htmlFor="cx-surface">
            Where you run Codex
          </label>
          <select
            id="cx-surface"
            className={styles.field}
            value={input.surface}
            onChange={(e) => setInput((prev) => ({ ...prev, surface: e.target.value as CodexSurface }))}
          >
            {CODEX_SURFACE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="cx-cadence">
            How heavily you use Codex
          </label>
          <select
            id="cx-cadence"
            className={styles.field}
            value={input.cadence}
            onChange={(e) => setInput((prev) => ({ ...prev, cadence: e.target.value as CodexCadence }))}
          >
            {CODEX_CADENCE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="cx-plus-stops">
            Does Plus stop you today?
          </label>
          <select
            id="cx-plus-stops"
            className={styles.field}
            value={input.plusStops}
            onChange={(e) => setInput((prev) => ({ ...prev, plusStops: e.target.value as CodexPlusStop }))}
          >
            {CODEX_PLUS_STOP_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="cx-speed">
            Speed mode needed
          </label>
          <select
            id="cx-speed"
            className={styles.field}
            value={input.speed}
            onChange={(e) => setInput((prev) => ({ ...prev, speed: e.target.value as CodexSpeed }))}
          >
            {CODEX_SPEED_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className={styles.stats}>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Recommended tier</span>
          <span className={[styles.statValue, styles.toneGood].join(" ")} data-testid="cx-recommended">
            {result.recommendedLabel}
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Published price</span>
          <span className={styles.statValue}>{result.recommendedPrice}</span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Speed tier</span>
          <span className={styles.statValue}>
            {input.speed === "ultrafast" ? "Ultrafast" : input.speed === "fast" ? "Fast" : "Standard"}
          </span>
        </div>
      </div>

      <p className={styles.verdict} data-testid="cx-verdict">
        {result.verdict}
      </p>

      <div className={styles.actionBar}>
        <span className={styles.actionBarLabel}>Share this Codex plan comparison</span>
        <div className={styles.citeActions}>
          <CopyButton
            text={shareUrl}
            label="Copy link"
            copiedLabel="Link copied"
            onCopied={() => trackToolShare(SLUG)}
          />
          <CopyButton
            text={() => formatCodexSummary(input, result, shareUrl())}
            label="Copy summary"
            copiedLabel="Summary copied"
            onCopied={() => trackToolCopy(SLUG, "summary")}
          />
        </div>
      </div>

      <div className={styles.list}>
        {result.rows.map((row) => (
          <div
            key={row.key}
            className={[styles.listRow, row.fit === "recommended" ? styles.listRowFeatured : null].filter(Boolean).join(" ")}
          >
            <div>
              <span className={styles.listName}>{row.label}</span>
              <span className={styles.listPrice}>{row.priceLabel}</span>
            </div>
            <div className={styles.listDetail}>
              <span>{row.note}</span>
              <span className={[styles.badge, FIT_TONE[row.fit]].filter(Boolean).join(" ")}>
                {CODEX_FIT_LABELS[row.fit]}
              </span>
            </div>
          </div>
        ))}
      </div>

      <p className={styles.note}>
        <strong className={styles.noteLead}>Published plan facts only.</strong> {result.caveat} Prices and plan details
        as of {monthYear(CODEX_PLAN_FACTS.lastVerified)}, from OpenAI&apos;s own pages.
      </p>

      <div className={styles.bridge}>
        <p>{result.cta.body}</p>
        {result.cta.href && result.cta.linkLabel && (
          <Link
            href={result.cta.href}
            className={styles.bridgeLink}
            onClick={() => trackToolCta(SLUG, "inline", result.cta.href!, result.recommended)}
          >
            {result.cta.linkLabel}
            <ArrowUpRight size={18} aria-hidden="true" />
          </Link>
        )}
      </div>
    </div>
  );
}
