// Pure calculation logic for /tools/subagent-cost-simulator.
//
// Models multi-turn coding agent cost including parallel subagent fan-out,
// MCP tool-schema overhead on every turn, prompt-cache hit rate (90% input
// discount on cached reads), step-down routing to a cheaper subagent tier,
// and worst-case 3-hour runaway loop burn.

import { PUBLIC_START_HREF } from "@/lib/public-start";

export const SUBAGENT_COST_FACTS = {
  lastVerified: "2026-10-05",
  sources: [
    {
      label: "Anthropic Claude API pricing and prompt caching rates",
      url: "https://platform.claude.com/docs/en/about-claude/pricing",
    },
    {
      label: "OpenAI API pricing and cached input rates",
      url: "https://openai.com/api/pricing/",
    },
  ],
  /** Typical tool-schema footprint per connected MCP server injected every turn. */
  mcpTokensPerServer: 1200,
  /** Base system + repo context + rolling conversation tokens per turn. */
  baseInputTokensPerTurn: 18000,
  /** Average output tokens (reasoning + edits + tool calls) per turn. */
  outputTokensPerTurn: 1400,
  /** Cached input multiplier (90% off standard input price). */
  cacheReadMultiplier: 0.1,
} as const;

export const SUBAGENT_MODELS = ["sonnet-55", "opus-55", "haiku-55", "gpt5-mini"] as const;
export type SubagentModelKey = (typeof SUBAGENT_MODELS)[number];

export const SUBAGENT_TIERS = ["same", "cheaper"] as const;
export type SubagentTierMode = (typeof SUBAGENT_TIERS)[number];

export interface SubagentModelSpec {
  key: SubagentModelKey;
  label: string;
  inputPerMtok: number;
  outputPerMtok: number;
}

export const SUBAGENT_MODEL_SPECS: Record<SubagentModelKey, SubagentModelSpec> = {
  "sonnet-55": {
    key: "sonnet-55",
    label: "Claude Sonnet 5.5 ($2 in / $10 out per MTok)",
    inputPerMtok: 2.0,
    outputPerMtok: 10.0,
  },
  "opus-55": {
    key: "opus-55",
    label: "Claude Opus 5.5 ($4 in / $20 out per MTok)",
    inputPerMtok: 4.0,
    outputPerMtok: 20.0,
  },
  "haiku-55": {
    key: "haiku-55",
    label: "Claude Haiku 5.5 ($0.10 in / $0.50 out per MTok)",
    inputPerMtok: 0.1,
    outputPerMtok: 0.5,
  },
  "gpt5-mini": {
    key: "gpt5-mini",
    label: "GPT-5 mini ($0.25 in / $2 out per MTok)",
    inputPerMtok: 0.25,
    outputPerMtok: 2.0,
  },
};

export interface SubagentCostInput {
  model: SubagentModelKey;
  subagents: number;
  turnsPerAgent: number;
  mcpServers: number;
  cacheHitPct: number;
  subagentTier: SubagentTierMode;
}

export const SUBAGENT_COST_DEFAULTS: SubagentCostInput = {
  model: "sonnet-55",
  subagents: 4,
  turnsPerAgent: 20,
  mcpServers: 4,
  cacheHitPct: 70,
  subagentTier: "same",
};

export interface SubagentCostCta {
  body: string;
  href: string;
  linkLabel: string;
}

export interface SubagentCostResult {
  leadModel: SubagentModelSpec;
  subagentModel: SubagentModelSpec;
  leadBaseCost: number;
  subagentsBaseCost: number;
  mcpTaxCost: number;
  totalRunCost: number;
  singleAgentBaseline: number;
  fanOutMultiplier: number;
  sameTierTotal: number;
  stepDownSavings: number;
  runaway3hCost: number;
  verdict: string;
  cta: SubagentCostCta;
}

function clamp(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function formatCostUsd(value: number): string {
  if (value >= 100) return `$${Math.round(value).toLocaleString("en-US")}`;
  if (value >= 10) return `$${value.toFixed(2)}`;
  return `$${value.toFixed(2)}`;
}

function effectiveInputRate(model: SubagentModelSpec, cacheHitRatio: number): number {
  const uncachedRatio = 1 - cacheHitRatio;
  return model.inputPerMtok * (uncachedRatio + cacheHitRatio * SUBAGENT_COST_FACTS.cacheReadMultiplier);
}

function turnCost(model: SubagentModelSpec, inputTokens: number, outputTokens: number, cacheHitRatio: number): number {
  const inCost = (inputTokens / 1_000_000) * effectiveInputRate(model, cacheHitRatio);
  const outCost = (outputTokens / 1_000_000) * model.outputPerMtok;
  return inCost + outCost;
}

export function computeSubagentCost(rawInput: SubagentCostInput): SubagentCostResult {
  const leadModel = SUBAGENT_MODEL_SPECS[rawInput.model];
  const subagents = Math.round(clamp(rawInput.subagents, 0, 12, SUBAGENT_COST_DEFAULTS.subagents));
  const turns = Math.round(clamp(rawInput.turnsPerAgent, 5, 80, SUBAGENT_COST_DEFAULTS.turnsPerAgent));
  const mcpServers = Math.round(clamp(rawInput.mcpServers, 0, 15, SUBAGENT_COST_DEFAULTS.mcpServers));
  const cacheHitPct = Math.round(clamp(rawInput.cacheHitPct, 0, 95, SUBAGENT_COST_DEFAULTS.cacheHitPct));
  const cacheHitRatio = cacheHitPct / 100;

  const subagentModel =
    rawInput.subagentTier === "cheaper" ? SUBAGENT_MODEL_SPECS["haiku-55"] : leadModel;

  const mcpTokensPerTurn = mcpServers * SUBAGENT_COST_FACTS.mcpTokensPerServer;

  // Lead agent runs its turns plus brief coordination turns when fanning out.
  const leadTurns = turns + Math.min(subagents * 2, 12);
  const leadBaseCost =
    leadTurns *
    turnCost(
      leadModel,
      SUBAGENT_COST_FACTS.baseInputTokensPerTurn,
      SUBAGENT_COST_FACTS.outputTokensPerTurn,
      cacheHitRatio,
    );
  const leadMcpCost = leadTurns * turnCost(leadModel, mcpTokensPerTurn, 0, cacheHitRatio);

  // Each subagent starts with a fresh context window (slightly lower initial cache hit).
  const subCacheRatio = Math.max(0, cacheHitRatio - 0.15);
  const subagentsBaseCost =
    subagents *
    turns *
    turnCost(
      subagentModel,
      SUBAGENT_COST_FACTS.baseInputTokensPerTurn,
      SUBAGENT_COST_FACTS.outputTokensPerTurn,
      subCacheRatio,
    );
  const subagentsMcpCost =
    subagents * turns * turnCost(subagentModel, mcpTokensPerTurn, 0, subCacheRatio);

  const mcpTaxCost = leadMcpCost + subagentsMcpCost;
  const totalRunCost = leadBaseCost + subagentsBaseCost + mcpTaxCost;

  const singleAgentBaseline =
    turns *
    turnCost(
      leadModel,
      SUBAGENT_COST_FACTS.baseInputTokensPerTurn + mcpTokensPerTurn,
      SUBAGENT_COST_FACTS.outputTokensPerTurn,
      cacheHitRatio,
    );

  const fanOutMultiplier = singleAgentBaseline > 0 ? totalRunCost / singleAgentBaseline : 1;

  // What this same fan-out would cost if subagents stayed on the lead model.
  const sameSubBase =
    subagents *
    turns *
    turnCost(
      leadModel,
      SUBAGENT_COST_FACTS.baseInputTokensPerTurn,
      SUBAGENT_COST_FACTS.outputTokensPerTurn,
      subCacheRatio,
    );
  const sameSubMcp = subagents * turns * turnCost(leadModel, mcpTokensPerTurn, 0, subCacheRatio);
  const sameTierTotal = leadBaseCost + leadMcpCost + sameSubBase + sameSubMcp;
  const stepDownSavings = Math.max(0, sameTierTotal - totalRunCost);

  // Worst-case 3-hour runaway retry loop (~120 turns/hr across active agents, degraded cache hit).
  const activeAgents = 1 + subagents;
  const runawayTurns = 360 * Math.min(activeAgents, 4);
  const runaway3hCost =
    runawayTurns *
    turnCost(
      rawInput.subagentTier === "cheaper" && subagents > 0 ? subagentModel : leadModel,
      SUBAGENT_COST_FACTS.baseInputTokensPerTurn + mcpTokensPerTurn,
      SUBAGENT_COST_FACTS.outputTokensPerTurn,
      Math.max(0.2, cacheHitRatio - 0.35),
    );

  let verdict: string;
  if (subagents === 0) {
    verdict = `Single-agent run estimates ${formatCostUsd(totalRunCost)} across ${turns} turns (${formatCostUsd(mcpTaxCost)} from ${mcpServers} MCP servers). Adding subagents multiplies that bill because each child spins up its own context window.`;
  } else if (rawInput.subagentTier === "cheaper" && stepDownSavings > 0.05) {
    verdict = `Routing ${subagents} subagents to Haiku 5.5 brings this run to ${formatCostUsd(totalRunCost)} (${fanOutMultiplier.toFixed(1)}x a single agent), saving ${formatCostUsd(stepDownSavings)} vs running every child on ${leadModel.label.split(" (")[0]}.`;
  } else {
    verdict = `Fanning out ${subagents} subagents on ${leadModel.label.split(" (")[0]} estimates ${formatCostUsd(totalRunCost)} per run (${fanOutMultiplier.toFixed(1)}x a single agent), with ${formatCostUsd(mcpTaxCost)} going solely to MCP tool schemas. A 3-hour runaway loop could burn ${formatCostUsd(runaway3hCost)}.`;
  }

  const cta: SubagentCostCta = {
    body: "Unbounded API loops have no spending ceiling overnight. Using your flat-rate Claude or ChatGPT subscription inside an isolated Linux computer caps token surprise while keeping long runs off your laptop. Hivra starts at $9.99 a month for 2 vCPU and 4 GB, not paused for inactivity.",
    href: PUBLIC_START_HREF,
    linkLabel: "Start on the $9.99 plan",
  };

  return {
    leadModel,
    subagentModel,
    leadBaseCost,
    subagentsBaseCost,
    mcpTaxCost,
    totalRunCost,
    singleAgentBaseline,
    fanOutMultiplier,
    sameTierTotal,
    stepDownSavings,
    runaway3hCost,
    verdict,
    cta,
  };
}

export function formatSubagentSummary(
  input: SubagentCostInput,
  result: SubagentCostResult,
  shareUrl: string,
): string {
  return [
    `Subagent Fan-Out Cost Estimate (${input.subagents} subagents, ${input.turnsPerAgent} turns, ${input.mcpServers} MCP servers):`,
    `Single run: ${formatCostUsd(result.totalRunCost)} (${result.fanOutMultiplier.toFixed(1)}x single agent) | MCP tax: ${formatCostUsd(result.mcpTaxCost)}`,
    `Worst-case 3h runaway loop: ${formatCostUsd(result.runaway3hCost)}`,
    result.verdict,
    shareUrl,
  ].join("\n");
}
