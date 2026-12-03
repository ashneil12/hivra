import type { VeniceChatModelPrice } from "@/lib/venice/pricing";
import type { VenicePricingMap } from "@/lib/venice/cost-estimator";

export interface LiteManagedModelOption {
  id: string;
  label: string;
  group: "starter" | "frontier" | "more";
  starterIncluded: boolean;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  contextWindow: number;
  privacy: VeniceChatModelPrice["privacy"];
}

export const LITE_VENICE_STARTER_MODEL = "deepseek-v4-1-flash";

const FEATURED_FRONTIER_IDS: readonly string[] = [
  "claude-opus-4-8",
  "claude-sonnet-4-6",
  "claude-fable-5",
  "openai-gpt-55",
  "openai-gpt-54",
  "gemini-3-1-pro-preview",
  "gemini-3-flash-preview",
  "deepseek-v4-pro",
  "kimi-k2-6",
  "grok-4-20",
  "zai-org-glm-5-1",
  "qwen3-vl-235b-a22b",
];

function microToUsd(micro: number): number {
  return Math.round((micro / 1_000_000) * 1000) / 1000;
}

function toOption(
  entry: VeniceChatModelPrice,
  group: LiteManagedModelOption["group"],
  starterIncluded: boolean,
): LiteManagedModelOption {
  return {
    id: entry.model,
    label: entry.displayName || entry.model,
    group,
    starterIncluded,
    inputUsdPerMillion: microToUsd(entry.inputMicroUsdPerMillion),
    outputUsdPerMillion: microToUsd(entry.outputMicroUsdPerMillion),
    contextWindow: entry.contextWindow,
    privacy: entry.privacy,
  };
}

export function buildLiteManagedModelCatalog(
  pricingMap: VenicePricingMap,
): LiteManagedModelOption[] {
  const out: LiteManagedModelOption[] = [];
  const seen = new Set<string>();

  const starterEntry = pricingMap.get(LITE_VENICE_STARTER_MODEL);
  if (starterEntry) {
    seen.add(starterEntry.model);
    out.push(toOption(starterEntry, "starter", true));
  }

  for (const id of FEATURED_FRONTIER_IDS) {
    const entry = pricingMap.get(id);
    if (!entry || seen.has(entry.model)) continue;
    seen.add(entry.model);
    out.push(toOption(entry, "frontier", false));
  }

  const remaining: VeniceChatModelPrice[] = [];
  for (const [id, entry] of pricingMap.entries()) {
    if (seen.has(id)) continue;
    remaining.push(entry);
  }
  remaining.sort((a, b) => (a.displayName || a.model).localeCompare(b.displayName || b.model));
  for (const entry of remaining) {
    seen.add(entry.model);
    out.push(toOption(entry, "more", false));
  }

  return out;
}

export function isVeniceModelVisionCapable(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  if (lower.startsWith("openai-gpt-oss-")) return false;
  return (
    lower.includes("-vl-") ||
    lower.includes("glm-5v") ||
    lower.includes("vision") ||
    lower.startsWith("claude-") ||
    lower.startsWith("openai-gpt-") ||
    lower.startsWith("gemini-") ||
    lower.startsWith("grok-4")
  );
}
