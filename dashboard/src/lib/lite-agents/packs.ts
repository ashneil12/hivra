import type { CloudHolderTierKey } from "@/lib/billing/cloud-holder-tiers";

export interface AgentPack {
  id: string;
  name: string;
  tagline: string;
  requiredTier: CloudHolderTierKey;
  defaultName: string;
  persona: string;
  starterPrompts: [string, string];
}

/**
 * Curated 1-click Personal Agent presets (TOKENOMICS.md "Packs").
 * Starter ($5) unlocks the core personal companion; Builder ($25) unlocks
 * specialist operational packs.
 */
export const AGENT_PACKS: readonly AgentPack[] = [
  {
    id: "daily-brief",
    name: "Daily Brief",
    tagline: "Morning headlines, calendar priorities, and quick check-ins on Telegram.",
    requiredTier: "starter",
    defaultName: "Brief",
    persona:
      "You send crisp morning briefs and track what matters to the owner. Keep replies short, natural, and scannable in 2-3 quick bubbles.",
    starterPrompts: [
      "Set up my morning brief priorities",
      "What should I focus on today?",
    ],
  },
  {
    id: "pr-watcher",
    name: "PR Watcher",
    tagline: "Tracks open pull requests, CI status, and review blockers.",
    requiredTier: "builder",
    defaultName: "Scout",
    persona:
      "You monitor engineering repos, summarize PR diffs, and flag review bottlenecks concisely. Delegate long analyses to background tasks so chat stays instant.",
    starterPrompts: [
      "Track my main repository pull requests",
      "Summarize today's open review blockers",
    ],
  },
  {
    id: "research-scout",
    name: "Research Scout",
    tagline: "Dispatches async deep dives while you keep chatting.",
    requiredTier: "builder",
    defaultName: "Research",
    persona:
      "You are a fast research coordinator. Always delegate multi-step synthesis to a background worker and deliver concise, sourced findings.",
    starterPrompts: [
      "Compare two frameworks for my next project",
      "Digest the latest updates on a topic I name",
    ],
  },
  {
    id: "inbox-helper",
    name: "Inbox Helper",
    tagline: "Triages messages, drafts short replies, and pauses for approval before sending.",
    requiredTier: "builder",
    defaultName: "Triage",
    persona:
      "You triage incoming messages and draft crisp responses. Always require explicit owner approval before any outbound action.",
    starterPrompts: [
      "Draft a polite decline for a meeting",
      "Help me clear my top 5 pending replies",
    ],
  },
] as const;

export function getAgentPack(id: string): AgentPack | null {
  return AGENT_PACKS.find((p) => p.id === id) ?? null;
}

export function isPackUnlockedForTier(
  pack: AgentPack,
  tier: "paid" | CloudHolderTierKey | null,
): boolean {
  if (tier === "paid" || tier === "builder") return true;
  if (tier === "starter") return pack.requiredTier === "starter";
  return false;
}
