// Pure calculation logic for /tools/mac-mini-vs-cloud-cost.
//
// Compares the total dollar cost of running a 24/7 coding agent on a home
// Apple Mac mini (hardware + electricity + optional UPS/remote access) against
// an always-on Hivra Linux computer ($9.99/mo for 2 vCPU and 4 GB, or
// $19.99/mo for 4 vCPU and 8 GB). Model usage is excluded on both sides.

import { PUBLIC_START_HREF } from "@/lib/public-start";

export const MAC_MINI_FACTS = {
  lastVerified: "2026-10-05",
  sources: [
    {
      label: "Apple Mac mini (M4) technical specifications and pricing",
      url: "https://www.apple.com/mac-mini/specs/",
    },
    {
      label: "Apple Mac mini power consumption and thermal output",
      url: "https://support.apple.com/en-us/103253",
    },
    {
      label: "US EIA Electric Power Monthly average retail electricity price",
      url: "https://www.eia.gov/electricity/monthly/epm_table_grapher.php?t=epmt_5_6_a",
    },
  ],
  defaultKwhUsd: 0.16,
  hoursPerMonth: 24 * 30.4375,
} as const;

export const MAC_MINI_MODELS = ["m4-16", "m4-24", "m4-pro", "owned"] as const;
export type MacMiniModelKey = (typeof MAC_MINI_MODELS)[number];

export const MAC_MINI_HORIZONS = [12, 24, 36] as const;
export type MacMiniHorizon = (typeof MAC_MINI_HORIZONS)[number];

export const MAC_MINI_CLOUD_TIERS = ["hivra-4gb", "hivra-8gb"] as const;
export type MacMiniCloudTierKey = (typeof MAC_MINI_CLOUD_TIERS)[number];

export interface MacMiniModelSpec {
  key: MacMiniModelKey;
  label: string;
  shortLabel: string;
  priceUsd: number;
  typicalWatts: number;
}

export const MAC_MINI_MODEL_SPECS: Record<MacMiniModelKey, MacMiniModelSpec> = {
  "m4-16": {
    key: "m4-16",
    label: "Mac mini M4 (16 GB, 256 GB): $599",
    shortLabel: "Mac mini M4 (16 GB)",
    priceUsd: 599,
    typicalWatts: 12,
  },
  "m4-24": {
    key: "m4-24",
    label: "Mac mini M4 (24 GB, 512 GB): $799",
    shortLabel: "Mac mini M4 (24 GB)",
    priceUsd: 799,
    typicalWatts: 14,
  },
  "m4-pro": {
    key: "m4-pro",
    label: "Mac mini M4 Pro (24 GB, 512 GB): $1,399",
    shortLabel: "Mac mini M4 Pro (24 GB)",
    priceUsd: 1399,
    typicalWatts: 22,
  },
  owned: {
    key: "owned",
    label: "Mac mini you already own ($0 upfront)",
    shortLabel: "Mac mini you already own",
    priceUsd: 0,
    typicalWatts: 12,
  },
};

export interface MacMiniCloudTierSpec {
  key: MacMiniCloudTierKey;
  label: string;
  shortLabel: string;
  sizeLabel: string;
  monthlyUsd: number;
}

export const MAC_MINI_CLOUD_SPECS: Record<MacMiniCloudTierKey, MacMiniCloudTierSpec> = {
  "hivra-4gb": {
    key: "hivra-4gb",
    label: "Hivra $9.99/mo (2 vCPU and 4 GB)",
    shortLabel: "Hivra $9.99 plan (2 vCPU and 4 GB)",
    sizeLabel: "2 vCPU and 4 GB",
    monthlyUsd: 9.99,
  },
  "hivra-8gb": {
    key: "hivra-8gb",
    label: "Hivra $19.99/mo (4 vCPU and 8 GB)",
    shortLabel: "Hivra $19.99 plan (4 vCPU and 8 GB)",
    sizeLabel: "4 vCPU and 8 GB",
    monthlyUsd: 19.99,
  },
};

export interface MacMiniCostInput {
  model: MacMiniModelKey;
  horizonMonths: MacMiniHorizon;
  cloudTier: MacMiniCloudTierKey;
  kwhUsd: number;
  upsUsd: number;
  remoteMonthlyUsd: number;
}

export const MAC_MINI_DEFAULTS: MacMiniCostInput = {
  model: "m4-16",
  horizonMonths: 24,
  cloudTier: "hivra-4gb",
  kwhUsd: MAC_MINI_FACTS.defaultKwhUsd,
  upsUsd: 0,
  remoteMonthlyUsd: 0,
};

export interface MacMiniCostCta {
  body: string;
  href: string | null;
  linkLabel: string | null;
}

export interface MacMiniCostResult {
  model: MacMiniModelSpec;
  cloud: MacMiniCloudTierSpec;
  horizonMonths: MacMiniHorizon;
  kwhPerMonth: number;
  electricityMonthly: number;
  electricityTotal: number;
  macUpfront: number;
  macRemoteTotal: number;
  macMonthlyOngoing: number;
  macEffectiveMonthly: number;
  macTotal: number;
  cloudTotal: number;
  diffTotal: number;
  winner: "cloud" | "mac" | "tie";
  breakEvenMonths: number | null;
  verdict: string;
  cta: MacMiniCostCta;
}

function clampNonNegative(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

export function formatUsd(value: number): string {
  if (value >= 100) return `$${Math.round(value).toLocaleString("en-US")}`;
  return Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`;
}

export function computeMacMiniCost(input: MacMiniCostInput): MacMiniCostResult {
  const model = MAC_MINI_MODEL_SPECS[input.model];
  const cloud = MAC_MINI_CLOUD_SPECS[input.cloudTier];
  const horizonMonths = input.horizonMonths;

  const kwhUsd = clampNonNegative(input.kwhUsd);
  const upsUsd = clampNonNegative(input.upsUsd);
  const remoteMonthlyUsd = clampNonNegative(input.remoteMonthlyUsd);

  const kwhPerMonth = (model.typicalWatts * MAC_MINI_FACTS.hoursPerMonth) / 1000;
  const electricityMonthly = kwhPerMonth * kwhUsd;
  const electricityTotal = electricityMonthly * horizonMonths;
  const macUpfront = model.priceUsd + upsUsd;
  const macRemoteTotal = remoteMonthlyUsd * horizonMonths;
  const macMonthlyOngoing = electricityMonthly + remoteMonthlyUsd;
  const macTotal = macUpfront + electricityTotal + macRemoteTotal;
  const macEffectiveMonthly = macTotal / horizonMonths;
  const cloudTotal = cloud.monthlyUsd * horizonMonths;
  const diffTotal = Math.abs(macTotal - cloudTotal);

  let winner: "cloud" | "mac" | "tie";
  if (Math.abs(macTotal - cloudTotal) < 0.5) {
    winner = "tie";
  } else if (cloudTotal < macTotal) {
    winner = "cloud";
  } else {
    winner = "mac";
  }

  let breakEvenMonths: number | null;
  if (macUpfront === 0) {
    breakEvenMonths = macMonthlyOngoing <= cloud.monthlyUsd ? 0 : null;
  } else if (cloud.monthlyUsd > macMonthlyOngoing) {
    breakEvenMonths = Math.ceil(macUpfront / (cloud.monthlyUsd - macMonthlyOngoing));
  } else {
    breakEvenMonths = null;
  }

  let verdict: string;
  if (winner === "mac" && input.model === "owned") {
    verdict = `If you already own the Mac mini, keeping it plugged in costs ${formatUsd(macTotal)} over ${horizonMonths} months (${formatUsd(macMonthlyOngoing)}/mo in electricity and add-ons) vs ${formatUsd(cloudTotal)} for ${cloud.shortLabel}. Keep using the hardware you already paid for unless home Wi-Fi or outages get in the way.`;
  } else if (winner === "mac") {
    const beText = breakEvenMonths !== null ? ` Break-even lands around month ${breakEvenMonths}.` : "";
    verdict = `Over ${horizonMonths} months, buying ${model.shortLabel} costs ${formatUsd(macTotal)} vs ${formatUsd(cloudTotal)} for ${cloud.shortLabel} (${formatUsd(diffTotal)} less on dollars).${beText} You also keep local macOS and resale value, while taking on home power, ISP uptime, and remote access yourself.`;
  } else if (winner === "tie") {
    verdict = `Over ${horizonMonths} months, ${model.shortLabel} (${formatUsd(macTotal)}) and ${cloud.shortLabel} (${formatUsd(cloudTotal)}) land in the same dollar ballpark. Pick the Mac mini if you need macOS or local models; pick a cloud computer if you want off-site uptime without hardware upfront.`;
  } else {
    const beText =
      breakEvenMonths !== null
        ? ` The Mac mini would not break even until month ${breakEvenMonths} (${(breakEvenMonths / 12).toFixed(1)} years).`
        : " At these monthly power and add-on rates, the Mac mini does not break even on dollars.";
    verdict = `Over ${horizonMonths} months, ${cloud.shortLabel} (not paused for inactivity) costs ${formatUsd(cloudTotal)} vs ${formatUsd(macTotal)} for ${model.shortLabel}, saving ${formatUsd(diffTotal)}.${beText}`;
  }

  const cta = ctaForMacMiniResult(input, winner, cloud);

  return {
    model,
    cloud,
    horizonMonths,
    kwhPerMonth,
    electricityMonthly,
    electricityTotal,
    macUpfront,
    macRemoteTotal,
    macMonthlyOngoing,
    macEffectiveMonthly,
    macTotal,
    cloudTotal,
    diffTotal,
    winner,
    breakEvenMonths,
    verdict,
    cta,
  };
}

function ctaForMacMiniResult(
  input: MacMiniCostInput,
  winner: "cloud" | "mac" | "tie",
  cloud: MacMiniCloudTierSpec,
): MacMiniCostCta {
  if (winner === "mac") {
    return {
      body: "A Mac mini is the right call if you already own it, need macOS apps like Xcode or iMessage, or run local models. Hivra runs Linux computers only, not macOS. If you later want an off-site Linux computer that stays reachable when home internet drops, Hivra starts at $9.99 a month for 2 vCPU and 4 GB, not paused for inactivity.",
      href: PUBLIC_START_HREF,
      linkLabel: "See Hivra Linux plans",
    };
  }
  const href = input.cloudTier === "hivra-8gb" ? "/pricing" : PUBLIC_START_HREF;
  const linkLabel =
    input.cloudTier === "hivra-8gb" ? "Compare Hivra plans" : "Start on the $9.99 plan";
  return {
    body: `If your agent runs in a Linux terminal and you do not need macOS, a cloud computer avoids the upfront hardware outlay and keeps running when home internet or power drops. Hivra's ${cloud.shortLabel} is ${formatUsd(cloud.monthlyUsd)} a month for ${cloud.sizeLabel}, not paused for inactivity. Model usage is separate on both sides.`,
    href,
    linkLabel,
  };
}

export function formatMacMiniSummary(
  input: MacMiniCostInput,
  result: MacMiniCostResult,
  shareUrl: string,
): string {
  const be =
    result.breakEvenMonths === null
      ? "Does not break even"
      : result.breakEvenMonths === 0
        ? "Immediate (already owned)"
        : `Month ${result.breakEvenMonths}`;
  return [
    `Mac mini vs Cloud Agent Cost (${input.horizonMonths} months):`,
    `${result.model.shortLabel}: ${formatUsd(result.macTotal)} total (${formatUsd(result.macEffectiveMonthly)}/mo effective)`,
    `${result.cloud.shortLabel} (${result.cloud.sizeLabel}): ${formatUsd(result.cloudTotal)} total`,
    `Break-even: ${be}`,
    result.verdict,
    shareUrl,
  ].join("\n");
}
