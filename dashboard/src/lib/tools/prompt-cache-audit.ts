// Pure analysis logic for /tools/prompt-cache-auditor.
//
// Audits a system prompt, AGENTS.md, or tool prefix 100% client-side for
// cache-busting dynamic tokens (timestamps, dates, UUIDs, request/session IDs)
// placed above static rules, estimates monthly prompt-cache savings from
// reordering the prefix, and outputs a reordered prompt with dynamic lines
// moved to the end.

export const PROMPT_CACHE_FACTS = {
  lastVerified: "2026-10-05",
  sources: [
    {
      label: "Anthropic prompt caching documentation",
      url: "https://platform.claude.com/docs/en/build-with-claude/prompt-caching",
    },
    {
      label: "OpenAI prompt caching guide",
      url: "https://platform.openai.com/docs/guides/prompt-caching",
    },
  ],
  cacheReadMultiplier: 0.1,
} as const;

export const CACHE_AUDIT_PRESETS = ["busted-timestamp", "bloated-mcp", "clean-cached"] as const;
export type CacheAuditPreset = (typeof CACHE_AUDIT_PRESETS)[number];

export const CACHE_AUDIT_MODELS = ["sonnet-55", "opus-55", "haiku-55"] as const;
export type CacheAuditModel = (typeof CACHE_AUDIT_MODELS)[number];

export const CACHE_AUDIT_MODEL_RATES: Record<CacheAuditModel, { label: string; inputPerMtok: number }> = {
  "sonnet-55": { label: "Claude Sonnet 5.5 ($2.00 / MTok input)", inputPerMtok: 2.0 },
  "opus-55": { label: "Claude Opus 5.5 ($4.00 / MTok input)", inputPerMtok: 4.0 },
  "haiku-55": { label: "Claude Haiku 5.5 ($0.10 / MTok input)", inputPerMtok: 0.1 },
};

export const CACHE_AUDIT_PRESET_TEXT: Record<CacheAuditPreset, { label: string; text: string }> = {
  "busted-timestamp": {
    label: "Timestamp at top (cache busted on every turn)",
    text: [
      "Current time: 2026-12-02T00:15:42Z",
      "Session ID: 9f3c2b10-4a8e-4c11-9c2f-8d7e1a2b3c4d",
      "",
      "# Repository Coding Agent Rules",
      "You are working on a TypeScript Next.js monorepo.",
      "Always run npm test and npm run typecheck before opening a pull request.",
      "Never push directly to main or edit .env files.",
      "Keep diffs scoped to the requested task and avoid reformatting unrelated files.",
      "When a verification command fails twice, stop and report the exact failure output.",
      "",
      "## Architecture summary",
      "- apps/web: Next.js App Router frontend and public marketing routes",
      "- packages/core: shared domain types, validation schemas, and pure calculators",
      "- packages/db: Postgres queries and migration files",
      "- Every API route validates inputs at the boundary and returns typed JSON errors.",
    ].join("\n"),
  },
  "bloated-mcp": {
    label: "Dynamic ID + oversized tool instructions",
    text: [
      "Request ID: req_88421094",
      "Today is 2026-12-02.",
      "",
      "# Agent Instructions",
      ...Array.from(
        { length: 45 },
        (_, i) =>
          `- Tool rule ${i + 1}: Always verify parameters, inspect schema constraints, and log full JSON diagnostics before invoking external integrations.`,
      ),
    ].join("\n"),
  },
  "clean-cached": {
    label: "Clean static prefix (cache-friendly)",
    text: [
      "# Repository Coding Agent Rules",
      "You are working on a TypeScript Next.js repository.",
      "Run npm test and npm run typecheck before committing.",
      "Never push directly to main or read .env files.",
      "Stop after two failed verification attempts and leave a concise status report.",
      "",
      "## Runtime context (append last)",
      "Current time: 2026-12-02T00:15:42Z",
    ].join("\n"),
  },
};

export interface PromptCacheInput {
  preset: CacheAuditPreset;
  model: CacheAuditModel;
  turnsPerSession: number;
  sessionsPerMonth: number;
}

export const PROMPT_CACHE_DEFAULTS: PromptCacheInput = {
  preset: "busted-timestamp",
  model: "sonnet-55",
  turnsPerSession: 40,
  sessionsPerMonth: 60,
};

export interface CacheAuditFinding {
  id: string;
  severity: "high" | "warn" | "ok";
  title: string;
  detail: string;
  fix: string;
}

export interface PromptCacheAuditResult {
  totalTokens: number;
  cacheSafePct: number;
  dynamicLineCount: number;
  monthlyAsWrittenUsd: number;
  monthlyFixedUsd: number;
  monthlySavingsUsd: number;
  findings: CacheAuditFinding[];
  reorderedPrompt: string;
  verdict: string;
}

const DYNAMIC_PATTERNS: readonly { pattern: RegExp; reason: string }[] = [
  { pattern: /\b20\d{2}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?\b/, reason: "ISO date or timestamp" },
  { pattern: /\b(?:current time|today is|timestamp|now:|date:)\b/i, reason: "live clock or date label" },
  { pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, reason: "UUID" },
  { pattern: /\b(?:session[_ -]?id|request[_ -]?id|trace[_ -]?id|run[_ -]?id)\s*[:=]/i, reason: "per-request or session ID" },
];

function clamp(v: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, Math.round(v)));
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.round(text.length / 4));
}

export function formatAuditUsd(value: number): string {
  if (value >= 100) return `$${Math.round(value).toLocaleString("en-US")}`;
  return `$${value.toFixed(2)}`;
}

export function auditPromptCache(
  input: PromptCacheInput,
  rawPrompt: string,
): PromptCacheAuditResult {
  const text = rawPrompt.trim();
  const lines = text ? text.split("\n") : [];
  const totalTokens = text ? estimateTokens(text) : 0;
  const turns = clamp(input.turnsPerSession, 5, 100, PROMPT_CACHE_DEFAULTS.turnsPerSession);
  const sessions = clamp(input.sessionsPerMonth, 5, 300, PROMPT_CACHE_DEFAULTS.sessionsPerMonth);
  const rate = CACHE_AUDIT_MODEL_RATES[input.model].inputPerMtok;

  const dynamicLineIndices: number[] = [];
  const dynamicReasons = new Set<string>();
  let charsBeforeFirstDynamic = text.length;
  let firstDynamicLine: number | null = null;
  let runningChars = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const hit = DYNAMIC_PATTERNS.find((entry) => entry.pattern.test(line));
    if (hit) {
      dynamicLineIndices.push(i);
      dynamicReasons.add(hit.reason);
      if (firstDynamicLine === null) {
        firstDynamicLine = i + 1;
        charsBeforeFirstDynamic = runningChars;
      }
    }
    runningChars += line.length + 1;
  }

  const cacheSafePct =
    text.length === 0
      ? 100
      : Math.min(100, Math.max(0, Math.round((charsBeforeFirstDynamic / text.length) * 100)));

  // Monthly prefix input cost across sessions and turns.
  // Turn 1 of every session pays full input; turns 2..N get 90% off the cache-safe prefix.
  const totalPrefixMtok = (totalTokens * turns * sessions) / 1_000_000;
  const cachedTurnsRatio = Math.max(0, (turns - 1) / turns);
  const safeFraction = cacheSafePct / 100;

  const asWrittenMultiplier =
    1 - cachedTurnsRatio * safeFraction * (1 - PROMPT_CACHE_FACTS.cacheReadMultiplier);
  const fixedMultiplier =
    1 - cachedTurnsRatio * 0.92 * (1 - PROMPT_CACHE_FACTS.cacheReadMultiplier);

  const monthlyAsWrittenUsd = totalPrefixMtok * rate * asWrittenMultiplier;
  const monthlyFixedUsd = totalPrefixMtok * rate * fixedMultiplier;
  const monthlySavingsUsd = Math.max(0, monthlyAsWrittenUsd - monthlyFixedUsd);

  const findings: CacheAuditFinding[] = [];

  if (firstDynamicLine !== null && cacheSafePct < 80) {
    findings.push({
      id: "early-dynamic",
      severity: "high",
      title: `Cache breaks on line ${firstDynamicLine} (${[...dynamicReasons].join(", ")})`,
      detail: `Only ${cacheSafePct}% of your prompt sits above the first changing token. Everything below line ${firstDynamicLine} misses prompt cache on every turn.`,
      fix: "Move timestamps, dates, UUIDs, and session IDs to the very bottom of the prompt after all static instructions and tool schemas.",
    });
  } else if (firstDynamicLine !== null) {
    findings.push({
      id: "late-dynamic",
      severity: "ok",
      title: `Dynamic values sit near the end (${cacheSafePct}% cache-safe prefix)`,
      detail: "Your static rules stay at the top, so repeated turns can hit the prompt cache cleanly.",
      fix: "Keep new dynamic variables appended below the static prefix.",
    });
  } else {
    findings.push({
      id: "no-dynamic",
      severity: "ok",
      title: "No cache-busting dynamic tokens found",
      detail: "100% of this prefix is static and eligible for prompt caching across turns.",
      fix: "Keep runtime variables in the final user message or footer.",
    });
  }

  if (totalTokens > 2500) {
    findings.push({
      id: "bloat",
      severity: "warn",
      title: `Large static prefix (~${totalTokens.toLocaleString("en-US")} tokens)`,
      detail: "Even with caching, long rule files crowd working context and reduce instruction adherence over long sessions.",
      fix: "Trim prose rules to short, verifiable commands and move reference docs into on-demand files.",
    });
  }

  if (text.length > 0 && !/\b(stop|halt|ask|escalate|fail(?:s|ed)? twice)\b/i.test(text)) {
    findings.push({
      id: "no-stop",
      severity: "warn",
      title: "No explicit stop condition found",
      detail: "Unattended agents without a clear stop rule tend to loop on failing tests and rot their own context window.",
      fix: "Add a one-line stop rule (for example: stop after two failed verification attempts and write a status note).",
    });
  }

  // Deterministic reordered prompt moving dynamic lines to the bottom.
  let reorderedPrompt: string;
  if (dynamicLineIndices.length === 0 || cacheSafePct >= 80) {
    reorderedPrompt = text || "# Paste your system prompt or AGENTS.md above";
  } else {
    const dynamicSet = new Set(dynamicLineIndices);
    const staticLines = lines
      .filter((_, idx) => !dynamicSet.has(idx))
      .join("\n")
      .replace(/^\n+/, "")
      .trimEnd();
    const movedLines = dynamicLineIndices.map((idx) => lines[idx]).join("\n");
    reorderedPrompt = `${staticLines}\n\n## Runtime context (append last)\n${movedLines}\n`;
  }

  let verdict: string;
  if (firstDynamicLine !== null && cacheSafePct < 80) {
    verdict = `Line ${firstDynamicLine} busts your prompt cache, leaving only ${cacheSafePct}% cacheable. Moving dynamic values to the bottom keeps the static prefix cached and saves an estimated ${formatAuditUsd(monthlySavingsUsd)}/month at ${turns} turns x ${sessions} sessions.`;
  } else {
    verdict = `Your prefix is ${cacheSafePct}% cache-safe (~${totalTokens} tokens). Static rules stay above dynamic context, keeping repeated turn costs near the cached floor (${formatAuditUsd(monthlyAsWrittenUsd)}/month).`;
  }

  return {
    totalTokens,
    cacheSafePct,
    dynamicLineCount: dynamicLineIndices.length,
    monthlyAsWrittenUsd,
    monthlyFixedUsd,
    monthlySavingsUsd,
    findings,
    reorderedPrompt,
    verdict,
  };
}

export function formatPromptCacheSummary(
  input: PromptCacheInput,
  result: PromptCacheAuditResult,
  shareUrl: string,
): string {
  return [
    `Prompt-Cache Prefix Audit (${input.model}, ${input.turnsPerSession} turns x ${input.sessionsPerMonth} sessions/mo):`,
    `Cache-safe prefix: ${result.cacheSafePct}% | Prefix size: ~${result.totalTokens} tokens | Est. savings: ${formatAuditUsd(result.monthlySavingsUsd)}/mo`,
    result.verdict,
    shareUrl,
  ].join("\n");
}
