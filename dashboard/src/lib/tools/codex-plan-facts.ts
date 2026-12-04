// Verified OpenAI Codex plan facts, shared by the Codex pricing calculator
// (/tools/codex-pricing-calculator) and matching the verified figures in
// lib/blog/articles/codex-pricing-by-chatgpt-plan.ts.
//
// Update lastVerified only after re-reading OpenAI's own pages.

export const CODEX_PLAN_FACTS = {
  lastVerified: "2026-10-05",
  sources: {
    pricing: {
      label: "OpenAI ChatGPT and Codex pricing",
      url: "https://learn.chatgpt.com/docs/pricing",
    },
    proTiers: {
      label: "OpenAI help: About ChatGPT Pro tiers",
      url: "https://help.openai.com/en/articles/9793128-about-chatgpt-pro-tiers",
    },
    speed: {
      label: "OpenAI Codex speed modes",
      url: "https://learn.chatgpt.com/codex/agent-configuration/speed",
    },
    devday: {
      label: "OpenAI DevDay 2026 notes",
      url: "https://learn.chatgpt.com/docs/whats-new/devday-2026",
    },
  },
  plans: {
    free: {
      key: "free",
      label: "Free",
      priceLabel: "$0/mo",
      priceUsd: 0,
      surfaces: "ChatGPT desktop client only (subject to rollout)",
      speed: "Standard",
      summary: "Quick coding tasks in the ChatGPT desktop client, subject to rollout.",
    },
    go: {
      key: "go",
      label: "Go",
      priceLabel: "$8/mo",
      priceUsd: 8,
      surfaces: "ChatGPT desktop client only (subject to rollout)",
      speed: "Standard",
      summary: "Lightweight coding tasks in the ChatGPT desktop client, subject to rollout.",
    },
    plus: {
      key: "plus",
      label: "Plus",
      priceLabel: "$20/mo",
      priceUsd: 20,
      surfaces: "Web, CLI, IDE extension, iOS, Codex cloud",
      speed: "Standard or Fast",
      summary: "Full CLI, IDE, web, iOS and Codex cloud access with optional credits.",
    },
    pro100: {
      key: "pro100",
      label: "Pro 100",
      priceLabel: "$100/mo",
      priceUsd: 100,
      surfaces: "Everything in Plus, higher included usage",
      speed: "Standard or Fast",
      summary: "Higher included Codex usage than Plus, without Astra Ultrafast.",
    },
    pro200: {
      key: "pro200",
      label: "Pro 200",
      priceLabel: "$200/mo",
      priceUsd: 200,
      surfaces: "Everything in Pro 100, more included usage",
      speed: "Standard or Fast",
      summary: "More included usage than Pro 100, without Astra Ultrafast.",
    },
    pro500: {
      key: "pro500",
      label: "Pro 500",
      priceLabel: "$500/mo",
      priceUsd: 500,
      surfaces: "Highest included Pro usage plus Astra Ultrafast",
      speed: "Standard, Fast or Astra Ultrafast",
      summary: "Only Pro tier that includes Astra Ultrafast and highest included Pro usage.",
    },
    api: {
      key: "api",
      label: "API key",
      priceLabel: "Pay per token",
      priceUsd: null,
      surfaces: "CLI, SDK, IDE extension (no Codex cloud)",
      speed: "API rate limits",
      summary: "Metered per-token billing for CI, scripted codex exec, or bursty local work.",
    },
  },
} as const;

export type CodexPlanKey = keyof typeof CODEX_PLAN_FACTS.plans;
