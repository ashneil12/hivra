import { ENTRY_PLAN_PRICE, ENTRY_PLAN_SIZE } from "@/lib/blog/plan-facts";
import { CODEX_PLAN_FACTS, type CodexPlanKey } from "./codex-plan-facts";

export const CODEX_SURFACES = ["desktop-only", "cli-and-ide", "cloud-and-cli", "ci-scripted"] as const;
export type CodexSurface = (typeof CODEX_SURFACES)[number];

export const CODEX_CADENCES = ["light", "steady", "heavy"] as const;
export type CodexCadence = (typeof CODEX_CADENCES)[number];

export const CODEX_PLUS_STOPS = ["unknown", "never", "sometimes", "most-days"] as const;
export type CodexPlusStop = (typeof CODEX_PLUS_STOPS)[number];

export const CODEX_SPEEDS = ["standard", "fast", "ultrafast"] as const;
export type CodexSpeed = (typeof CODEX_SPEEDS)[number];

export interface CodexPlanInput {
  surface: CodexSurface;
  cadence: CodexCadence;
  plusStops: CodexPlusStop;
  speed: CodexSpeed;
}

export const CODEX_PLAN_DEFAULTS: CodexPlanInput = {
  surface: "cli-and-ide",
  cadence: "steady",
  plusStops: "unknown",
  speed: "standard",
};

export const CODEX_SURFACE_OPTIONS: readonly { value: CodexSurface; label: string }[] = [
  { value: "desktop-only", label: "ChatGPT desktop client only for quick tasks" },
  { value: "cli-and-ide", label: "Codex CLI and IDE extension" },
  { value: "cloud-and-cli", label: "Codex cloud (web/PRs) plus CLI" },
  { value: "ci-scripted", label: "CI pipelines or scripted codex exec" },
];

export const CODEX_CADENCE_OPTIONS: readonly { value: CodexCadence; label: string }[] = [
  { value: "light", label: "Light (a few short sessions a week)" },
  { value: "steady", label: "Steady (daily focused sessions)" },
  { value: "heavy", label: "Heavy (long multi-hour agent runs most days)" },
];

export const CODEX_PLUS_STOP_OPTIONS: readonly { value: CodexPlusStop; label: string }[] = [
  { value: "unknown", label: "Haven't hit Plus limits yet / not on Plus" },
  { value: "never", label: "Plus never stops me" },
  { value: "sometimes", label: "Plus stops me a couple of times a week" },
  { value: "most-days", label: "Plus stops me most days or every long run" },
];

export const CODEX_SPEED_OPTIONS: readonly { value: CodexSpeed; label: string }[] = [
  { value: "standard", label: "Standard speed is fine" },
  { value: "fast", label: "Fast mode when I need quicker turns" },
  { value: "ultrafast", label: "Astra Ultrafast (fastest Pro tier)" },
];

export type CodexFit = "recommended" | "fits" | "tight" | "missing";

export const CODEX_FIT_LABELS: Record<CodexFit, string> = {
  recommended: "Best fit",
  fits: "Covers you",
  tight: "May hit limits",
  missing: "Missing feature",
};

export interface CodexPlanRow {
  key: CodexPlanKey;
  label: string;
  priceLabel: string;
  surfaces: string;
  speed: string;
  fit: CodexFit;
  note: string;
}

export interface CodexPlanCta {
  tone: "soft" | "bridge";
  body: string;
  linkLabel?: string;
  href?: string;
}

export interface CodexPlanResult {
  recommended: CodexPlanKey;
  recommendedLabel: string;
  recommendedPrice: string;
  verdict: string;
  caveat: string;
  rows: CodexPlanRow[];
  cta: CodexPlanCta;
}

function chooseRecommended(input: CodexPlanInput): { key: CodexPlanKey; verdict: string } {
  if (input.surface === "ci-scripted") {
    return {
      key: "api",
      verdict:
        "Use an OpenAI API key. Pay-per-token billing fits CI jobs, scripted codex exec runs and bursty automation cleanly, without tying pipelines to a personal ChatGPT seat. API keys do not include Codex cloud.",
    };
  }

  if (input.speed === "ultrafast") {
    return {
      key: "pro500",
      verdict:
        "Pro 500 at $500/month is the only Pro tier that includes Astra Ultrafast. If you can live with Standard or Fast speed, Pro 100 ($100/month) or Pro 200 ($200/month) avoids paying for Ultrafast.",
    };
  }

  if (input.surface === "desktop-only" && input.cadence === "light" && input.speed === "standard") {
    return {
      key: "free",
      verdict:
        "Start on Free ($0) or Go ($8/month). OpenAI lists quick and lightweight coding tasks in the ChatGPT desktop client on both tiers, subject to rollout. Upgrade to Plus ($20/month) only when you want the CLI, IDE extension or Codex cloud.",
    };
  }

  if (input.plusStops === "most-days") {
    if (input.cadence === "heavy") {
      return {
        key: "pro200",
        verdict:
          "Pro 200 at $200/month fits heavy daily runs when Plus stops you most days. Start on Pro 100 ($100/month) if you want to test whether the first Pro step clears your bottleneck before paying $200/month.",
      };
    }
    return {
      key: "pro100",
      verdict:
        "Pro 100 at $100/month is the sensible step up when Plus stops you most days and you do not need Astra Ultrafast. Move to Pro 200 only if Pro 100 still interrupts your week.",
    };
  }

  if (input.plusStops === "sometimes") {
    return {
      key: "pro100",
      verdict:
        "Pro 100 at $100/month removes routine Plus interruptions, or stay on Plus ($20/month) and buy optional ChatGPT credits for the occasional spike week.",
    };
  }

  if (input.cadence === "heavy" && input.plusStops === "unknown") {
    return {
      key: "pro100",
      verdict:
        "Start on Plus ($20/month) to measure your real sessions, or jump to Pro 100 ($100/month) if you already know you run multi-hour Codex sessions every day. OpenAI does not publish fixed message counts per Pro tier.",
    };
  }

  return {
    key: "plus",
    verdict:
      "Plus at $20/month is the right starting point. It includes Codex on the web, CLI, IDE extension, iOS and Codex cloud, with optional ChatGPT credits if a busy week runs over.",
  };
}

function fitForPlan(planKey: CodexPlanKey, input: CodexPlanInput, recommended: CodexPlanKey): { fit: CodexFit; note: string } {
  if (planKey === recommended) {
    return { fit: "recommended", note: CODEX_PLAN_FACTS.plans[planKey].summary };
  }

  const needsCliOrCloud = input.surface === "cli-and-ide" || input.surface === "cloud-and-cli";
  const needsCloud = input.surface === "cloud-and-cli";
  const needsUltrafast = input.speed === "ultrafast";

  switch (planKey) {
    case "free":
    case "go":
      if (input.surface === "ci-scripted" || needsCliOrCloud || input.speed !== "standard") {
        return { fit: "missing", note: "ChatGPT desktop client only at Standard speed; no CLI, IDE extension or Codex cloud." };
      }
      return { fit: "fits", note: CODEX_PLAN_FACTS.plans[planKey].summary };

    case "plus":
      if (input.surface === "ci-scripted") {
        return { fit: "missing", note: "Personal ChatGPT seat, not metered API billing for CI." };
      }
      if (needsUltrafast) {
        return { fit: "missing", note: "Does not include Astra Ultrafast." };
      }
      if (input.plusStops === "most-days" || input.plusStops === "sometimes" || input.cadence === "heavy") {
        return { fit: "tight", note: "Includes CLI and Codex cloud, but heavy runs hit five-hour and weekly limits." };
      }
      return { fit: "fits", note: CODEX_PLAN_FACTS.plans.plus.summary };

    case "pro100":
      if (input.surface === "ci-scripted") {
        return { fit: "missing", note: "Personal ChatGPT seat; use an API key for CI pipelines." };
      }
      if (needsUltrafast) {
        return { fit: "missing", note: "Higher usage than Plus, but Astra Ultrafast is Pro 500 only." };
      }
      if (input.plusStops === "most-days" && input.cadence === "heavy") {
        return { fit: "tight", note: "First Pro step above Plus; may still feel tight on all-day runs." };
      }
      return { fit: "fits", note: CODEX_PLAN_FACTS.plans.pro100.summary };

    case "pro200":
      if (input.surface === "ci-scripted") {
        return { fit: "missing", note: "Personal ChatGPT seat; use an API key for CI pipelines." };
      }
      if (needsUltrafast) {
        return { fit: "missing", note: "More usage than Pro 100, but Astra Ultrafast is Pro 500 only." };
      }
      return { fit: "fits", note: CODEX_PLAN_FACTS.plans.pro200.summary };

    case "pro500":
      if (input.surface === "ci-scripted") {
        return { fit: "missing", note: "Personal ChatGPT seat; use an API key for CI pipelines." };
      }
      return { fit: "fits", note: CODEX_PLAN_FACTS.plans.pro500.summary };

    case "api":
      if (needsCloud) {
        return { fit: "missing", note: "Covers CLI, SDK and IDE, but API key access has no Codex cloud features." };
      }
      return { fit: "fits", note: CODEX_PLAN_FACTS.plans.api.summary };
  }
}

export function ctaForCodexResult(input: CodexPlanInput, recommended: CodexPlanKey): CodexPlanCta {
  if (input.surface === "desktop-only" && input.cadence === "light") {
    return {
      tone: "soft",
      body:
        "For light desktop tasks, your own laptop is enough. You do not need a separate server unless you start leaving long Codex CLI runs going while you step away.",
    };
  }

  if (input.surface === "cloud-and-cli" && recommended === "plus" && input.cadence === "light") {
    return {
      tone: "soft",
      body:
        "Your Codex limits follow your OpenAI account, not the host. For tidy GitHub tasks, OpenAI's Codex cloud is already included in Plus with no second server bill. If you need a shell that stays up with your own tools and files, Hivra runs Codex on a computer of its own.",
      linkLabel: "Run Codex on Hivra",
      href: "/sign-up?agentType=codex",
    };
  }

  return {
    tone: "bridge",
    body: `Your Codex limits come from OpenAI and never change by host. If you want Codex CLI to keep working after you close your laptop, run it inside tmux in a Hivra computer's Terminal tab with your own ChatGPT sign-in or API key. Plans start at ${ENTRY_PLAN_PRICE} a month for ${ENTRY_PLAN_SIZE}, and paid plans are not paused for inactivity.`,
    linkLabel: "Run Codex on Hivra",
    href: "/sign-up?agentType=codex",
  };
}

export function computeCodexPlanResult(input: CodexPlanInput): CodexPlanResult {
  const { key: recommended, verdict } = chooseRecommended(input);
  const plan = CODEX_PLAN_FACTS.plans[recommended];
  const order: CodexPlanKey[] = ["free", "go", "plus", "pro100", "pro200", "pro500", "api"];
  const rows: CodexPlanRow[] = order.map((key) => {
    const p = CODEX_PLAN_FACTS.plans[key];
    const { fit, note } = fitForPlan(key, input, recommended);
    return {
      key,
      label: p.label,
      priceLabel: p.priceLabel,
      surfaces: p.surfaces,
      speed: p.speed,
      fit,
      note,
    };
  });

  return {
    recommended,
    recommendedLabel: plan.label,
    recommendedPrice: plan.priceLabel,
    verdict,
    caveat:
      "OpenAI does not publish fixed message counts or exact Pro-to-Plus multipliers on its Pro tiers help page, so this tool compares published features, speed tiers and your own limit experience.",
    rows,
    cta: ctaForCodexResult(input, recommended),
  };
}

export function formatCodexSummary(input: CodexPlanInput, result: CodexPlanResult, shareUrl: string): string {
  return [
    `Codex plan pick: ${result.recommendedLabel} (${result.recommendedPrice})`,
    `Setup: ${input.surface}, ${input.cadence} cadence, speed ${input.speed}`,
    result.verdict,
    shareUrl,
  ].join("\n");
}
