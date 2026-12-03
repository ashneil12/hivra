"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";

import styles from "@/app/tools/tools.module.css";
import { monthYear } from "@/lib/tools/month-year";
import {
  SUBAGENT_COST_DEFAULTS,
  SUBAGENT_COST_FACTS,
  SUBAGENT_MODELS,
  SUBAGENT_MODEL_SPECS,
  computeSubagentCost,
  formatCostUsd,
  formatSubagentSummary,
  type SubagentCostInput,
  type SubagentModelKey,
  type SubagentTierMode,
} from "@/lib/tools/subagent-cost";
import { trackToolCopy, trackToolCta, trackToolShare } from "@/lib/tools/tool-analytics";
import {
  SUBAGENT_COST_PARAM_KEYS,
  absoluteLinkFor,
  currentSearch,
  parseSubagentCostParams,
  replaceToolSearch,
  serializeSubagentCostParams,
} from "@/lib/tools/tool-params";
import CopyButton from "./CopyButton";

const SLUG = "subagent-cost-simulator";

export default function SubagentCostSimulatorTool() {
  const [input, setInput] = useState<SubagentCostInput>(SUBAGENT_COST_DEFAULTS);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    const parsed = parseSubagentCostParams(currentSearch());
    // Reading an external system (the address bar) once after hydration.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setInput(parsed);
    setHydrated(true);
  }, []);

  const shareSearch = serializeSubagentCostParams(input);

  useEffect(() => {
    if (!hydrated) return;
    replaceToolSearch(shareSearch, SUBAGENT_COST_PARAM_KEYS);
  }, [hydrated, shareSearch]);

  const result = computeSubagentCost(input);
  const maxBar = Math.max(result.sameTierTotal, result.totalRunCost, 0.01);

  const shareUrl = () =>
    typeof window === "undefined"
      ? `https://hivra.cloud/tools/${SLUG}${shareSearch ? `?${shareSearch}` : ""}`
      : absoluteLinkFor(shareSearch);

  const segments = [
    { label: "Lead agent", value: result.leadBaseCost, className: styles.segVps },
    { label: "Subagent fan-out", value: result.subagentsBaseCost, className: styles.segAccent },
    { label: "MCP schema tax", value: result.mcpTaxCost, className: styles.segSetup },
  ];

  const widthPct = Math.max(2, (result.totalRunCost / maxBar) * 100);

  return (
    <div className={styles.tool}>
      <div className={styles.inputsTwo}>
        <div>
          <label className={styles.label} htmlFor="sc-model">
            Lead agent model
          </label>
          <select
            id="sc-model"
            className={styles.field}
            value={input.model}
            onChange={(e) => setInput((prev) => ({ ...prev, model: e.target.value as SubagentModelKey }))}
          >
            {SUBAGENT_MODELS.map((key) => (
              <option key={key} value={key}>
                {SUBAGENT_MODEL_SPECS[key].label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="sc-tier">
            Subagent model routing
          </label>
          <select
            id="sc-tier"
            className={styles.field}
            value={input.subagentTier}
            onChange={(e) => setInput((prev) => ({ ...prev, subagentTier: e.target.value as SubagentTierMode }))}
          >
            <option value="same">Same model as lead agent</option>
            <option value="cheaper">Step down subagents to Haiku 5.5</option>
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="sc-subagents">
            Parallel subagents spawned (0 to 12)
          </label>
          <input
            id="sc-subagents"
            className={styles.field}
            type="number"
            min={0}
            max={12}
            step={1}
            value={input.subagents}
            onChange={(e) => setInput((prev) => ({ ...prev, subagents: Number(e.target.value) }))}
          />
        </div>

        <div>
          <label className={styles.label} htmlFor="sc-turns">
            Turns per agent (5 to 80)
          </label>
          <input
            id="sc-turns"
            className={styles.field}
            type="number"
            min={5}
            max={80}
            step={5}
            value={input.turnsPerAgent}
            onChange={(e) => setInput((prev) => ({ ...prev, turnsPerAgent: Number(e.target.value) }))}
          />
        </div>

        <div>
          <label className={styles.label} htmlFor="sc-mcp">
            Connected MCP servers (0 to 15)
          </label>
          <input
            id="sc-mcp"
            className={styles.field}
            type="number"
            min={0}
            max={15}
            step={1}
            value={input.mcpServers}
            onChange={(e) => setInput((prev) => ({ ...prev, mcpServers: Number(e.target.value) }))}
          />
          <p className={styles.hint}>Modeled at 1,200 schema tokens per server on every turn.</p>
        </div>

        <div>
          <label className={styles.label} htmlFor="sc-cache">
            Prompt cache hit rate (0% to 95%)
          </label>
          <input
            id="sc-cache"
            className={styles.field}
            type="number"
            min={0}
            max={95}
            step={5}
            value={input.cacheHitPct}
            onChange={(e) => setInput((prev) => ({ ...prev, cacheHitPct: Number(e.target.value) }))}
          />
          <p className={styles.hint}>Cached input reads priced at 10% of standard input rate.</p>
        </div>
      </div>

      <div className={styles.stats}>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Estimated single run</span>
          <span className={styles.statValue} data-testid="sc-total">
            {formatCostUsd(result.totalRunCost)}
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Subagent multiplier</span>
          <span
            className={[
              styles.statValue,
              result.fanOutMultiplier >= 4 ? styles.toneBad : result.fanOutMultiplier >= 2 ? styles.toneWarn : styles.toneGood,
            ].join(" ")}
            data-testid="sc-multiplier"
          >
            {result.fanOutMultiplier.toFixed(1)}x
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Worst-case 3h loop</span>
          <span className={[styles.statValue, styles.toneBad].join(" ")} data-testid="sc-runaway">
            {formatCostUsd(result.runaway3hCost)}
          </span>
        </div>
      </div>

      <div className={styles.panel}>
        <span className={styles.panelTitle}>Cost breakdown per run</span>
        <div className={styles.barRow}>
          <div className={styles.barHead}>
            <span>Current fan-out ({1 + input.subagents} agents total)</span>
            <strong>{formatCostUsd(result.totalRunCost)}</strong>
          </div>
          <div className={styles.bar} style={{ width: `${widthPct}%` }} aria-hidden="true">
            {segments
              .filter((s) => s.value > 0)
              .map((s) => (
                <span
                  key={s.label}
                  title={`${s.label}: ${formatCostUsd(s.value)}`}
                  className={s.className}
                  style={{ width: `${(s.value / Math.max(result.totalRunCost, 0.0001)) * 100}%` }}
                />
              ))}
          </div>
        </div>
        <div className={styles.legend2}>
          {segments.map((s) => (
            <span key={s.label}>
              <i className={[styles.swatch, s.className].filter(Boolean).join(" ")} aria-hidden="true" />
              {s.label}
            </span>
          ))}
        </div>
      </div>

      <p className={styles.verdict} data-testid="sc-verdict">
        {result.verdict}
      </p>

      <div className={styles.actionBar}>
        <span className={styles.actionBarLabel}>Share this subagent cost simulation</span>
        <div className={styles.citeActions}>
          <CopyButton
            text={shareUrl}
            label="Copy link"
            copiedLabel="Link copied"
            onCopied={() => trackToolShare(SLUG)}
          />
          <CopyButton
            text={() => formatSubagentSummary(input, result, shareUrl())}
            label="Copy summary"
            copiedLabel="Summary copied"
            onCopied={() => trackToolCopy(SLUG, "summary")}
          />
        </div>
      </div>

      <div className={styles.tableWrap} tabIndex={0} role="region" aria-label="Subagent cost line items">
        <table className={[styles.table, styles.tableStack].join(" ")} role="table">
          <thead role="rowgroup">
            <tr role="row">
              <th scope="col" role="columnheader">Cost driver</th>
              <th scope="col" role="columnheader" className={styles.num}>Per run</th>
              <th scope="col" role="columnheader">Notes</th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            <tr role="row">
              <td role="cell">Lead agent base tokens</td>
              <td role="cell" className={styles.num}>{formatCostUsd(result.leadBaseCost)}</td>
              <td role="cell">{result.leadModel.label.split(" (")[0]}</td>
            </tr>
            <tr role="row">
              <td role="cell">Subagent fan-out ({input.subagents} children)</td>
              <td role="cell" className={styles.num}>{formatCostUsd(result.subagentsBaseCost)}</td>
              <td role="cell">{result.subagentModel.label.split(" (")[0]}</td>
            </tr>
            <tr role="row">
              <td role="cell">MCP schema tax ({input.mcpServers} servers)</td>
              <td role="cell" className={styles.num}>{formatCostUsd(result.mcpTaxCost)}</td>
              <td role="cell">Injected on every turn across all agents</td>
            </tr>
            <tr role="row" className={styles.total}>
              <td role="cell">Total estimated run</td>
              <td role="cell" className={styles.num}>{formatCostUsd(result.totalRunCost)}</td>
              <td role="cell">Single-agent baseline: {formatCostUsd(result.singleAgentBaseline)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <p className={styles.note}>
        <strong className={styles.noteLead}>Model assumptions:</strong> estimates 18,000 rolling context tokens and
        1,400 output tokens per turn, plus 1,200 schema tokens per MCP server. Real costs vary with repo size and tool
        output length. Published API list prices checked as of {monthYear(SUBAGENT_COST_FACTS.lastVerified)}.
      </p>

      <div className={styles.bridge}>
        <p>{result.cta.body}</p>
        <Link
          href={result.cta.href}
          className={styles.bridgeLink}
          onClick={() => trackToolCta(SLUG, "inline", result.cta.href, input.model)}
        >
          {result.cta.linkLabel}
          <ArrowUpRight size={18} aria-hidden="true" />
        </Link>
      </div>
    </div>
  );
}
