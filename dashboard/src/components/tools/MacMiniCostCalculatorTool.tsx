"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";

import styles from "@/app/tools/tools.module.css";
import {
  MAC_MINI_CLOUD_SPECS,
  MAC_MINI_CLOUD_TIERS,
  MAC_MINI_DEFAULTS,
  MAC_MINI_FACTS,
  MAC_MINI_HORIZONS,
  MAC_MINI_MODELS,
  MAC_MINI_MODEL_SPECS,
  computeMacMiniCost,
  formatMacMiniSummary,
  formatUsd,
  type MacMiniCloudTierKey,
  type MacMiniCostInput,
  type MacMiniHorizon,
  type MacMiniModelKey,
} from "@/lib/tools/mac-mini-cost";
import { monthYear } from "@/lib/tools/month-year";
import { trackToolCopy, trackToolCta, trackToolShare } from "@/lib/tools/tool-analytics";
import {
  MAC_MINI_PARAM_KEYS,
  absoluteLinkFor,
  currentSearch,
  parseMacMiniParams,
  replaceToolSearch,
  serializeMacMiniParams,
} from "@/lib/tools/tool-params";
import CopyButton from "./CopyButton";

const SLUG = "mac-mini-vs-cloud-cost";

interface BarSegment {
  label: string;
  value: number;
  className: string | undefined;
}

function StackedBar({
  title,
  total,
  segments,
  maxTotal,
}: {
  title: string;
  total: number;
  segments: BarSegment[];
  maxTotal: number;
}) {
  const widthPct = maxTotal > 0 ? (total / maxTotal) * 100 : 0;
  return (
    <div className={styles.barRow}>
      <div className={styles.barHead}>
        <span>{title}</span>
        <strong>{formatUsd(total)}</strong>
      </div>
      <div className={styles.bar} style={{ width: `${Math.max(widthPct, 1)}%` }} aria-hidden="true">
        {segments
          .filter((s) => s.value > 0)
          .map((s) => (
            <span
              key={s.label}
              title={`${s.label}: ${formatUsd(s.value)}`}
              className={s.className}
              style={{ width: `${(s.value / total) * 100}%` }}
            />
          ))}
      </div>
    </div>
  );
}

export default function MacMiniCostCalculatorTool() {
  const [input, setInput] = useState<MacMiniCostInput>(MAC_MINI_DEFAULTS);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    const parsed = parseMacMiniParams(currentSearch());
    // Reading an external system (the address bar) once after hydration.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setInput(parsed);
    setHydrated(true);
  }, []);

  const shareSearch = serializeMacMiniParams(input);

  useEffect(() => {
    if (!hydrated) return;
    replaceToolSearch(shareSearch, MAC_MINI_PARAM_KEYS);
  }, [hydrated, shareSearch]);

  const result = computeMacMiniCost(input);
  const maxTotal = Math.max(result.macTotal, result.cloudTotal, 1);

  const shareUrl = () =>
    typeof window === "undefined"
      ? `https://hivra.cloud/tools/${SLUG}${shareSearch ? `?${shareSearch}` : ""}`
      : absoluteLinkFor(shareSearch);

  const macSegments: BarSegment[] = [
    { label: "Hardware + UPS", value: result.macUpfront, className: styles.segSetup },
    { label: "Electricity", value: result.electricityTotal, className: styles.segVps },
    { label: "Remote add-ons", value: result.macRemoteTotal, className: styles.segExtras },
  ];

  const breakEvenLabel =
    result.breakEvenMonths === null
      ? "Never"
      : result.breakEvenMonths === 0
        ? "Month 1"
        : `${result.breakEvenMonths} mo`;

  const breakdownRows = [
    {
      item: "Mac mini hardware + UPS",
      total: result.macUpfront,
      note:
        input.upsUsd > 0
          ? `${result.model.shortLabel} (${formatUsd(result.model.priceUsd)}) + UPS (${formatUsd(input.upsUsd)})`
          : `${result.model.shortLabel} upfront`,
    },
    {
      item: `Electricity (${input.horizonMonths} mo)`,
      total: result.electricityTotal,
      note: `${result.model.typicalWatts} W avg (${result.kwhPerMonth.toFixed(1)} kWh/mo at $${input.kwhUsd.toFixed(2)}/kWh)`,
    },
    {
      item: `Remote access / add-ons (${input.horizonMonths} mo)`,
      total: result.macRemoteTotal,
      note: input.remoteMonthlyUsd > 0 ? `${formatUsd(input.remoteMonthlyUsd)}/mo` : "none added",
    },
  ];

  return (
    <div className={styles.tool}>
      <div className={styles.inputsTwo}>
        <div>
          <label className={styles.label} htmlFor="mm-model">
            Mac mini configuration
          </label>
          <select
            id="mm-model"
            className={styles.field}
            value={input.model}
            onChange={(e) => setInput((prev) => ({ ...prev, model: e.target.value as MacMiniModelKey }))}
          >
            {MAC_MINI_MODELS.map((key) => (
              <option key={key} value={key}>
                {MAC_MINI_MODEL_SPECS[key].label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="mm-cloud">
            Cloud computer tier
          </label>
          <select
            id="mm-cloud"
            className={styles.field}
            value={input.cloudTier}
            onChange={(e) => setInput((prev) => ({ ...prev, cloudTier: e.target.value as MacMiniCloudTierKey }))}
          >
            {MAC_MINI_CLOUD_TIERS.map((key) => (
              <option key={key} value={key}>
                {MAC_MINI_CLOUD_SPECS[key].label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="mm-horizon">
            Time horizon
          </label>
          <select
            id="mm-horizon"
            className={styles.field}
            value={input.horizonMonths}
            onChange={(e) =>
              setInput((prev) => ({ ...prev, horizonMonths: Number(e.target.value) as MacMiniHorizon }))
            }
          >
            {MAC_MINI_HORIZONS.map((months) => (
              <option key={months} value={months}>
                {months} months ({months / 12} {months === 12 ? "year" : "years"})
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="mm-kwh">
            Electricity rate (USD per kWh)
          </label>
          <input
            id="mm-kwh"
            className={styles.field}
            type="number"
            min={0}
            max={1.5}
            step={0.01}
            value={input.kwhUsd}
            onChange={(e) => setInput((prev) => ({ ...prev, kwhUsd: Number(e.target.value) }))}
          />
          <p className={styles.hint}>US average is $0.16/kWh. Edit for your utility bill.</p>
        </div>
      </div>

      <div className={styles.inputsTwo}>
        <div>
          <label className={styles.label} htmlFor="mm-ups">
            Optional UPS battery backup (one-time USD)
          </label>
          <input
            id="mm-ups"
            className={styles.field}
            type="number"
            min={0}
            max={1000}
            step={10}
            value={input.upsUsd}
            onChange={(e) => setInput((prev) => ({ ...prev, upsUsd: Number(e.target.value) }))}
          />
          <p className={styles.hint}>Leave at $0 if you plug straight into the wall.</p>
        </div>

        <div>
          <label className={styles.label} htmlFor="mm-remote">
            Optional remote access / static IP (USD/mo)
          </label>
          <input
            id="mm-remote"
            className={styles.field}
            type="number"
            min={0}
            max={200}
            step={1}
            value={input.remoteMonthlyUsd}
            onChange={(e) => setInput((prev) => ({ ...prev, remoteMonthlyUsd: Number(e.target.value) }))}
          />
          <p className={styles.hint}>Leave at $0 if you use free Tailscale or LAN-only access.</p>
        </div>
      </div>

      <div className={styles.stats}>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Mac mini ({input.horizonMonths} mo)</span>
          <span
            className={[styles.statValue, result.winner === "mac" ? styles.toneGood : null].filter(Boolean).join(" ")}
            data-testid="mm-mac-total"
          >
            {formatUsd(result.macTotal)}
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>{result.cloud.shortLabel} ({input.horizonMonths} mo)</span>
          <span
            className={[styles.statValue, result.winner === "cloud" ? styles.toneGood : null].filter(Boolean).join(" ")}
            data-testid="mm-cloud-total"
          >
            {formatUsd(result.cloudTotal)}
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Hardware break-even</span>
          <span className={styles.statValue} data-testid="mm-breakeven">
            {breakEvenLabel}
          </span>
        </div>
      </div>

      <div className={styles.panel}>
        <span className={styles.panelTitle}>{input.horizonMonths}-month total cost</span>
        <StackedBar
          title={`${result.model.shortLabel} at home`}
          total={result.macTotal}
          segments={macSegments}
          maxTotal={maxTotal}
        />
        <StackedBar
          title={`${result.cloud.shortLabel} at ${formatUsd(result.cloud.monthlyUsd)}/mo`}
          total={result.cloudTotal}
          segments={[{ label: "Hivra monthly plan", value: result.cloudTotal, className: styles.segAccent }]}
          maxTotal={maxTotal}
        />
        <div className={styles.legend2}>
          {macSegments.map((s) => (
            <span key={s.label}>
              <i className={[styles.swatch, s.className].filter(Boolean).join(" ")} aria-hidden="true" />
              {s.label}
            </span>
          ))}
          <span>
            <i className={[styles.swatch, styles.segAccent].filter(Boolean).join(" ")} aria-hidden="true" />
            Hivra monthly plan
          </span>
        </div>
      </div>

      <p className={styles.verdict} data-testid="mm-verdict">
        {result.verdict}
      </p>

      <div className={styles.actionBar}>
        <span className={styles.actionBarLabel}>Share this Mac mini vs cloud comparison</span>
        <div className={styles.citeActions}>
          <CopyButton
            text={shareUrl}
            label="Copy link"
            copiedLabel="Link copied"
            onCopied={() => trackToolShare(SLUG)}
          />
          <CopyButton
            text={() => formatMacMiniSummary(input, result, shareUrl())}
            label="Copy summary"
            copiedLabel="Summary copied"
            onCopied={() => trackToolCopy(SLUG, "summary")}
          />
        </div>
      </div>

      <div className={styles.tableWrap} tabIndex={0} role="region" aria-label="Mac mini vs cloud cost breakdown">
        <table className={[styles.table, styles.tableStack].join(" ")} role="table">
          <thead role="rowgroup">
            <tr role="row">
              <th scope="col" role="columnheader">Line item</th>
              <th scope="col" role="columnheader" className={styles.num}>{input.horizonMonths}-mo total</th>
              <th scope="col" role="columnheader">Notes</th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {breakdownRows.map((row) => (
              <tr key={row.item} role="row">
                <td role="cell">{row.item}</td>
                <td role="cell" className={styles.num}>{formatUsd(row.total)}</td>
                <td role="cell">{row.note}</td>
              </tr>
            ))}
            <tr role="row" className={styles.total}>
              <td role="cell">Mac mini total</td>
              <td role="cell" className={styles.num}>{formatUsd(result.macTotal)}</td>
              <td role="cell">{formatUsd(result.macEffectiveMonthly)}/mo effective</td>
            </tr>
            <tr role="row" className={styles.hivra}>
              <td role="cell">{result.cloud.shortLabel}</td>
              <td role="cell" className={styles.num}>{formatUsd(result.cloudTotal)}</td>
              <td role="cell">{formatUsd(result.cloud.monthlyUsd)}/mo ({result.cloud.sizeLabel})</td>
            </tr>
          </tbody>
        </table>
      </div>

      <p className={styles.note}>
        <strong className={styles.noteLead}>Assumptions:</strong> compares a home Apple Mac mini running 24/7 against
        one Hivra Linux computer. Model subscriptions and API bills are excluded on both sides. Resale value of the
        Mac mini is not subtracted; if you plan to sell the machine later, its net cost drops. Apple list prices and
        US EIA electricity rate as of {monthYear(MAC_MINI_FACTS.lastVerified)}.
      </p>

      <div className={styles.bridge}>
        <p>{result.cta.body}</p>
        {result.cta.href && result.cta.linkLabel && (
          <Link
            href={result.cta.href}
            className={styles.bridgeLink}
            onClick={() => trackToolCta(SLUG, "inline", result.cta.href!, result.winner)}
          >
            {result.cta.linkLabel}
            <ArrowUpRight size={18} aria-hidden="true" />
          </Link>
        )}
      </div>
    </div>
  );
}
