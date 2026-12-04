"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Download } from "lucide-react";

import styles from "@/app/tools/tools.module.css";
import {
  AGENTS_MD_DEFAULTS,
  AGENTS_MD_FACTS,
  AGENTS_MD_FORMAT_OPTIONS,
  AGENTS_MD_GUARDRAIL_OPTIONS,
  AGENTS_MD_MODE_OPTIONS,
  AGENTS_MD_STACK_OPTIONS,
  AGENTS_MD_STACK_PRESETS,
  buildAgentsMd,
  formatAgentsMdSummary,
  type AgentsMdFormat,
  type AgentsMdGuardrailKey,
  type AgentsMdInput,
  type AgentsMdMode,
  type AgentsMdStack,
} from "@/lib/tools/agents-md-generator";
import { monthYear } from "@/lib/tools/month-year";
import { trackToolCopy, trackToolCta, trackToolShare } from "@/lib/tools/tool-analytics";
import {
  AGENTS_MD_PARAM_KEYS,
  absoluteLinkFor,
  currentSearch,
  parseAgentsMdParams,
  replaceToolSearch,
  serializeAgentsMdParams,
} from "@/lib/tools/tool-params";
import CopyButton from "./CopyButton";

const SLUG = "agents-md-generator";

function downloadMarkdown(filename: string, content: string) {
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export default function AgentsMdGeneratorTool() {
  const [input, setInput] = useState<AgentsMdInput>(AGENTS_MD_DEFAULTS);
  // Free-text command overrides stay strictly in the browser (never serialized to URL params).
  const [testCmd, setTestCmd] = useState("");
  const [lintCmd, setLintCmd] = useState("");
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    const parsed = parseAgentsMdParams(currentSearch());
    // Reading an external system (the address bar) once after hydration.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setInput(parsed);
    setHydrated(true);
  }, []);

  const shareSearch = serializeAgentsMdParams(input);

  useEffect(() => {
    if (!hydrated) return;
    replaceToolSearch(shareSearch, AGENTS_MD_PARAM_KEYS);
  }, [hydrated, shareSearch]);

  const result = buildAgentsMd(input, { testCmd, lintCmd });
  const stackPreset = AGENTS_MD_STACK_PRESETS[input.stack];

  const shareUrl = () =>
    typeof window === "undefined"
      ? `https://hivra.cloud/tools/${SLUG}${shareSearch ? `?${shareSearch}` : ""}`
      : absoluteLinkFor(shareSearch);

  function toggleGuardrail(key: AgentsMdGuardrailKey) {
    setInput((prev) => {
      const has = prev.guardrails.includes(key);
      return {
        ...prev,
        guardrails: has ? prev.guardrails.filter((g) => g !== key) : [...prev.guardrails, key],
      };
    });
  }

  return (
    <div className={styles.tool}>
      <div className={styles.inputsTwo}>
        <div>
          <label className={styles.label} htmlFor="am-format">
            File format
          </label>
          <select
            id="am-format"
            className={styles.field}
            value={input.format}
            onChange={(e) => setInput((prev) => ({ ...prev, format: e.target.value as AgentsMdFormat }))}
          >
            {AGENTS_MD_FORMAT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="am-stack">
            Repository stack
          </label>
          <select
            id="am-stack"
            className={styles.field}
            value={input.stack}
            onChange={(e) => setInput((prev) => ({ ...prev, stack: e.target.value as AgentsMdStack }))}
          >
            {AGENTS_MD_STACK_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="am-mode">
            Agent run mode
          </label>
          <select
            id="am-mode"
            className={styles.field}
            value={input.mode}
            onChange={(e) => setInput((prev) => ({ ...prev, mode: e.target.value as AgentsMdMode }))}
          >
            {AGENTS_MD_MODE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="am-test-cmd">
            Custom test command (optional, local only)
          </label>
          <input
            id="am-test-cmd"
            className={styles.field}
            type="text"
            value={testCmd}
            placeholder={stackPreset.test}
            onChange={(e) => setTestCmd(e.target.value)}
          />
          <p className={styles.hint}>Stays in your browser and is never added to shared links.</p>
        </div>
      </div>

      <div style={{ marginBottom: 20 }}>
        <label className={styles.label} htmlFor="am-lint-cmd">
          Custom lint or typecheck command (optional, local only)
        </label>
        <input
          id="am-lint-cmd"
          className={styles.field}
          type="text"
          value={lintCmd}
          placeholder={stackPreset.lint}
          onChange={(e) => setLintCmd(e.target.value)}
        />
      </div>

      <div style={{ marginBottom: 20 }}>
        <span className={styles.label}>Guardrails to include</span>
        <div className={styles.checkGrid}>
          {AGENTS_MD_GUARDRAIL_OPTIONS.map((opt) => {
            const checked = input.guardrails.includes(opt.key);
            return (
              <label key={opt.key} className={styles.checkCard}>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleGuardrail(opt.key)}
                />
                <span>{opt.label}</span>
              </label>
            );
          })}
        </div>
      </div>

      <div className={styles.stats}>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Output file</span>
          <span className={styles.statValue} data-testid="am-filename">
            {result.primaryFilename}
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Guardrails</span>
          <span className={styles.statValue} data-testid="am-guardrails">
            {input.guardrails.length} of {AGENTS_MD_GUARDRAIL_OPTIONS.length}
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Prompt footprint</span>
          <span className={[styles.statValue, styles.toneGood].join(" ")} data-testid="am-tokens">
            ~{result.estimatedTokens} tok
          </span>
        </div>
      </div>

      <p className={styles.verdict} data-testid="am-verdict">
        {result.verdict}
      </p>

      <div className={styles.pre}>
        <div className={styles.preHead}>
          <span className={styles.preLabel}>{result.primaryFilename}</span>
          <div className={styles.citeActions}>
            <button
              type="button"
              className={[styles.smallButton, styles.iconButton].join(" ")}
              onClick={() => {
                downloadMarkdown(result.primaryFilename, result.primaryContent);
                trackToolCopy(SLUG, "config");
              }}
            >
              <Download size={14} aria-hidden="true" />
              Download .md
            </button>
            <CopyButton
              text={result.primaryContent}
              label={`Copy ${result.primaryFilename}`}
              copiedLabel="Copied"
              onCopied={() => trackToolCopy(SLUG, "config")}
            />
          </div>
        </div>
        <pre data-testid="am-preview">{result.primaryContent}</pre>
      </div>

      {result.claudePointerContent && (
        <div className={styles.pre}>
          <div className={styles.preHead}>
            <span className={styles.preLabel}>CLAUDE.md (imports AGENTS.md)</span>
            <CopyButton
              text={result.claudePointerContent}
              label="Copy CLAUDE.md"
              copiedLabel="Copied"
              onCopied={() => trackToolCopy(SLUG, "config")}
            />
          </div>
          <pre data-testid="am-pointer">{result.claudePointerContent}</pre>
        </div>
      )}

      <div className={styles.actionBar}>
        <span className={styles.actionBarLabel}>Share this preset (excludes custom commands)</span>
        <div className={styles.citeActions}>
          <CopyButton
            text={shareUrl}
            label="Copy link"
            copiedLabel="Link copied"
            onCopied={() => trackToolShare(SLUG)}
          />
          <CopyButton
            text={() => formatAgentsMdSummary(input, result, shareUrl())}
            label="Copy summary"
            copiedLabel="Summary copied"
            onCopied={() => trackToolCopy(SLUG, "summary")}
          />
        </div>
      </div>

      <p className={styles.note}>
        <strong className={styles.noteLead}>Format notes:</strong> OpenAI Codex reads <code>AGENTS.md</code> from
        the repository root and nested directories. Claude Code reads <code>CLAUDE.md</code> and supports importing{" "}
        <code>@AGENTS.md</code> so both tools share one rule file. Format rules checked as of{" "}
        {monthYear(AGENTS_MD_FACTS.lastVerified)}.
      </p>

      <div className={styles.bridge}>
        <p>{result.cta.body}</p>
        <Link
          href={result.cta.href}
          className={styles.bridgeLink}
          onClick={() => trackToolCta(SLUG, "inline", result.cta.href, input.mode)}
        >
          {result.cta.linkLabel}
          <ArrowUpRight size={18} aria-hidden="true" />
        </Link>
      </div>
    </div>
  );
}
