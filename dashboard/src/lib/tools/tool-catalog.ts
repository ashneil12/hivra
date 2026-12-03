// Free-tools catalog: copy and structured-data source for the public /tools
// pages. Ported from the retired private site and corrected on 2026-09-24.
//
// Pure data (no React) so the pages, the sitemap and the tests can all import
// it. Hivra product facts here trace back to code: the $9.99 checkout plan is
// 2 vCPU and 4 GB (lib/subscription/plans.ts), paid plans are not paused for
// inactivity, and Claude Code and Codex run on your own login
// (lib/hivra/agent-catalog.ts). What keeps running after the laptop closes is
// stated only as lib/blog/runtime-facts.ts allows: tmux in the computer's
// Terminal tab, or Telegram on Claude Code. Plans are described by price and size, never by
// plan name, because the public ladder and checkout still use different names.
//
// External facts (Anthropic plan prices and limits, API rates, VPS prices) live
// in ONE const table per tool, with a lastVerified date that the page renders.
// The Claude plan facts are in lib/tools/claude-plan-facts.ts, shared with the
// plan calculator and the blog post it backs, and were read on 2026-09-30. Every
// other figure in this file was checked against the vendor's own page on
// 2026-09-24.
//
// Copy rules (CI-tested in __tests__/tool-catalog.test.ts): no em dashes or en
// dashes, no trial or card claims, no unmeasured speed claims, short sentences,
// real numbers, honest tradeoffs including when DIY wins.

import { MONEY_BACK_GUARANTEE, PLAN_DISPLAY, formatPlanSize } from "@/lib/blog/plan-facts";
import { CLI_RUN_LIFETIME } from "@/lib/blog/runtime-facts";
import { PUBLIC_START_HREF } from "@/lib/public-start";
import { apiCostPerActiveHour, formatUsd } from "./claude-plan-calc";
import { AGENTS_MD_FACTS } from "./agents-md-generator";
import { PREFLIGHT_FACTS } from "./agent-preflight";
import { CLAUDE_PLAN_FACTS, usd } from "./claude-plan-facts";
import { CODEX_PLAN_FACTS } from "./codex-plan-facts";
import { HEADLESS_DAEMON_FACTS } from "./headless-daemon";
import { KEEP_AWAKE_FACTS } from "./keep-awake";
import { MAC_MINI_FACTS } from "./mac-mini-cost";
import { PERMISSIONS_FACTS } from "./permissions-check";
import { PROMPT_CACHE_FACTS } from "./prompt-cache-audit";
import { SUBAGENT_COST_FACTS } from "./subagent-cost";
import { TMUX_FACTS, TMUX_KEYS_NOTE } from "./tmux-sheet";
import { WEBHOOK_DEBUGGER_FACTS } from "./webhook-debugger";
import { monthYear } from "@/lib/tools/month-year";
import { isAgentToolsEnabled } from "./agent-tools-flag";
import { AGENT_TOOL_ENTRIES } from "./agent-tools/entries";

export type ToolComponentKey =
  | "plan-calculator"
  | "agent-survival-check"
  | "hosting-cost-calculator"
  | "limit-reset-calculator"
  | "keep-mac-awake"
  | "tmux-cheat-sheet"
  | "codex-pricing-calculator"
  | "claude-code-permissions-check"
  | "mac-mini-vs-cloud-cost"
  | "agents-md-generator"
  | "headless-agent-daemon-builder"
  | "subagent-cost-simulator"
  | "prompt-cache-auditor"
  | "agent-webhook-debugger"
  | "agent-preflight"
  | "agent-picker"
  | "agent-running-cost"
  | "agent-model-finder"
  | "agent-job-library"
  | "bot-connect-wizard"
  | "agent-security-check"
  | "soul-md-builder";

export interface ToolFaq {
  q: string;
  a: string;
}

export interface ToolRelatedLink {
  href: string;
  label: string;
}

/** A page the method or an example rests on. Rendered as an https link. */
export interface ToolSource {
  label: string;
  url: string;
}

export interface ToolMethodParagraph {
  text: string;
  sources?: ToolSource[];
}

/**
 * The page-level method section, rendered on the server under the tool: what
 * the answer rests on, each source linked, and the date the facts were last
 * checked against them (ISO, YYYY-MM-DD).
 */
export interface ToolMethod {
  heading: string;
  lastVerified: string;
  paragraphs: ToolMethodParagraph[];
}

/** A worked example: stated inputs, the exact output and what it means. */
export interface ToolExample {
  title: string;
  inputs: string;
  /** What the tool prints for those inputs. A test holds it equal to the builder's output. */
  command: string;
  result: string;
}

/**
 * The words above a tool, from the copy overhaul (2026-10-20). Inline marks
 * (**bold**, *italic*, `code`) are read by lib/tools/markup.ts.
 */
export interface ToolIntro {
  /** The first paragraph, set large under the H1. */
  lede: string;
  /** The paragraphs that follow, in a reading column. */
  body: string[];
  /** A closing paragraph set apart as a callout: a caveat, or how to read the keys. */
  note?: string;
}

export interface ToolEntry {
  slug: string;
  name: string;
  h1: string;
  /** One line for the card on /tools. It is not shown on the tool's own page. */
  subhead: string;
  /** Page title before the root " | Hivra" suffix. At most 55 characters. */
  metaTitle: string;
  /**
   * The finished browser title, brand included, exactly as the copy gives it. Pages use it
   * as an absolute title, so the root layout does not add " | Hivra" a second time. It is
   * also the Open Graph and Twitter title.
   */
  browserTitle: string;
  /** 120 to 155 characters. */
  metaDescription: string;
  /** What is said above the tool. */
  intro: ToolIntro;
  /** At least 4 real questions from the keyword cluster. */
  faqs: ToolFaq[];
  /**
   * Commands, keys and flags quoted in the answers, as exact phrases. The page sets them in code; the
   * answers themselves stay plain text, which is what the structured data carries. Each phrase must
   * occur in an answer (the catalog test checks it).
   */
  faqCode?: readonly string[];
  /** Site links beyond the other tools, which the page adds on its own. */
  relatedLinks: ToolRelatedLink[];
  componentKey: ToolComponentKey;
  primaryKeyword: string;
  /** Vendors the page discusses, named in its non-affiliation line. */
  vendors: string[];
  /** Optional page-level method section (server-rendered under the tool). */
  method?: ToolMethod;
  /** Optional worked examples, rendered with the method. */
  examples?: ToolExample[];
}

export const TOOLS_HUB = {
  path: "/tools",
  /** Page title before the root " | Hivra" suffix. */
  metaTitle: "Free Tools for Running AI Agents",
  /** The finished browser title, brand included (see ToolEntry.browserTitle). */
  browserTitle: "Free Tools for Running AI Agents | Hivra",
  metaDescription:
    "Free tools for people who run AI agents: keep-awake commands, a tmux cheat sheet, Claude plan and limit calculators, a survival check and hosting costs.",
  eyebrow: "Free. No signup.",
  h1: "Free tools for people building with AI agents",
  /** Two paragraphs under the H1, set in two columns. Inline marks as in ToolIntro. */
  intro: [
    "Running an agent often means solving problems that have little to do with AI. Your laptop sleeps halfway through a task. Your Claude usage limit arrives sooner than expected. A cheap server turns into a maintenance chore. Or you simply forget which tmux command gets you back into yesterday's session.",
    "We built these free tools to make those decisions easier. They are practical, independent checks you can use without creating an account. Each calculator tells you what it assumes, and each command builder tells you what it *cannot* fix. Sometimes the sensible answer is to keep using the machine you already have. That is fine by us.",
  ],
  directoryHeading: "Pick the problem you are trying to solve",
  vendors: ["Anthropic", "OpenAI"],
} as const;

/**
 * The calls to action on every tools page. primaryHref is the public start
 * link (sign-up, then Launch). claudeCodeHref is for buttons that promise
 * Claude Code: it opens Launch on Claude Code, and equals agentDeployHref for
 * the claude-code entry in lib/hivra/agent-seo-catalog (the catalog test pins
 * the two together).
 */
export const TOOLS_CTA = {
  primaryHref: PUBLIC_START_HREF,
  claudeCodeHref: `${PUBLIC_START_HREF}?agentType=claude-code`,
  /** For buttons that promise Codex; equals agentDeployHref for the codex entry (the catalog test pins it). */
  codexHref: `${PUBLIC_START_HREF}?agentType=codex`,
  /** A button that names the $9.99 plan carries that plan into checkout. */
  entryPlanHref: "/get-started?plan=operator",
  secondaryHref: "/pricing",
} as const;

/**
 * The closing block under every tools page, the same words on all seven (copy overhaul,
 * 2026-10-20). The price and size come from lib/blog/plan-facts, the stays-on sentence is the
 * approved one, the AI-usage sentences are the owner's, and the guarantee is the shared
 * phrase, linked to the terms. The copy's own wording said the agent "keeps running" and
 * named the plan only as "(2 vCPU, 4 GB)"; both are rewritten to the repo's wording. The
 * offer sentence now says the computer stays on after you leave your desk (owner's
 * wording, 2026-10-21), a claim about the computer, not about a run. The AI-usage sentence is
 * the owner's approved one and stays word for word; the sentence after it says the one case where its
 * "or pay with Hivra credits" does not hold, because every page here can end in a Run Claude Code on
 * Hivra button and Claude Code takes only the owner's own sign-in (lib/launch/model-access.ts).
 */
export const TOOLS_CLOSING = {
  offer: `If you want the computer to stay on after you leave your desk, Hivra offers a managed computer starting at ${formatPlanSize("entry")}.`,
  staysOn: `A paid ${PLAN_DISPLAY.entry} computer stays on and is not paused for inactivity.`,
  aiUsage:
    "The plan does not include AI usage. Bring your own account or key where the agent supports it, or pay with Hivra credits.",
  claudeCodeSignIn: "Claude Code can use your own Anthropic sign-in or Hivra credits.",
  guaranteeLead: "There is a",
  guarantee: MONEY_BACK_GUARANTEE,
  guaranteeHref: "/terms",
} as const;

// The Claude Code plan calculator. Its figures are the shared Claude plan facts
// (claude-plan-facts.ts, read 2026-09-30), so the page copy, the calculator and
// the blog post it backs cannot disagree. Anything Anthropic does not publish is
// labelled an estimate here, with the assumption stated.
const PLAN_FACTS = CLAUDE_PLAN_FACTS;
const PLAN_SOURCES = PLAN_FACTS.sources;
const PRO = PLAN_FACTS.plans.pro;
const MAX5 = PLAN_FACTS.plans.max5x;
const MAX20 = PLAN_FACTS.plans.max20x;
const API = PLAN_FACTS.api;
const ANTHROPIC_COST = PLAN_FACTS.anthropicCost;
const LIMIT_CHANGES = PLAN_FACTS.limitChanges;
const PLAN_DAY = usd(ANTHROPIC_COST.perActiveDayUsd);
/** What the estimate gives for a normal three-hour day on each model, beside Anthropic's average. */
const NORMAL_SONNET_DAY = formatUsd(apiCostPerActiveHour("sonnet", false) * 3);
const NORMAL_OPUS_DAY = formatUsd(apiCostPerActiveHour("opus", false) * 3);
/** Haiku 5.5's two price tiers, as one phrase: "$0.10 and $0.50 for prompts up to 100,000 tokens, $0.50 and $2.50 above that". */
const HAIKU_PRICES = `${usd(API.haiku.input)} and ${usd(API.haiku.output)} for prompts up to ${API.haiku.longPrompt.overTokens.toLocaleString("en-US")} tokens, ${usd(API.haiku.longPrompt.input)} and ${usd(API.haiku.longPrompt.output)} above that`;

/**
 * Hetzner's cost-optimised page says the number of available servers in that range is limited, and its CX23
 * row showed as not available when the audit read it on 2026-10-20. The wording claims only what Hetzner says.
 * Shown under the calculator's CX23 preset and in the hosting FAQ answer, so both read the same.
 */
export const HETZNER_LIMITED_NOTE =
  "Hetzner says the number of servers in this range is limited, so you may not be able to order one when you look.";

const PLAN_CALCULATOR_ENTRY: ToolEntry = {
  slug: "claude-code-plan-calculator",
  name: "Claude Code Plan Calculator",
  h1: "Which Claude Code plan makes sense for your work?",
  subhead:
    "Tell it how much you code with Claude and where Pro's limit stops you today. It names the cheapest plan that fits and prices the same usage at API rates.",
  metaTitle: "Claude Code Plan Calculator: Pro vs Max",
  browserTitle: "Claude Code Plan Calculator: Pro vs Max | Hivra",
  // Built from the plan facts like the rest of the page, so a price change cannot
  // leave the title, og tags and WebApplication JSON-LD description stale.
  metaDescription: `Estimate your Claude Code usage and see which Anthropic plan fits: Pro at ${usd(PRO.priceUsd)}, Max 5x at ${usd(MAX5.priceUsd)}, or Max 20x at ${usd(MAX20.priceUsd)} a month. With an API cost comparison.`,
  intro: {
    lede: "If you use Claude Code every day, it is tempting to move straight from Pro to the most expensive Max plan. But paying for more headroom only makes sense if the allowance is the thing slowing you down.",
    body: [
      "Tell the calculator how often you work, which models you use and, most importantly, roughly when Pro stops you during a five-hour session. It will compare Pro, Max 5x and Max 20x using the published session multipliers, then show an indicative API cost for the same workload.",
    ],
    note: "There is an important limit to the result: Anthropic does not publish a universal message or token allowance that makes the exact fit predictable. The plan verdicts are estimates based on your own experience, not promises that you will stay under a particular limit. Weekly limits are a separate problem and are not given a made-up multiplier.",
  },
  // Tool questions only. Plan and price questions (what Max is, whether Pro is
  // enough, what API billing costs, what to do at a limit) belong to the post this
  // page links to, so the two FAQPage blocks do not repeat each other.
  faqs: [
    {
      q: "How does the calculator rate each plan?",
      a: `It takes the hours into a five-hour window where Pro stops you and multiplies them by the plan's published multiple (1, 5 or 20). Then it compares that with the hours you work in your busiest five-hour window. "Fits with headroom" means that window uses 60% of the capacity or less. "Tight" means up to 100%, and "Would hit limits" means more. The multiples come from Anthropic and the 60% line is ours. The rest is arithmetic, and the ratings promise nothing.`,
    },
    {
      q: "Why does the calculator never rate the weekly limit?",
      a: `As of ${monthYear(PLAN_FACTS.lastVerified)}, no Anthropic page states a weekly multiple for Max 5x or Max 20x, so any weekly rating would be made up. If Pro's weekly limit is what stops you, tell the calculator. It adds a note that the ratings cover your five-hour windows only, and sends you to /usage after your first full week on a Max plan.`,
    },
    {
      q: "Why does it ask where Pro stops me?",
      a: `Anthropic doesn't publish how many hours or messages Pro covers, so there's no published baseline. Your own reading is the one real number in the calculation, and the published multiples scale it up to Max. Until you pick one, the plans show as not rated and only the API estimate appears. Use a reading from after ${LIMIT_CHANGES.fiveHourRaised}, when Anthropic raised five-hour limits. An older one is out of date.`,
    },
    {
      q: "Where does the dollar estimate come from, and how far should I trust it?",
      a: `It's your active hours times a cost per hour at API list price. Don't read it as a plan price or a quote. The cost per hour uses Anthropic's published rates and its published ${ANTHROPIC_COST.inputToOutputRatio} input tokens per output token. Two assumptions are ours: about ${Math.round(PLAN_FACTS.estimate.outputMPerHour.normal * 1000)}K output tokens in a normal hour (${Math.round(PLAN_FACTS.estimate.outputMPerHour.heavy * 1000)}K in a heavy one) and ${Math.round(PLAN_FACTS.estimate.cacheReadShare * 100)}% of input read from the prompt cache. Anthropic publishes neither. A normal three-hour day comes to about ${NORMAL_SONNET_DAY} on ${API.sonnet.label} and ${NORMAL_OPUS_DAY} on ${API.opus.label}, either side of Anthropic's ${PLAN_DAY} enterprise average. Take it as a rough guide. It isn't a forecast for you.`,
    },
    {
      q: "Why does the model mix start at 100% Opus?",
      a: `${PLAN_FACTS.defaultModel.label} has been Claude Code's default model on Pro and Max since ${PLAN_FACTS.defaultModel.since}, so anyone who never runs /model is on Opus. If you switch, move the slider toward ${API.sonnet.label}. At list price it costs ${usd(API.sonnet.input)} against ${usd(API.opus.input)} per million input tokens and ${usd(API.sonnet.output)} against ${usd(API.opus.output)} per million output tokens. The calculator leaves the Fable models out.`,
    },
    {
      q: "What does the calculator leave out?",
      a: "It doesn't model Team and Enterprise seats, usage credits, fast mode, the Fable models or Haiku, or anything Anthropic hasn't published. What it covers is the three individual plans and API list price. For what each plan includes, what to do at a limit and when API billing is cheaper, read the plan pricing post linked below.",
    },
    {
      q: "Does the calculator replace /usage in Claude Code?",
      a: "No. /usage shows your real plan usage and when it resets. Settings, then Usage, on your Claude account shows the session and weekly limits. The calculator estimates before you pay, from your own reading of where Pro stops you. Once you're on a plan, trust /usage over any estimate.",
    },
  ],
  relatedLinks: [
    { href: "/blog/claude-max-vs-pro-for-claude-code", label: "Claude Code pricing: Pro vs Max, and when API billing is cheaper" },
    { href: "/tools/codex-pricing-calculator", label: "Compare OpenAI Codex plans and pricing" },
    { href: "/agents/claude-code", label: "Run Claude Code on Hivra" },
    { href: "/pricing", label: "Hivra pricing" },
  ],
  componentKey: "plan-calculator",
  primaryKeyword: "claude code plan calculator",
  vendors: ["Anthropic"],
  method: {
    heading: "Where these numbers come from",
    lastVerified: PLAN_FACTS.lastVerified,
    paragraphs: [
      {
        text: `Pro is ${usd(PRO.priceUsd)} a month billed monthly, or ${usd(PRO.annualMonthlyUsd)} a month on the annual plan (${usd(PRO.annualUpfrontUsd)} billed up front). Max 5x is ${usd(MAX5.priceUsd)} a month and Max 20x is ${usd(MAX20.priceUsd)}, both billed monthly only. Prices exclude tax, and Anthropic says prices and plans are subject to change at its discretion. Claude Code is included in Pro and Max.`,
        sources: [PLAN_SOURCES.pricing, PLAN_SOURCES.maxPlan, PLAN_SOURCES.proPlan],
      },
      {
        text: `Anthropic states the Max multiples per five-hour session: Max 5x is five times Pro's per-session usage allowance, and Max 20x is twenty times. No Anthropic page states a weekly multiple, a token or message count, or the size of Pro's allowance, so the calculator prints none. To rate a plan, it takes the hours into a window where Pro stops you, multiplies them by 1, 5 or 20, and compares the result with the hours you work in your busiest five-hour window. Headroom means 60% of that capacity or less, tight means up to 100%, and over means more. The scaling is our arithmetic on the published multiples, and Anthropic doesn't promise it. The weekly limit is never rated.`,
        sources: [PLAN_SOURCES.maxPlan, PLAN_SOURCES.pricing],
      },
      {
        text: `Anthropic changes Claude Code's limits often. Five-hour limits doubled on ${LIMIT_CHANGES.fiveHourDoubled} and rose again on ${LIMIT_CHANGES.fiveHourRaised}. Weekly limits ran 50% higher from ${LIMIT_CHANGES.weeklyPromotionStart} to ${LIMIT_CHANGES.weeklyPromotionEnd}, and since ${LIMIT_CHANGES.weeklyChanged} they've been 25% higher than before that promotion. Anthropic didn't publish how big the ${LIMIT_CHANGES.fiveHourRaised} increase was in hours or tokens. Any reading of where Pro stops you taken before ${LIMIT_CHANGES.fiveHourRaised} is out of date, which is why the calculator asks for a recent one.`,
        sources: [PLAN_SOURCES.spacex, PLAN_SOURCES.weeklyPromotion, PLAN_SOURCES.opus55],
      },
      {
        text: `The dollar figure is an estimate at API list price. Don't read it as what a plan costs, or as a quote. Per million tokens, ${API.opus.label} is ${usd(API.opus.input)} input, ${usd(API.opus.output)} output, ${usd(API.opus.cacheRead)} cache read and ${usd(API.opus.cacheWrite5m)} for a five-minute cache write. ${API.sonnet.label} is ${usd(API.sonnet.input)}, ${usd(API.sonnet.output)}, ${usd(API.sonnet.cacheRead)} and ${usd(API.sonnet.cacheWrite5m)}. Anthropic reports that Claude Code reads ${ANTHROPIC_COST.inputToOutputRatio} input tokens for every output token, and that cache reads make up most of the cost. So the estimate counts ${ANTHROPIC_COST.inputToOutputRatio} times the output tokens as input, prices ${Math.round(PLAN_FACTS.estimate.cacheReadShare * 100)}% of that as cache reads and the rest as cache writes. That split is Hivra's assumption, and so are the ${Math.round(PLAN_FACTS.estimate.outputMPerHour.normal * 1000)}K output tokens in a normal hour and ${Math.round(PLAN_FACTS.estimate.outputMPerHour.heavy * 1000)}K in a heavy one. Anthropic publishes none of them.`,
        sources: [PLAN_SOURCES.apiPricing, PLAN_SOURCES.sessionsBlog],
      },
      {
        text: `Anthropic's docs give a way to check those assumptions. They put API-billed Claude Code at about ${PLAN_DAY} per developer per active day, and ${usd(ANTHROPIC_COST.perMonthLowUsd)} to ${usd(ANTHROPIC_COST.perMonthHighUsd)} per developer per month across enterprise deployments. For 90% of users, costs stay below ${usd(ANTHROPIC_COST.p90PerActiveDayUsd)} per active day. With our assumptions, a normal three-hour day comes to about ${NORMAL_SONNET_DAY} on ${API.sonnet.label} and ${NORMAL_OPUS_DAY} on ${API.opus.label}, either side of that average, and a heavy three-hour day on ${API.opus.label} lands above the ${usd(ANTHROPIC_COST.p90PerActiveDayUsd)} line. The second figure on the page is the ${PLAN_DAY} enterprise average times your active days. It's an average, and it can't predict your own cost.`,
        sources: [PLAN_SOURCES.costs],
      },
      {
        text: `${PLAN_FACTS.defaultModel.label} has been Claude Code's default model on Pro, Max, Team and Enterprise since ${PLAN_FACTS.defaultModel.since}, so the model mix starts at 100% Opus. ${API.fable.label} (${usd(API.fable.input)} input, ${usd(API.fable.output)} output) is never the default. Max includes it up to 50% of weekly limits and Pro uses usage credits for it, so the calculator leaves it out. It also leaves out ${API.haiku.label} (${HAIKU_PRICES}), fast mode (available through usage credits only), Team and Enterprise seats, and usage credits themselves.`,
        sources: [PLAN_SOURCES.modelConfig, PLAN_SOURCES.fable, PLAN_SOURCES.fastMode, PLAN_SOURCES.apiPricing],
      },
      {
        text: `How this was checked: every value on this page was read from the Anthropic pages linked above in ${monthYear(PLAN_FACTS.lastVerified)}, then checked against them a second time. The API rates were checked against Anthropic's pricing table again in ${monthYear(PLAN_FACTS.apiRatesRead)}. Anthropic changes plans often, so the month matters. Your inputs stay in your browser.`,
      },
    ],
  },
  examples: [
    {
      title: "A typical week",
      inputs: `5 days a week, 3 hours a day, 100% ${API.opus.label}, normal use, Pro stops you about 2 hours in, weekly limit not hit`,
      command: [
        "Pro      $20/mo   Would hit limits",
        "Max 5x   $100/mo  Fits with headroom",
        "Max 20x  $200/mo  Fits with headroom",
        "API list price, estimated: $376/mo",
      ].join("\n"),
      result:
        "Pro stops you two hours into a three-hour day. Five times two hours covers the window, so Max 5x is the cheapest plan that fits. The same work at API list price comes to an estimated $376 a month, well above Max 5x's $100.",
    },
    {
      title: "Light use, where the API can win",
      inputs: `1 day a week, 1 hour a day, 100% ${API.sonnet.label}, normal use, Pro never stops you, weekly limit not hit`,
      command: [
        "Pro      $20/mo   Fits with headroom",
        "Max 5x   $100/mo  Fits with headroom",
        "Max 20x  $200/mo  Fits with headroom",
        "API list price, estimated: $12.55/mo",
      ].join("\n"),
      result:
        "Pro covers you. But one hour a week is light enough that the estimate at API list price, $12.55 a month, comes out under Pro's $20. That's the one kind of schedule where paying per token can be cheaper, and it leans on the assumptions above.",
    },
    {
      title: "Long days and a weekly stop",
      inputs: `4 days a week, 6 hours a day, 50% ${API.opus.label}, normal use, Pro stops you about 1 hour in, Pro's weekly limit stops you`,
      command: [
        "Pro      $20/mo   Would hit limits",
        "Max 5x   $100/mo  Tight",
        "Max 20x  $200/mo  Fits with headroom",
        "API list price, estimated: $452/mo",
      ].join("\n"),
      result:
        "Five times one hour is five hours against a five-hour window, so Max 5x is rated tight and Max 20x has headroom. The weekly stop on Pro is a separate limit, and the calculator can't rate it because Anthropic publishes no weekly multiple for Max. The verdict says so.",
    },
    {
      title: "Pro stops you almost at once",
      inputs: `5 days a week, 5 hours a day, 100% ${API.opus.label}, normal use, Pro stops you about 30 minutes in, weekly limit not hit`,
      command: [
        "Pro      $20/mo   Would hit limits",
        "Max 5x   $100/mo  Would hit limits",
        "Max 20x  $200/mo  Fits with headroom",
        "API list price, estimated: $627/mo",
      ].join("\n"),
      result:
        "Five times thirty minutes is about two and a half hours. That falls short of a five-hour window, so only Max 20x clears it. At API list price the same work comes to an estimated $627 a month, above Max 20x's $200.",
    },
  ],
};

const BASE_TOOL_ENTRIES: ToolEntry[] = [
  PLAN_CALCULATOR_ENTRY,
  {
    slug: "agent-survival-check",
    name: "Agent Survival Check",
    h1: "Will your agent still be running tomorrow morning?",
    subhead:
      "Answer a few questions about your setup. Find out whether Claude Code keeps working when you close the lid, and what to fix if it doesn't.",
    metaTitle: "Keep Claude Code Running 24/7: Agent Survival Check",
    browserTitle: "Keep Claude Code Running 24/7: Agent Survival Check | Hivra",
    metaDescription:
      "Answer a few questions about your setup and find out if Claude Code keeps running when you close your laptop. Covers sleep, SSH drops, tmux and reboots.",
    intro: {
      lede: "A long-running agent is only as reliable as the computer and terminal session underneath it. Claude Code can be midway through a job when your laptop sleeps, your SSH connection drops or the server restarts. Having the right model does not help when its process has stopped.",
      body: [
        "Use this check to describe where your agent runs, how you keep its session alive and what happens when something fails. You will get a practical risk assessment and an ordered list of fixes. It is not a live health monitor, and its score is not a prediction of uptime. If an ordinary VPS with tmux and a restart service solves your problem, we will tell you that rather than pretending you need managed hosting.",
      ],
    },
    faqs: [
      {
        q: "Why does Claude Code stop when I close my laptop?",
        a: "Sleep suspends every process on the machine, including your terminal and the agent inside it. On wake, network connections may have dropped and long running tool calls may have timed out. If the agent ran over SSH, the disconnect usually kills the remote session too unless it was inside tmux or screen.",
      },
      {
        q: "Does tmux keep Claude Code running?",
        a: "On an always-on machine, yes. tmux detaches the session from your terminal, so closing the SSH connection doesn't kill the agent. It does nothing for a laptop that goes to sleep, because the whole machine suspends, tmux included.",
      },
      {
        q: "Can I just stop my laptop from sleeping?",
        a: "Partly. On macOS, caffeinate blocks sleep while it runs. It blocks full system sleep only on AC power, and closing a MacBook lid still sleeps it unless you've set up closed-display mode with an external display. On Linux you can tell logind to ignore the lid. You pay in battery, heat and a machine you can't close or carry. Reboots, updates and network changes still kill the run.",
      },
      {
        q: "How do I keep an AI agent running overnight?",
        a: "Run it on a machine that stays on. That can be a desktop you leave running, a VPS with tmux, or a managed computer. Hivra runs Claude Code on a cloud computer with your own Anthropic sign-in (subject to the provider's terms). The $9.99 a month plan gives it 2 vCPU and 4 GB, and paid plans aren't paused for inactivity. Start the run inside tmux in the computer's Terminal tab, or send it from Telegram, and it keeps going with your laptop closed.",
      },
      {
        q: "Is a VPS with tmux enough?",
        a: "Often yes. A $5 VPS plus tmux keeps the process alive around the clock. You handle the install, the updates and the restart when something crashes. Checking in from a phone means SSH. Managed hosting is the same idea with the ops handled, plus a chat and a web terminal in the browser.",
      },
    ],
    relatedLinks: [
      { href: "/tools/claude-code-permissions-check", label: "Check permissions and sandbox risk" },
      { href: "/agents/claude-code", label: "Run Claude Code on Hivra" },
      { href: "/agents/codex", label: "Run Codex on Hivra" },
      { href: "/pricing", label: "Hivra pricing" },
    ],
    componentKey: "agent-survival-check",
    primaryKeyword: "keep claude code running 24/7",
    vendors: ["Anthropic", "OpenAI"],
    method: {
      heading: "How the survival score works",
      lastVerified: "2026-09-24",
      paragraphs: [
        {
          text: "The score starts at 100 and subtracts a fixed weight for each structural failure mode in your answers: lid-close suspend (-35), SSH disconnect without a multiplexer (-25), no crash auto-restart (-15), reboot without autostart (-15), low RAM without swap (-15), flaky network (-15) and no way to check in (-8).",
          sources: [
            KEEP_AWAKE_FACTS.sources.caffeinate,
            KEEP_AWAKE_FACTS.sources.systemdInhibit,
            TMUX_FACTS.sources.manual,
          ],
        },
        {
          text: "The severity weights and rough weekly interruption estimates are Hivra's judgment from common failure reports, not a measured uptime forecast for your machine. You can edit the interruption count, restore minutes and hourly rate inline to match your own setup.",
        },
        {
          text: "Every failure mode prints its free fix first. A Linux VPS with tmux and a systemd service clears the structural checks and scores 100 without managed hosting.",
          sources: [KEEP_AWAKE_FACTS.sources.logindConf],
        },
        {
          text: "On a managed computer, the tool still flags runs that are not inside tmux or Telegram so you know what keeps a long job open after you close the laptop. Your answers stay in your browser.",
        },
      ],
    },
    examples: [
      {
        title: "Default MacBook, lid closed overnight",
        inputs: "Laptop, no multiplexer, sleeps on lid close, no restart, wifi, no check-in",
        command: "Score: 26/100 (Does not survive tonight). Top mode: Lid close suspends the machine (-35 pts)",
        result:
          "Closing the lid suspends every local process. The tool gives caffeinate -is for open-lid runs and notes that overnight closed-lid work needs an always-on machine.",
      },
      {
        title: "VPS with tmux, but no restart unit",
        inputs: "VPS, tmux, SSH keepalive, no auto-restart, auto reboots, 4 GB RAM, wired, phone SSH",
        command: "Score: 70/100 (Survives, with weak spots). Top modes: A crash is permanent (-15 pts), Reboot comes back empty (-15 pts)",
        result:
          "tmux protects against SSH drops, but a crash or unattended kernel reboot leaves the agent stopped until you log back in. Adding the systemd unit clears both.",
      },
      {
        title: "VPS with tmux and systemd",
        inputs: "VPS, tmux, SSH keepalive, systemd restart, manual reboots, 8 GB RAM, wired, phone SSH",
        command: "Score: 100/100 (Survives the night). No structural failure modes found.",
        result:
          "Your DIY server already covers sleep, disconnects and restarts. The tool tells you to keep it rather than paying for managed hosting.",
      },
    ],
  },
  {
    slug: "ai-agent-hosting-cost-calculator",
    name: "AI Agent Hosting Cost Calculator",
    h1: "What does it really cost to keep an AI agent running?",
    subhead:
      "Compare what running an agent 24/7 costs on a VPS you manage and on a managed computer. Your time is part of the bill.",
    metaTitle: "AI Agent Hosting Cost Calculator: VPS vs Managed",
    browserTitle: "AI Agent Hosting Cost Calculator: VPS vs Managed | Hivra",
    metaDescription:
      "Work out what running an AI agent 24/7 costs on a VPS you manage versus a managed computer. It counts your time as well as the server bill.",
    intro: {
      lede: "A five-dollar server sounds hard to beat. It often is, particularly if you are comfortable maintaining Linux and already have a machine online. But the invoice from your hosting provider is not always the whole cost. Installation, updates, backups, troubleshooting and the odd late-night restart take time too.",
      body: [
        "This calculator lets you compare a VPS you manage with a managed Hivra computer over twelve months. You choose the server, put a value on your time and decide whether backups and other extras belong in the comparison. You can also set your time cost to zero. The result should help you decide, not simply point you towards Hivra.",
      ],
      note: "The model bill is separate in both cases. Neither a VPS nor Hivra's hosting plan includes unlimited Claude, Codex or API inference. We also do not quietly bundle backups into Hivra's entry-level price when they are not included.",
    },
    faqs: [
      {
        q: "How much does it cost to run an AI agent 24/7?",
        a: "A small VPS lists at about $5 to $12 a month before tax. Hardware you already own costs mostly electricity, roughly $1 to $10 a month depending on the machine. A managed computer on Hivra is $9.99 a month for 2 vCPU and 4 GB. Model usage bills separately on all three.",
      },
      {
        q: "What is the cheapest way to run an AI agent?",
        a: "Hardware you already own, if it can stay on. An old laptop or a mini PC costs only electricity. A small VPS is next at about $5 a month. The tradeoff is your time: the install, updates, restarts, and some way to reach the agent from your phone.",
      },
      {
        q: "Why not just run the agent on my laptop?",
        a: "It stops when the laptop does. Sleep, reboots, and moving between networks all kill a long run. A laptop works for sessions you sit through. For overnight or scheduled work you need a machine that stays on.",
      },
      {
        q: "How does Hivra compare to a VPS of the same size?",
        a: `Hetzner's CX23 has the same 2 vCPU and 4 GB. It lists at $6.49 a month in Germany and Finland, plus $0.60 for its IPv4 address, before tax. ${HETZNER_LIMITED_NOTE} DigitalOcean and Vultr list 2 vCPU and 4 GB at $24 and $20 a month. Hivra is $9.99 a month and installs and runs the agent for you.`,
      },
      {
        q: "Does managed hosting include the model costs?",
        a: "No. The plan does not include AI usage. Bring your own account or key where the agent supports it, or pay with Hivra credits. If you sign in with your own Claude or ChatGPT account, that is subject to the provider's terms. Hivra charges for the computer: $9.99 a month for 2 vCPU and 4 GB, or $19.99 a month for 4 vCPU and 8 GB.",
      },
      {
        q: "When does self-hosting win?",
        a: "When your time is cheap to you or the ops are the fun part. If you already run a home server, adding an agent costs almost nothing. If you value evenings more than root access, managed hosting usually comes out ahead once you price your hours at anything real.",
      },
    ],
    relatedLinks: [
      { href: "/pricing", label: "Hivra pricing" },
      { href: "/agents/claude-code", label: "Run Claude Code on Hivra" },
      { href: "/agents/codex", label: "Run Codex on Hivra" },
    ],
    componentKey: "hosting-cost-calculator",
    primaryKeyword: "ai agent hosting cost",
    vendors: ["Anthropic", "OpenAI", "Hetzner", "DigitalOcean", "Vultr", "AWS"],
    method: {
      heading: "How the 12-month cost is calculated",
      lastVerified: "2026-09-24",
      paragraphs: [
        {
          text: "DIY 12-month cost equals twelve months of the selected VPS list price (with public IPv4, before tax), plus optional backups (+20% of the VPS price) and extras, plus one-time setup hours and twelve months of maintenance and incident hours multiplied by your hourly rate.",
          sources: [
            { label: "Hetzner Cloud billing FAQ", url: "https://docs.hetzner.com/cloud/billing/faq/" },
            { label: "DigitalOcean Droplet rates", url: "https://www.digitalocean.com/pricing/droplets" },
            { label: "AWS Lightsail rates", url: "https://aws.amazon.com/lightsail/pricing/" },
          ],
        },
        {
          text: "The managed side is Hivra's $9.99 a month plan for 2 vCPU and 4 GB ($119.88 over 12 monthly payments), and paid plans are not paused for inactivity.",
        },
        {
          text: "Backups start off on the DIY side because Hivra's $9.99 a month plan for 2 vCPU and 4 GB does not include backups. Model usage is excluded on both sides because you pay for inference separately.",
        },
        {
          text: "Tick 'My time is free' to compare raw server bills at $0 an hour. When a small VPS is cheaper at your numbers, the verdict tells you to rent the VPS. Everything stays in your browser.",
        },
      ],
    },
    examples: [
      {
        title: "Hetzner CX23 with time priced at $50/hour",
        inputs: "Hetzner CX23 ($7.09/mo), $50/hr, 3h setup, 2h/mo maintenance, 1h/mo incidents, backups off",
        command: "DIY 12-month total: $2,035 ($170/mo) | Hivra ($9.99/mo for 2 vCPU and 4 GB): $120/year",
        result:
          "Your hours account for $1,950 of the $2,035 DIY total. Managed hosting comes out ahead once you put a real hourly rate on setup and upkeep.",
      },
      {
        title: "Hetzner CX23 with time counted at $0",
        inputs: "Hetzner CX23 ($7.09/mo), time is free, backups off",
        command: "DIY 12-month total: $85.08 ($7.09/mo) | Hivra ($9.99/mo for 2 vCPU and 4 GB): $120/year",
        result:
          "On raw dollars, DIY saves $34.80 over 12 months. If you enjoy running Linux and count your time at zero, rent the VPS.",
      },
      {
        title: "DigitalOcean 4 GB with time counted at $0",
        inputs: "DigitalOcean Basic 2 vCPU / 4 GB ($24/mo), time is free, backups off",
        command: "DIY 12-month total: $288 ($24/mo) | Hivra ($9.99/mo for 2 vCPU and 4 GB): $120/year",
        result:
          "Even at $0 an hour, a $24/mo 4 GB droplet costs more than twice Hivra's $9.99 a month plan for 2 vCPU and 4 GB.",
      },
    ],
  },
  {
    slug: "claude-code-limit-reset-calculator",
    name: "Claude Code Limit Reset Calculator",
    h1: "When will Claude Code let you work again?",
    subhead:
      "Enter the time you sent the first prompt of this session. See the minute the five-hour window should close, and why the weekly limit is a different clock.",
    metaTitle: "When Does Claude Code Usage Limit Reset? Calculator",
    browserTitle: "When Does Claude Code Usage Limit Reset? Calculator | Hivra",
    metaDescription:
      "Enter your first prompt time and see when your Claude Code five-hour window reopens. Plus why waiting five hours never clears the weekly limit.",
    intro: {
      lede: "A Claude Code limit can arrive in the middle of an otherwise productive session. You remember when you started, but not necessarily when the window ends, and the message about weekly usage can look deceptively similar.",
      body: [
        "Put in the time of your first message and this calculator will show a *possible* end to your five-hour session window on your own clock. If you know your weekly reset, you can add that separately. The important distinction is that waiting five hours does not clear a weekly allowance.",
      ],
      note: "Anthropic's own usage screen and the reset time in Claude Code remain authoritative. This tool estimates timing from an explicitly stated first-message assumption; it cannot see your account or grant additional usage.",
    },
    faqs: [
      {
        q: "When does the Claude Code usage limit reset?",
        a: "Five hours after your session started, whatever the clock says. Anthropic describes a rolling five-hour session window and doesn't document what opens it. The widely reported behaviour, and the one this calculator assumes, is that your first message opens it: send it at 10:20 and the window closes at 15:20. Claude Code's limit message and the /usage command show the exact reset time.",
      },
      {
        q: "Why does my Claude Code limit reset at a different time each day?",
        a: "Because the window follows your own usage. On the first message model, a 9am start resets at 2pm and a 1pm start resets at 6pm. There's no fixed daily reset time, so a calculator beats guessing.",
      },
      {
        q: "I waited 5 hours and I'm still limited. What happened?",
        a: "You probably hit a weekly limit. Weekly limits sit on top of the five-hour window and reset at a fixed time each week, assigned to your account, so waiting out a session doesn't restore them. It can also be a model limit, such as the Opus limit, and then switching models with /model keeps you working. Claude Code's message names the limit you hit.",
      },
      {
        q: "Does using Claude on the web use up my Claude Code limit?",
        a: "Yes. Claude on the web, desktop and mobile and Claude Code all draw from the same pool. A heavy chat session in the browser leaves less for Claude Code inside the same window.",
      },
      {
        q: "Does running Claude Code on a server give me more usage?",
        a: "No. The limits follow your Anthropic account, so a cloud computer gets exactly the same quota as your laptop. What changes is whether the window gets used. Claude Code can pick a task back up on its own after a reset, but only while the session stays open. If your laptop sleeps through the reset for more than about 30 minutes, it waits for you to press Enter.",
      },
      {
        q: "How do I see how much quota I have left?",
        a: "Run /usage inside Claude Code, or open Settings, then Usage, on your Claude account. Both show what's left in the current session and against the weekly limit, with reset times. Anthropic doesn't publish exact prompt or token caps per plan, so those readouts are more reliable than any published number.",
      },
    ],
    relatedLinks: [
      { href: "/agents/claude-code", label: "Run Claude Code on Hivra" },
      { href: "/pricing", label: "Hivra pricing" },
    ],
    componentKey: "limit-reset-calculator",
    primaryKeyword: "when does claude code usage limit reset",
    vendors: ["Anthropic"],
    method: {
      heading: "How the reset clock is estimated",
      lastVerified: "2026-09-24",
      paragraphs: [
        {
          text: "Anthropic describes Claude's session allowance as a rolling five-hour window shared across Claude on the web, desktop, mobile and Claude Code.",
          sources: [PLAN_SOURCES.pricing, PLAN_SOURCES.proPlan],
        },
        {
          text: "Anthropic does not document what exact event opens the window. This calculator uses the widely reported first-message model, adding 5 hours to your first prompt time on your own local clock.",
        },
        {
          text: "Weekly limits are a separate cap assigned to your account that resets at a fixed weekly time. Waiting out a five-hour window never clears a weekly stop.",
          sources: [PLAN_SOURCES.spacex],
        },
        {
          text: "Trust /usage inside Claude Code and your Claude account's Usage screen over any estimate. All clock arithmetic and .ics calendar generation run locally in your browser.",
        },
      ],
    },
    examples: [
      {
        title: "Morning session starting at 09:00",
        inputs: "First prompt at 09:00, local clock",
        command: "Window closes at 14:00 (2:00 pm same day). Next windows: 14:00 to 19:00, then 19:00 to 00:00.",
        result:
          "Five hours from 09:00 lands at 14:00. Downloading the .ics reminder puts the reset on your calendar without leaving your browser.",
      },
      {
        title: "Late evening session crossing midnight",
        inputs: "First prompt at 21:30, local clock",
        command: "Window closes at 02:30 (2:30 am next day).",
        result:
          "The five-hour window wraps past midnight rather than resetting at 00:00. Leaving the session open inside tmux on an always-on computer keeps it ready when the window reopens.",
      },
      {
        title: "Still limited after five hours",
        inputs: "Five-hour window closed, weekly reset set to Monday 09:00",
        command: "Session window closed, weekly limit resets Monday at 09:00.",
        result:
          "If Claude Code still reports a limit after five hours, you hit the weekly limit or a model-specific cap. Run /usage to confirm which clock applies.",
      },
    ],
  },
  {
    slug: "keep-mac-awake",
    name: "Keep Mac Awake Command Builder",
    h1: "Keep your Mac awake while an agent works",
    subhead:
      "Pick macOS or Linux, how long, power and lid. You get the exact command, how to check it's working, and a list of what it won't cover.",
    metaTitle: "Caffeinate Mac: Keep Your Mac Awake, Command Builder",
    browserTitle: "Caffeinate Mac: Keep Your Mac Awake, Command Builder | Hivra",
    metaDescription:
      "Build the exact caffeinate command to keep a Mac awake while Claude Code or Codex runs, with the Linux version and a list of what it can't cover.",
    intro: {
      lede: "If you are running Claude Code, Codex or another CLI agent locally, your Mac going to sleep can interrupt the job. macOS already includes a small tool called `caffeinate` that can help, and in many cases it is all you need.",
      body: [
        "Choose your operating system, whether you are plugged in, what you want to run and how long you need it awake. The builder will give you a command you can copy, a way to check it and an explanation of its limits.",
      ],
      note: "The crucial catch: keeping a computer awake is not the same as keeping an agent reliable. It will not prevent reboots, recover from a failed tool call or guarantee that a MacBook stays running with its lid closed. This page tells you where those boundaries are instead of promising an overnight run it cannot deliver.",
    },
    faqs: [
      {
        q: "How do I use caffeinate on Mac?",
        a: "Open Terminal and run caffeinate -i. That stops idle sleep until you press Ctrl-C. To keep the Mac awake only while a command runs, put caffeinate in front of it, for example caffeinate -is claude. The -s flag also blocks system sleep, but only on AC power. The -t flag sets a timeout in seconds, though caffeinate ignores it when it wraps a command.",
      },
      {
        q: "What is the difference between caffeinate -i and -s?",
        a: "-i creates an assertion that stops the system from idle sleeping. -s creates one that stops the system from sleeping, and Apple's manual says it's valid only while the Mac runs on AC power. On battery, only -i applies.",
      },
      {
        q: "How do I keep my Mac awake with the lid closed?",
        a: "caffeinate doesn't promise that. Apple documents closed-lid use of a MacBook when an external display is connected, with power connected and an external keyboard and mouse or trackpad. Without those, plan on the lid sleeping the Mac. If a run has to outlast a closed laptop, run it on a machine that stays on.",
      },
      {
        q: "Will Claude Code keep running if my computer goes to sleep?",
        a: "No. Sleep suspends every process on the machine, Claude Code included, and a call in flight can fail when the machine wakes. Keep the Mac awake with caffeinate while it works, or run it on a machine that stays on.",
      },
      {
        q: "How do I stop caffeinate?",
        a: "Press Ctrl-C in the terminal tab where it runs. If it wraps a command, it stops when the command exits, and a timed caffeinate -t stops when the timeout ends. To stop one you started in the background, run pkill caffeinate.",
      },
      {
        q: "Does caffeinate work on battery?",
        a: "Partly. -i works on battery and stops idle sleep, though the battery keeps draining. -s only applies on AC power, so the builder leaves it out when you say you're on battery.",
      },
      {
        q: "How do I keep a Linux laptop awake when I close the lid?",
        a: "Run the command under systemd-inhibit --what=sleep:handle-lid-switch. The lock lasts while the command runs. For a permanent change, set HandleLidSwitch=ignore in logind.conf. Some desktops handle the lid themselves, so test with the lid closed for a minute.",
      },
    ],
    faqCode: [
      "caffeinate -is claude",
      "caffeinate -i",
      "caffeinate -t",
      "pkill caffeinate",
      "systemd-inhibit --what=sleep:handle-lid-switch",
      "HandleLidSwitch=ignore",
      "logind.conf",
      "Ctrl-C",
      "-i",
      "-s",
      "-t",
    ],
    relatedLinks: [
      { href: "/tools/agent-survival-check", label: "Check if your whole setup survives a closed laptop" },
      { href: "/tools/tmux-cheat-sheet", label: "tmux cheat sheet for AI coding agents" },
      { href: "/agents/claude-code", label: "Run Claude Code on Hivra" },
    ],
    componentKey: "keep-mac-awake",
    primaryKeyword: "caffeinate mac",
    vendors: ["Anthropic", "OpenAI", "Apple"],
    method: {
      heading: "How the command is built",
      lastVerified: KEEP_AWAKE_FACTS.lastVerified,
      paragraphs: [
        {
          text: "On a Mac the builder uses caffeinate, which comes with macOS. The -i flag creates an assertion that stops idle sleep. The -s flag creates one that stops system sleep, and the manual says it's valid only while the Mac runs on AC power, so the builder adds it only when you say you're plugged in.",
          sources: [KEEP_AWAKE_FACTS.sources.caffeinate],
        },
        {
          text: "When caffeinate wraps a command, it holds its assertions for as long as the command runs. The manual says the -t timeout isn't used in that form. So for a fixed number of hours, the builder gives you a separate caffeinate -t command for its own terminal tab, with the hours converted to seconds.",
          sources: [KEEP_AWAKE_FACTS.sources.caffeinate],
        },
        {
          text: "The manual doesn't promise that caffeinate keeps a closed MacBook awake. Apple documents using a MacBook with the lid closed when an external display is connected, with power connected and an external keyboard and mouse or trackpad. So the builder treats a closed lid as something caffeinate alone doesn't cover.",
          sources: [KEEP_AWAKE_FACTS.sources.appleLidClosed, KEEP_AWAKE_FACTS.sources.appleDisplayGuide],
        },
        {
          text: "pmset is how you check, and how you make a setting stick. pmset -g assertions lists the assertions caffeinate takes. pmset -g custom shows your current settings, and setting sleep to 0 turns the system sleep timer off until you change it back. It's a saved setting, and it won't fix a closed lid.",
          sources: [KEEP_AWAKE_FACTS.sources.pmset],
        },
        {
          text: "On Linux the builder uses systemd-inhibit. Its --what option takes a colon-separated list. That list includes sleep, which blocks suspend and hibernate, and handle-lid-switch, which blocks the lid switch handling. The lock is held while the command it runs is alive, and --list shows the active locks. The builder adds handle-lid-switch only when you say the lid will be closed. For a permanent change, the HandleLidSwitch setting in logind.conf controls what a closed lid does.",
          sources: [KEEP_AWAKE_FACTS.sources.systemdInhibit, KEEP_AWAKE_FACTS.sources.logindConf],
        },
        {
          text: "How this was tested: the builder only prints commands and runs nothing on your machine. We checked the caffeinate timeout and the assertion names by running caffeinate -is -t on a MacBook on AC power with macOS 26.6.2 on 2026-09-30, then reading the assertions back with pmset -g assertions. We built the Linux commands from the manual and haven't run them for this page.",
        },
      ],
    },
    examples: [
      {
        title: "Claude Code on a plugged-in MacBook, lid open",
        inputs: "macOS, until the command exits, plugged in, lid open, claude",
        command: "caffeinate -is claude",
        result:
          "Idle sleep and system sleep are both held off while claude runs and the Mac is on power. The lid has to stay open. Shutting it would put the Mac to sleep.",
      },
      {
        title: "An 8 hour Codex run on battery",
        inputs: "macOS, for 8 hours, on battery, lid open, codex",
        command: "caffeinate -i -t 28800",
        result:
          "A caffeinate running in one terminal tab holds off idle sleep for 28,800 seconds, and Codex starts in another. -s is left out because it needs AC power. The battery keeps draining.",
      },
      {
        title: "A Linux laptop with the lid closed",
        inputs: "Linux, until the command exits, plugged in, lid closed, claude",
        command: 'systemd-inhibit --what=sleep:handle-lid-switch --why="agent run" claude',
        result:
          "While claude runs, suspend and the lid-close action are blocked. If your desktop handles the lid itself, test with the lid closed for a minute before you rely on it.",
      },
    ],
  },
  {
    slug: "tmux-cheat-sheet",
    name: "tmux Cheat Sheet for AI Coding Agents",
    h1: "tmux commands worth keeping nearby",
    subhead:
      "Sessions, windows, panes, detach and attach, copy mode and logging, plus the few commands that keep an AI coding agent in a session you can leave and come back to.",
    metaTitle: "tmux Cheat Sheet: Commands and Keys for AI Agents",
    browserTitle: "tmux Cheat Sheet: Commands and Keys for AI Agents | Hivra",
    metaDescription:
      "A tmux cheat sheet with copy buttons: sessions, windows, panes, detach and attach, copy mode and logging, plus commands for AI coding agents.",
    intro: {
      lede: "You do not need to learn every corner of tmux to make it useful. Start a named session, run your agent, detach, then return later from another terminal or device. That handful of commands solves one of the most irritating problems with long-running CLI work: losing the terminal that was holding everything together.",
      body: [
        "This reference covers sessions, windows, panes, copy mode, logging and a few practical setups for Claude Code and Codex. The commands are here to copy, not memorise. We also explain the underlying behaviour, because tmux protects you from terminal disconnects, not from a sleeping computer, a reboot or an agent crash.",
      ],
      note: TMUX_KEYS_NOTE,
    },
    faqs: [
      {
        q: "What is the tmux prefix key?",
        a: "Ctrl-b by default. Press Ctrl and b together, let go, then press the command key. Ctrl-b d detaches from the session, Ctrl-b c creates a window and Ctrl-b % splits the pane into left and right.",
      },
      {
        q: "How do I detach from and reattach to a tmux session?",
        a: "Press Ctrl-b then d to detach. The session keeps running. Run tmux ls to list sessions and tmux attach -t NAME to attach to one. If another device is still attached, tmux attach -d -t NAME detaches it as it attaches you.",
      },
      {
        q: "How do I scroll in tmux?",
        a: "Press Ctrl-b then [ to enter copy mode, then scroll with the arrow keys or Page Up and Page Down. Leave with Escape, or q if you use vi keys. Ctrl-b Page Up enters copy mode and scrolls one page up. To scroll with the mouse, run tmux set -g mouse on.",
      },
      {
        q: "What is the difference between a tmux session, window and pane?",
        a: "A session is a named workspace that keeps running in the background. A window is one full-screen view inside a session, like a browser tab. A pane is one terminal inside a window, made by splitting it.",
      },
      {
        q: "How do I keep Claude Code running in tmux?",
        a: "Start a session with tmux new -s claude, run claude inside it, and press Ctrl-b then d to detach. Claude Code keeps running in the session until the machine sleeps, restarts or you kill the session. Reattach with tmux attach -t claude. If the CLI itself exited and you need the chat history, see the resume guide for Codex and Claude Code.",
      },
      {
        q: "Does tmux keep a process running when my laptop sleeps?",
        a: `No. tmux keeps a session alive through a closed terminal or a dropped SSH connection, but a sleeping laptop suspends everything on it, tmux included. To keep a run going, use a computer that stays on. ${CLI_RUN_LIFETIME}`,
      },
      {
        q: "How do I log tmux output to a file?",
        a: "Run tmux pipe-pane -o -t NAME: 'cat >> ~/NAME.log' to append everything the pane prints from that moment. Run it again, or tmux pipe-pane -t NAME:, to stop. To save the existing history once, run tmux capture-pane -p -S - -t NAME: > file.",
      },
    ],
    faqCode: [
      "tmux pipe-pane -o -t NAME: 'cat >> ~/NAME.log'",
      "tmux pipe-pane -t NAME:",
      "tmux capture-pane -p -S - -t NAME: > file",
      "tmux attach -d -t NAME",
      "tmux attach -t NAME",
      "tmux attach -t claude",
      "tmux new -s claude",
      "tmux set -g mouse on",
      "tmux ls",
      "Ctrl-b then [",
      "Ctrl-b then d",
      "Ctrl-b Page Up",
      "Ctrl-b d",
      "Ctrl-b c",
      "Ctrl-b %",
      "Ctrl-b",
    ],
    relatedLinks: [
      { href: "/tools/keep-mac-awake", label: "Keep a Mac awake with caffeinate" },
      { href: "/tools/agent-survival-check", label: "Check if your setup survives a closed laptop" },
      { href: "/blog/codex-resume-session", label: "Resume a Codex or Claude Code session" },
      { href: "/agents/claude-code", label: "Run Claude Code on Hivra" },
      { href: "/agents/codex", label: "Run Codex on Hivra" },
    ],
    componentKey: "tmux-cheat-sheet",
    primaryKeyword: "tmux cheat sheet",
    vendors: ["Anthropic", "OpenAI"],
    method: {
      heading: "How this cheat sheet was checked",
      lastVerified: TMUX_FACTS.lastVerified,
      paragraphs: [
        {
          text: "Every key and command comes from the tmux manual: the default key bindings table, the new-session, attach-session, pipe-pane, capture-pane and send-keys entries, and the copy-mode tables for emacs and vi keys.",
          sources: [TMUX_FACTS.sources.manual],
        },
        {
          text: "Commands that act on a pane end the target with a colon, as in claude:. The manual says a target that isn't fully qualified is a best guess, and that scripts should qualify it. NAME: means that session's current window and active pane.",
          sources: [TMUX_FACTS.sources.manual],
        },
        {
          text: "The logging commands use pipe-pane. It sends a pane's output to a command from the moment it runs, and it doesn't include earlier output. The -o flag opens a pipe only if none is open, and it closes one that's already open. With no command, pipe-pane closes the current pipe.",
          sources: [TMUX_FACTS.sources.manual],
        },
        {
          text: "tmux keeps its sessions in a server process on the machine it runs on. A disconnect leaves that server running. A machine that sleeps or powers off stops it. That's why the sheet says tmux survives disconnects but not a sleeping laptop.",
        },
        {
          text: "How this was checked: we read the commands from the manual and haven't run them on every tmux version. If a command is refused, check tmux -V and the manual for your version.",
        },
      ],
    },
    examples: [
      {
        title: "Claude Code in a named session",
        inputs: "Claude Code, session name claude, logging off",
        command: [
          "# Start the session in the background",
          "tmux new -d -s claude",
          "# Run the agent inside it",
          "tmux send-keys -t claude: 'claude' Enter",
          "# Watch it. Ctrl-b then d leaves it running",
          "tmux attach -t claude",
        ].join("\n"),
        result:
          "The session exists before the agent starts, so closing the terminal later leaves both running. Ctrl-b then d detaches on purpose.",
      },
      {
        title: "A logged Codex run",
        inputs: "Codex, session name codex, logging on",
        command: [
          "# Start the session in the background",
          "tmux new -d -s codex",
          "# Log everything the pane prints, from now on",
          "tmux pipe-pane -o -t codex: 'cat >> ~/codex.log'",
          "# Run the agent inside it",
          "tmux send-keys -t codex: 'codex' Enter",
          "# Watch it. Ctrl-b then d leaves it running",
          "tmux attach -t codex",
        ].join("\n"),
        result:
          "Logging starts before the agent does, so the file holds the whole run. It's raw terminal output and includes anything the pane shows, so keep it private.",
      },
      {
        title: "Picking a session up from another device",
        inputs: "Claude Code, session name claude, attached on a laptop, now on a phone over SSH",
        command: "tmux attach -d -t claude",
        result:
          "Attaches the phone and detaches the laptop. The session and the agent in it are unaffected by the switch, as long as the machine they run on stayed awake.",
      },
    ],
  },
  {
    slug: "codex-pricing-calculator",
    name: "Codex Pricing Calculator",
    h1: "Which ChatGPT plan fits how you run Codex?",
    subhead:
      "Compare Free, Go, Plus ($20), Pro 100, Pro 200, Pro 500 and API keys for OpenAI Codex, based on where you run it and whether you need Astra Ultrafast.",
    metaTitle: "Codex Pricing Calculator: Plus, Pro and API",
    browserTitle: "Codex Pricing Calculator: Plus, Pro and API | Hivra",
    metaDescription:
      "Compare ChatGPT Plus ($20), Pro 100, Pro 200, Pro 500 and API keys for OpenAI Codex. See which tier fits your workflow and speed needs.",
    intro: {
      lede: "OpenAI bundles Codex into ChatGPT Free, Go ($8), Plus ($20) and Pro ($100, $200 or $500), or meters it per token on an API key. Picking the wrong tier means either hitting five-hour limits all week or paying $500 for Astra Ultrafast when you do not need it.",
      body: [
        "Pick where you run Codex, how often you code with it, whether Plus stops you today and what speed mode you need. You get a tier recommendation and a full side-by-side table of every published ChatGPT plan and API key tradeoff.",
      ],
      note: "OpenAI does not publish fixed message caps or exact Pro-to-Plus multipliers on its Pro tiers help page, so this tool never invents them. Your OpenAI account sets your Codex limits regardless of where Codex runs.",
    },
    faqs: [
      {
        q: "How much does OpenAI Codex cost?",
        a: "As of October 2026 on OpenAI's published plans, Codex is included in ChatGPT Free ($0), Go ($8), Plus ($20), Pro 100 ($100), Pro 200 ($200) and Pro 500 ($500), plus Business, Edu and Enterprise plans. You can also run Codex in the CLI, SDK or IDE with an OpenAI API key billed per token.",
      },
      {
        q: "Is Codex CLI included in ChatGPT Plus?",
        a: "Yes. ChatGPT Plus ($20 a month) includes Codex on the web, CLI, IDE extension and iOS, plus Codex cloud integrations and optional ChatGPT credits. Free and Go cover quick coding tasks in the ChatGPT desktop client only, subject to rollout.",
      },
      {
        q: "What is the difference between Pro 100, Pro 200 and Pro 500 for Codex?",
        a: "All three Pro tiers include everything in Plus with higher included usage as the price goes up. Among Pro tiers, Pro 500 ($500 a month) is the only plan that includes Astra Ultrafast. Pro 100 ($100) and Pro 200 ($200) do not include Ultrafast.",
      },
      {
        q: "When should I use an OpenAI API key instead of a ChatGPT plan?",
        a: "Use an API key for CI pipelines, scripted codex exec jobs or bursty local work you want metered per token. Keep in mind that API key access does not include Codex cloud features.",
      },
      {
        q: "Does running Codex on a cloud computer raise my usage limits?",
        a: "No. Limits follow your OpenAI account or API key, not the machine. Running Codex inside tmux in a Hivra computer's Terminal tab keeps long sessions going when you close your laptop, using your own ChatGPT sign-in or API key.",
      },
      {
        q: "Do ChatGPT Work and Codex share the same usage allowance?",
        a: "Yes. OpenAI's published plans state that ChatGPT Work and Codex share the same pricing, credits and usage limits on your account.",
      },
    ],
    faqCode: ["codex exec", "tmux"],
    relatedLinks: [
      { href: "/blog/codex-pricing-by-chatgpt-plan", label: "Codex pricing by ChatGPT plan (full breakdown)" },
      { href: "/tools/claude-code-plan-calculator", label: "Claude Code Plan Calculator" },
      { href: "/agents/codex", label: "Run Codex on Hivra" },
      { href: "/pricing", label: "Hivra pricing" },
    ],
    componentKey: "codex-pricing-calculator",
    primaryKeyword: "codex pricing",
    vendors: ["OpenAI"],
    method: {
      heading: "Where these Codex numbers come from",
      lastVerified: CODEX_PLAN_FACTS.lastVerified,
      paragraphs: [
        {
          text: "Every plan price, surface list and speed tier comes directly from OpenAI's published plans, Pro tiers help article, Codex speed docs and DevDay 2026 notes, matching our Codex pricing guide.",
          sources: [
            CODEX_PLAN_FACTS.sources.pricing,
            CODEX_PLAN_FACTS.sources.proTiers,
            CODEX_PLAN_FACTS.sources.speed,
            CODEX_PLAN_FACTS.sources.devday,
          ],
        },
        {
          text: "OpenAI does not publish fixed message counts or official Nx multiples on its Pro tiers help article, so this calculator leaves them out on purpose.",
        },
        {
          text: "Recommendations follow three published boundaries: CI or scripted automation routes to an API key, Astra Ultrafast routes to Pro 500, and CLI or Codex cloud access starts at Plus ($20 a month) before stepping up to Pro 100 or Pro 200 when Plus stops you.",
        },
        {
          text: "OpenAI updates ChatGPT plans often, so confirm current terms on the linked pages before buying. Your inputs stay in your browser.",
        },
      ],
    },
    examples: [
      {
        title: "Daily CLI and IDE coding without hitting Plus limits yet",
        inputs: "CLI and IDE, steady cadence, Plus limits unknown, Standard speed",
        command: "Recommended: Plus ($20/mo). Covers web, CLI, IDE, iOS and Codex cloud with optional credits.",
        result:
          "Plus is the right baseline before paying $100 or $200 a month. Move up to Pro only after Plus actually interrupts your week.",
      },
      {
        title: "Heavy daily runs where Plus stops you most days",
        inputs: "CLI and IDE, heavy cadence, Plus stops most days, Fast speed",
        command: "Recommended: Pro 200 ($200/mo). Pro 100 ($100/mo) is the first step to test if you want lower spend.",
        result:
          "Because Astra Ultrafast is not required, you avoid paying $500 a month for Pro 500.",
      },
      {
        title: "CI pipelines running codex exec",
        inputs: "CI or scripted codex exec, steady cadence, Standard speed",
        command: "Recommended: API key (Pay per token). Covers CLI, SDK and IDE without Codex cloud.",
        result:
          "Per-token API billing matches automated pipelines and avoids binding CI jobs to a personal ChatGPT login.",
      },
    ],
  },
  {
    slug: "claude-code-permissions-check",
    name: "Claude Code & Codex Permissions Check",
    h1: "Is --dangerously-skip-permissions safe on your machine?",
    subhead:
      "Check what an unattended Claude Code or Codex run can reach on your laptop, container or VM, then copy a narrower settings.json or sandbox command.",
    metaTitle: "Claude Code & Codex Permissions Risk Check",
    browserTitle: "Claude Code & Codex Permissions Risk Check | Hivra",
    metaDescription:
      "Check the blast radius of --dangerously-skip-permissions or Codex bypass mode, and copy a safer starter settings.json or sandbox command.",
    intro: {
      lede: "Running Claude Code with `--dangerously-skip-permissions` or Codex with `--dangerously-bypass-approvals-and-sandbox` removes the approval prompt before shell commands. That saves clicks during long runs, and also hands the agent whatever credentials live on that machine.",
      body: [
        "Choose your agent, permission mode, host boundary, repository trust level and reachable credentials. The check lists what is exposed, how to narrow it and prints a starter `.claude/settings.json` or Codex sandbox command you can copy straight into your project.",
      ],
      note: "Everything runs in your browser. Nothing you tick is sent to a server. Remember that a separate VM keeps mistakes off your laptop, while any login or token placed inside that VM stays reachable.",
    },
    faqs: [
      {
        q: "What does --dangerously-skip-permissions do in Claude Code?",
        a: "It skips interactive permission prompts so Claude Code can edit files and run shell commands without asking. Anthropic documents it for isolated environments where you want unattended execution, not for a daily laptop holding personal keys.",
      },
      {
        q: "What is the Codex equivalent of --dangerously-skip-permissions?",
        a: "Codex CLI uses --dangerously-bypass-approvals-and-sandbox to turn off both approval prompts and the sandbox. For safer unattended runs, use codex exec --sandbox workspace-write or codex exec --sandbox read-only instead.",
      },
      {
        q: "Is a Docker dev container enough to make skip-permissions safe?",
        a: "It limits damage to the host filesystem, but Anthropic's dev container docs warn that a malicious project with skip-permissions active can still exfiltrate anything reachable inside the container, including Claude credentials in ~/.claude and any mounted keys.",
      },
      {
        q: "How do I narrow Claude Code permissions without approving every read?",
        a: "Put explicit permissions.allow and permissions.deny rules in .claude/settings.json. Allowing Read, Glob, Grep and test commands while denying .env files, ~/.ssh, ~/.aws and force pushes removes most routine prompts without full bypass.",
      },
      {
        q: "What permission flags does Hivra use for Claude Code and Codex?",
        a: "By default, Hivra Chat runs Claude Code with --dangerously-skip-permissions and Codex with --dangerously-bypass-approvals-and-sandbox inside the agent's own VM. On the Manage tab you can narrow both to Limited or Read-only, and session tabs start the CLI with no bypass flags.",
      },
      {
        q: "What should I keep off an agent computer even in a separate VM?",
        a: "Keep production cloud credentials, personal SSH keys, password managers and broad personal tokens off the machine. Use short-lived, repository-scoped tokens and test on a non-critical repo first.",
      },
    ],
    faqCode: [
      "--dangerously-skip-permissions",
      "--dangerously-bypass-approvals-and-sandbox",
      "codex exec --sandbox workspace-write",
      "codex exec --sandbox read-only",
      "~/.claude",
      ".claude/settings.json",
    ],
    relatedLinks: [
      { href: "/blog/claude-code-dangerously-skip-permissions", label: "How --dangerously-skip-permissions works (full guide)" },
      { href: "/tools/agent-survival-check", label: "Agent Survival Check" },
      { href: "/agents/claude-code", label: "Run Claude Code on Hivra" },
      { href: "/agents/codex", label: "Run Codex on Hivra" },
    ],
    componentKey: "claude-code-permissions-check",
    primaryKeyword: "claude code dangerously skip permissions",
    vendors: ["Anthropic", "OpenAI"],
    method: {
      heading: "How this permissions check was built",
      lastVerified: PERMISSIONS_FACTS.lastVerified,
      paragraphs: [
        {
          text: "The CLI flag names, permission modes, dev container caveats and Codex sandbox options come from Anthropic's Claude Code docs and OpenAI's Codex CLI reference.",
          sources: [
            PERMISSIONS_FACTS.sources.claudeModes,
            PERMISSIONS_FACTS.sources.claudeHeadless,
            PERMISSIONS_FACTS.sources.claudeDevcontainer,
            PERMISSIONS_FACTS.sources.codexCli,
          ],
        },
        {
          text: "Risk tiers count concrete exposure combinations: full bypass on a daily laptop, untrusted repositories without prompts, mounted cloud profiles, broad SSH or git tokens, local .env secrets and personal browser profiles.",
        },
        {
          text: "The Hivra permissions details match Hivra's own code: Full access uses the skip or bypass flag inside an isolated VM, Limited adds --disallowedTools Bash for Claude Code or --sandbox workspace-write for Codex, and Read-only drops the skip flag or sets --sandbox read-only.",
        },
        {
          text: "Nothing on this page is a formal security audit or penetration test. Everything runs locally in your browser and no selections are sent to a server.",
        },
      ],
    },
    examples: [
      {
        title: "Full bypass on a daily laptop with SSH and .env secrets",
        inputs: "Claude Code, full bypass, daily laptop, mixed OSS repos, SSH + gh + .env",
        command: "High blast radius (4 exposed items). Starter .claude/settings.json denies .env*, ~/.ssh/**, ~/.aws/** and git push --force.",
        result:
          "One stray command or malicious PR hook can read personal keys or mutate other repos. Drop full bypass on the laptop or move unattended runs to a separate VM.",
      },
      {
        title: "Codex in a separate VM with workspace-write sandbox",
        inputs: "Codex CLI, limited mode, separate VM, own private repos, no personal creds",
        command: 'codex exec --sandbox workspace-write "Review the diff and run the test suite"',
        result:
          "Lower exposure. The VM keeps mistakes off your daily laptop, and workspace-write keeps Codex inside the repository boundary.",
      },
      {
        title: "Dev container running bypass on an untrusted repository",
        inputs: "Claude Code, full bypass, Docker container, untrusted repos, cloud CLI mounted",
        command: "High blast radius (3 exposed items): untrusted prompt injection, cloud CLI credentials, dev container exfiltration.",
        result:
          "Containers do not protect credentials mounted inside them. Unmount cloud configs and switch to read-only or interactive approvals on untrusted code.",
      },
    ],
  },
  {
    slug: "mac-mini-vs-cloud-cost",
    name: "Mac Mini vs Cloud Cost Calculator",
    h1: "Mac mini vs cloud AI agent cost calculator",
    subhead: "Compare buying an Apple Mac mini at home (hardware, electricity, optional UPS) against a 24/7 cloud Linux computer over 12 to 36 months.",
    metaTitle: "Mac Mini vs Cloud AI Agent Cost Calculator",
    browserTitle: "Mac Mini vs Cloud Cost Calculator | Hivra",
    metaDescription: "Compare buying an Apple Mac mini (hardware, electricity, UPS) against a 24/7 cloud Linux computer over 12 to 36 months, with break-even math.",
    intro: {
      lede: "Should you buy a $599 Mac mini to run AI coding agents 24/7 at home, or rent an always-on cloud Linux computer instead?",
      body: [
        "Pick the Mac mini configuration, cloud tier, time horizon, and your local electricity rate. The calculator computes total dollars and the hardware break-even month using Apple's published list prices and typical continuous wattage.",
        "Model subscriptions and API usage cost the same on both sides, so they are left out. If you already own a Mac mini or need macOS-only apps like Xcode or iMessage, the calculator tells you plainly to use the Mac mini.",
      ],
      note: "Hivra runs Linux computers only, not macOS. If your workflow depends on macOS software or local Apple Silicon inference, a Mac mini does something Hivra does not.",
    },
    faqs: [
      {
        q: "How long does a $599 Mac mini M4 take to break even against a $9.99/mo (2 vCPU and 4 GB) cloud computer?",
        a: "At 12 W continuous draw and the US average rate of $0.16/kWh, electricity adds about $1.40/mo. Against Hivra's $9.99/mo plan for 2 vCPU and 4 GB, the $599 hardware upfront takes roughly 70 months (almost 6 years) to break even on dollars alone, before counting resale value.",
      },
      {
        q: "How much electricity does an always-on Mac mini M4 use per month?",
        a: "Apple's published power sheet lists roughly 4 to 5 W at idle and 65 W at peak load for the M4 Mac mini. Running terminal coding agents 24/7 averages around 12 W, which is roughly 8.8 kWh per month, or about $1.40/mo at $0.16/kWh.",
      },
      {
        q: "When is buying a Mac mini better than renting a cloud computer for AI agents?",
        a: "A Mac mini wins if you already own one, if you need macOS apps such as Xcode or iMessage, if you run local LLMs in unified memory, or if you compare against a $19.99/mo (4 vCPU and 8 GB) or pricier cloud computer over a 3-year horizon.",
      },
      {
        q: "What hidden costs come with hosting an AI agent on a home Mac mini?",
        a: "Home setups depend on residential power and ISP uptime. If you want the machine to stay reachable while traveling, you may also configure Tailscale or SSH tunneling, keep macOS awake via caffeinate, and add a small UPS battery backup.",
      },
      {
        q: "Does this comparison include Claude, ChatGPT, or API token costs?",
        a: "No. Both a home Mac mini and a Hivra Linux computer require your own model account, API key, or credits. Excluding model spend keeps the hardware-versus-hosting math clean.",
      },
      {
        q: "Does Hivra offer hosted macOS computers?",
        a: "No. Hivra runs Linux virtual machines ($9.99/mo for 2 vCPU and 4 GB, or $19.99/mo for 4 vCPU and 8 GB, not paused for inactivity). If you need macOS, run a Mac mini or a dedicated Mac hosting provider.",
      },
    ],
    faqCode: ["caffeinate", "Tailscale", "12 W", "kWh"],
    relatedLinks: [
      { href: "/tools/ai-agent-hosting-cost-calculator", label: "AI Agent Hosting Cost Calculator" },
      { href: "/tools/keep-mac-awake", label: "Keep a Mac Awake Command Builder" },
      { href: "/blog/cost-of-running-ai-agent", label: "What it actually costs to run an AI agent 24/7" },
      { href: "/blog/ai-agent-hosting-guide", label: "Where to host an AI agent 24/7" },
    ],
    componentKey: "mac-mini-vs-cloud-cost",
    primaryKeyword: "mac mini vs cloud ai agent cost",
    vendors: ["Apple"],
    method: {
      heading: "How this Mac mini vs cloud comparison was built",
      lastVerified: MAC_MINI_FACTS.lastVerified,
      paragraphs: [
        {
          text: "Hardware prices come from Apple's published US Mac mini M4 lineup ($599 for 16 GB, $799 for 24 GB, $1,399 for M4 Pro 24 GB) and Apple's Mac mini power consumption table.",
          sources: [MAC_MINI_FACTS.sources[0], MAC_MINI_FACTS.sources[1]],
        },
        {
          text: "Monthly electricity uses a 30.4375-day month (730.5 hours) multiplied by typical continuous agent draw (12 W to 22 W) and the US EIA average residential rate ($0.16/kWh), which you can override for your local utility.",
          sources: [MAC_MINI_FACTS.sources[2]],
        },
        {
          text: "Break-even months divide upfront hardware plus optional UPS cost by the monthly dollar difference between the cloud tier and the Mac mini's ongoing electricity plus remote add-ons. If ongoing Mac costs exceed the cloud tier, break-even is reported as Never.",
        },
        {
          text: "Resale value and tax are excluded so the formula stays transparent. Everything runs locally in your browser and no inputs are sent to a server.",
        },
      ],
    },
    examples: [
      {
        title: "New Mac mini M4 (16 GB) vs Hivra $9.99 (2 vCPU and 4 GB) over 24 months",
        inputs: "Mac mini M4 16 GB ($599), Hivra $9.99/mo (2 vCPU and 4 GB), 24 months, $0.16/kWh",
        command: "Mac mini: $633 total ($26.36/mo effective) | Hivra $9.99 plan (2 vCPU and 4 GB): $240 total | Break-even: month 70",
        result:
          "Cloud saves $393 over two years and avoids upfront hardware outlay when you only need a Linux terminal for coding agents.",
      },
      {
        title: "Mac mini you already own vs Hivra $9.99 (2 vCPU and 4 GB) over 24 months",
        inputs: "Already owned ($0 upfront), Hivra $9.99/mo (2 vCPU and 4 GB), 24 months, $0.16/kWh",
        command: "Mac mini: $33.66 total ($1.40/mo electricity) | Hivra $9.99 plan (2 vCPU and 4 GB): $240 total | Break-even: Month 1",
        result:
          "Existing hardware wins on dollars immediately. Only switch to cloud if residential power, Wi-Fi drops, or travel access become a bottleneck.",
      },
      {
        title: "New Mac mini M4 (16 GB) vs Hivra $19.99 (4 vCPU and 8 GB) over 36 months",
        inputs: "Mac mini M4 16 GB ($599), Hivra $19.99/mo (4 vCPU and 8 GB), 36 months, $0.16/kWh",
        command: "Mac mini: $649 total ($18.04/mo effective) | Hivra $19.99 plan (4 vCPU and 8 GB): $720 total | Break-even: month 33",
        result:
          "Over three years against an 8 GB cloud plan, the Mac mini crosses break-even in month 33 and comes out $70 cheaper on raw dollars.",
      },
    ],
  },
  {
    slug: "agents-md-generator",
    name: "AGENTS.md & CLAUDE.md Generator",
    h1: "AGENTS.md and CLAUDE.md generator",
    subhead: "Generate a concise, repo-ready AGENTS.md and optional CLAUDE.md pointer with stack commands, unattended PR rules, and safety guardrails.",
    metaTitle: "AGENTS.md & CLAUDE.md Generator for Coding Agents",
    browserTitle: "AGENTS.md & CLAUDE.md Generator | Hivra",
    metaDescription: "Generate a concise AGENTS.md and CLAUDE.md for Claude Code and Codex with stack commands, unattended PR rules, and guardrails. Free, no signup.",
    intro: {
      lede: "Build a short, practical AGENTS.md or CLAUDE.md for Claude Code and Codex without copying a bloated 400-line template.",
      body: [
        "Pick your file format, repository stack, run mode, and guardrails. If you use both Claude Code and OpenAI Codex, the default option generates one AGENTS.md plus a 5-line CLAUDE.md that imports @AGENTS.md so rules never drift.",
        "Optional custom test and lint commands stay strictly in your browser and never enter shared links. Copy the output or download the .md file offline.",
      ],
      note: "An instruction file guides the model, not the operating system. Pair it with explicit permission rules or an isolated Linux computer for unattended runs.",
    },
    faqs: [
      {
        q: "What is the difference between AGENTS.md and CLAUDE.md?",
        a: "OpenAI Codex and several open agent tools read AGENTS.md from your repository root and nested directories. Claude Code reads CLAUDE.md. You can keep one source of truth by putting rules in AGENTS.md and adding @AGENTS.md inside CLAUDE.md.",
      },
      {
        q: "How long should an AGENTS.md or CLAUDE.md file be?",
        a: "Keep it under roughly 60 to 100 lines. Both Anthropic and OpenAI recommend short, verifiable commands and hard rules over long prose, because instruction files consume context tokens on every turn and bloated files get ignored.",
      },
      {
        q: "Does AGENTS.md enforce security boundaries on its own?",
        a: "No. AGENTS.md is prompt guidance, not a kernel or filesystem boundary. For unattended runs, combine it with .claude/settings.json deny rules, Codex --sandbox workspace-write, or a separate Linux VM without personal keys.",
      },
      {
        q: "Can I use nested AGENTS.md files in a monorepo?",
        a: "Yes. Keep root build, lint, and branch rules in the top-level AGENTS.md, then add short package-level AGENTS.md or CLAUDE.md files only where a subdirectory has different commands or constraints.",
      },
      {
        q: "Are my custom test or lint commands sent to Hivra or stored in the URL?",
        a: "No. Everything runs locally in your browser. Share links only encode the structured dropdown and checkbox choices, never free-text commands you type.",
      },
      {
        q: "What should I put in AGENTS.md for overnight or unattended PR runs?",
        a: "Include exact install, test, and lint commands, a rule forbidding direct pushes to main, a stop condition when a verification command fails twice, and a requirement to log commands run and test output in the PR.",
      },
    ],
    faqCode: ["AGENTS.md", "CLAUDE.md", "@AGENTS.md", ".claude/settings.json", "--sandbox workspace-write"],
    relatedLinks: [
      { href: "/tools/claude-code-permissions-check", label: "Claude Code & Codex Permissions Check" },
      { href: "/tools/tmux-cheat-sheet", label: "tmux Cheat Sheet for AI Agents" },
      { href: "/blog/keep-claude-code-running-24-7", label: "How to keep Claude Code running 24/7" },
      { href: "/blog/claude-code-vs-codex-24-7", label: "Claude Code vs Codex for 24/7 runs" },
    ],
    componentKey: "agents-md-generator",
    primaryKeyword: "agents md generator",
    vendors: ["Anthropic", "OpenAI"],
    method: {
      heading: "How this AGENTS.md and CLAUDE.md generator was built",
      lastVerified: AGENTS_MD_FACTS.lastVerified,
      paragraphs: [
        {
          text: "File discovery names, @file imports in CLAUDE.md, and nested directory behavior come from Anthropic's Claude Code memory documentation and OpenAI's Codex AGENTS.md guide.",
          sources: [AGENTS_MD_FACTS.sources[0], AGENTS_MD_FACTS.sources[1]],
        },
        {
          text: "Templates are intentionally kept under 50 lines (~200 to 300 tokens) with concrete shell commands, an explicit operating mode, and a done checklist so agents spend context on code instead of boilerplate.",
        },
        {
          text: "The dual-file mode emits AGENTS.md as the primary file and a 5-line CLAUDE.md containing @AGENTS.md, matching Claude Code's documented import syntax so teams avoid maintaining two diverging rule files.",
        },
        {
          text: "Generation and .md downloads happen entirely in your browser. Share links serialize only structured dropdown and checkbox presets, never typed commands.",
        },
      ],
    },
    examples: [
      {
        title: "Shared AGENTS.md + CLAUDE.md pointer for a Next.js PR worker",
        inputs: "Both files, Next.js / TypeScript, unattended PR worker, 4 default guardrails",
        command: "AGENTS.md (39 lines, ~290 tokens) + CLAUDE.md (@AGENTS.md pointer)",
        result:
          "Gives both Claude Code and Codex the exact npm test/lint/build commands, branch-only PR rules, and a secret-leak guardrail in one file.",
      },
      {
        title: "CLAUDE.md only for interactive Python development",
        inputs: "CLAUDE.md only, Python (pytest + ruff), interactive pair coding, tests-first + small-diffs",
        command: "CLAUDE.md (35 lines, ~240 tokens) with uv sync, pytest, ruff check .",
        result:
          "Keeps Claude Code asking before schema or public API changes while enforcing pytest runs on every fix.",
      },
      {
        title: "Read-only audit AGENTS.md for a Rust repository",
        inputs: "AGENTS.md only, Rust (cargo test + clippy), read-only audit, protect-secrets",
        command: "AGENTS.md (34 lines, ~230 tokens) prohibiting edits and requiring file:line citations",
        result:
          "Pairs with codex exec --sandbox read-only for safe overnight security or code-quality reviews.",
      },
    ],
  },
  {
    slug: "headless-agent-daemon-builder",
    name: "Headless Agent Daemon Builder",
    h1: "Headless agent daemon builder",
    subhead: "Generate a flock-guarded wrapper script and systemd timer, launchd plist, or crontab schedule for unattended Claude Code and Codex CLI runs.",
    metaTitle: "Headless Agent Daemon Builder (systemd, cron, launchd)",
    browserTitle: "Headless Agent Daemon Builder | Hivra",
    metaDescription: "Build a flock-guarded wrapper script and systemd timer, launchd plist, or crontab for unattended Claude Code and Codex CLI runs. Free, no signup.",
    intro: {
      lede: "Schedule Claude Code (`claude -p`) or Codex (`codex exec`) to run unattended without silent PATH failures, overlapping jobs, or runaway loops.",
      body: [
        "Choose your CLI, scheduler, cadence, permission boundary, and max-turn cap. The builder outputs a ready-to-save `run-agent.sh` wrapper with `flock -n` overlap protection plus the matching `systemd` unit/timer, macOS `launchd` plist, or `crontab` entry.",
        "Optional repository paths and task prompts stay strictly in your browser and never enter shared links.",
      ],
      note: "macOS launchd and cron skip or delay scheduled runs while a laptop lid is closed or asleep. For reliable overnight runs, use a Linux computer that stays on.",
    },
    faqs: [
      {
        q: "Why do scheduled Claude Code or Codex cron jobs fail silently?",
        a: "cron and systemd launch with a minimal PATH that omits ~/.local/bin, /usr/local/bin, and /opt/homebrew/bin, so claude or codex exits with command not found. Exporting PATH inside a wrapper script fixes this.",
      },
      {
        q: "Why use flock -n in a scheduled agent wrapper?",
        a: "If a 03:00 run takes longer than expected or hangs on a test suite, flock -n prevents the next scheduled trigger from launching a second overlapping agent in the same git working tree.",
      },
      {
        q: "Should I prefer systemd timers over crontab on Linux?",
        a: "Yes. systemd user timers give you journalctl logs, Persistent=true catch-up after reboots, and clean NoNewPrivileges hardening. Remember to run loginctl enable-linger $USER so user timers fire without an active SSH login.",
      },
      {
        q: "How do I cap runaway loops in headless Claude Code runs?",
        a: "Combine --max-turns (for example --max-turns 25) with a Linux timeout wrapper such as timeout 1800 so a stuck retry loop exits cleanly instead of burning quota all night.",
      },
      {
        q: "Can macOS launchd run my agent while the laptop lid is closed?",
        a: "No. When a Mac laptop sleeps, launchd pauses scheduled jobs until the machine wakes. For reliable unattended schedules, run systemd timers on a dedicated Linux computer.",
      },
      {
        q: "Are my custom repository path and task prompt included in share links?",
        a: "No. Share links serialize only the structured dropdown and checkbox choices. Typed paths and prompts remain in your browser.",
      },
    ],
    faqCode: ["flock -n", "--max-turns 25", "timeout 1800", "loginctl enable-linger $USER"],
    relatedLinks: [
      { href: "/tools/claude-code-permissions-check", label: "Claude Code & Codex Permissions Check" },
      { href: "/tools/agent-preflight", label: "Agent Environment Preflight Check" },
      { href: "/blog/keep-claude-code-running-24-7", label: "How to keep Claude Code running 24/7" },
      { href: "/blog/claude-code-vs-codex-24-7", label: "Claude Code vs Codex for 24/7 runs" },
    ],
    componentKey: "headless-agent-daemon-builder",
    primaryKeyword: "headless claude code cron systemd builder",
    vendors: ["Anthropic", "OpenAI"],
    method: {
      heading: "How this headless daemon builder works",
      lastVerified: HEADLESS_DAEMON_FACTS.lastVerified,
      paragraphs: [
        {
          text: "Non-interactive CLI flags (`claude -p`, `--allowedTools`, `--max-turns`, `--output-format json`, and `codex exec --sandbox`) come from Anthropic's Claude Code CLI reference and OpenAI's Codex CLI reference.",
          sources: [HEADLESS_DAEMON_FACTS.sources[0], HEADLESS_DAEMON_FACTS.sources[1]],
        },
        {
          text: "Linux systemd timer syntax (`OnCalendar`, `Persistent=true`, `Type=oneshot`) follows the freedesktop systemd.timer manual page.",
          sources: [HEADLESS_DAEMON_FACTS.sources[2]],
        },
        {
          text: "Every wrapper script includes `set -Eeuo pipefail`, an explicit `PATH`, a 30-minute `timeout 1800` wall clock ceiling, and optional `flock -n` locking to stop concurrent runs from corrupting a git checkout.",
        },
        {
          text: "Generation and file downloads run entirely in your browser. Typed paths and prompts never leave your machine.",
        },
      ],
    },
    examples: [
      {
        title: "Nightly scoped Claude Code run on a Linux systemd timer",
        inputs: "Claude Code, systemd, nightly 03:00, workspace-only, 25 max turns, flock enabled",
        command: "run-agent.sh (flock -n 9 + timeout 1800 claude -p --max-turns 25) + agent-job.timer",
        result:
          "Runs at 03:00 with explicit PATH, bounded turn count, and zero overlapping processes if a run runs long.",
      },
      {
        title: "Read-only Codex audit every 6 hours via crontab",
        inputs: "Codex CLI, cron, every 6 hours, readonly, flock enabled",
        command: "0 */6 * * * /usr/bin/env bash '/home/agent/repo/run-agent.sh' (codex exec --sandbox read-only)",
        result:
          "Safe recurring code health or log audit that cannot modify repository files.",
      },
      {
        title: "Weekday macOS launchd plist for daytime runs",
        inputs: "Claude Code, launchd, weekdays 07:00, workspace-only",
        command: "com.agent.daemon.plist with StartCalendarInterval weekdays 07:00",
        result:
          "Runs on a plugged-in Mac when awake, with a clear caveat that closed-lid sleep pauses scheduled runs.",
      },
    ],
  },
  {
    slug: "subagent-cost-simulator",
    name: "Subagent Fan-Out Cost Simulator",
    h1: "Subagent fan-out and runaway loop cost simulator",
    subhead: "Model multi-turn coding agent spend across parallel subagents, MCP tool-schema tax, prompt caching, and worst-case 3-hour runaway loops.",
    metaTitle: "Subagent Fan-Out & Runaway Loop Cost Simulator",
    browserTitle: "Subagent Fan-Out Cost Simulator | Hivra",
    metaDescription: "Estimate multi-turn coding agent cost with parallel subagent fan-out, MCP schema token tax, prompt caching, and 3-hour runaway loop risk. Free.",
    intro: {
      lede: "Spawning 4 parallel subagents looks neat in a terminal, until each child spins up its own context window and multiplies your token bill 4x to 6x.",
      body: [
        "Set your lead model, number of parallel subagents, turns per agent, connected MCP servers, and prompt-cache hit rate. Compare running all children on the lead model versus stepping subagents down to Haiku 5.5.",
        "The simulator also estimates a worst-case 3-hour unattended retry loop so you can see why flat-rate subscriptions or hard turn caps matter overnight.",
      ],
    },
    faqs: [
      {
        q: "Why do parallel subagents cost 3x to 6x more than a single coding agent?",
        a: "Each subagent opens an independent context window, re-reads system instructions and connected MCP tool schemas, and runs its own multi-turn loop before returning a short summary to the lead agent.",
      },
      {
        q: "How much does each connected MCP server add to token cost?",
        a: "Every connected MCP server injects its JSON tool schemas into the prompt on every single turn. A typical server adds roughly 500 to 1,500 tokens per turn, and complex servers can add several thousand tokens across every child agent.",
      },
      {
        q: "How much does routing subagents to Haiku 5.5 save?",
        a: "Using a frontier model for lead coordination while routing read-only search, lint, or review subagents to Claude Haiku 5.5 ($0.10 input / $0.50 output per MTok) typically cuts fan-out token spend by 60% to 80%.",
      },
      {
        q: "How does prompt caching affect multi-turn agent cost?",
        a: "Cached input reads are priced at roughly 10% of standard input rates on Anthropic and OpenAI. Keeping static instructions and tool schemas at the top of the prompt preserves high cache hit rates across turns.",
      },
      {
        q: "Why is a 3-hour runaway loop estimate included?",
        a: "On pay-per-token API keys with no spending cap, an unattended agent stuck retrying a broken test or failing MCP call overnight can burn tens or hundreds of dollars before morning.",
      },
      {
        q: "How do flat-rate subscriptions compare for 24/7 coding agents?",
        a: "Signing into Claude Code with a Claude subscription or Codex with a ChatGPT plan caps spend at the monthly subscription fee (hitting rolling window limits instead of an open API bill). Hivra hosts those CLIs on Linux computers from $9.99 a month for 2 vCPU and 4 GB, not paused for inactivity.",
      },
    ],
    faqCode: ["Haiku 5.5", "MCP", "10%"],
    relatedLinks: [
      { href: "/tools/prompt-cache-auditor", label: "Prompt-Cache Prefix Auditor" },
      { href: "/tools/claude-code-plan-calculator", label: "Claude Code Plan Calculator" },
      { href: "/tools/codex-pricing-calculator", label: "Codex Pricing Calculator" },
      { href: "/blog/cost-of-running-ai-agent", label: "The real cost of running an AI agent" },
    ],
    componentKey: "subagent-cost-simulator",
    primaryKeyword: "subagent token cost calculator",
    vendors: ["Anthropic", "OpenAI"],
    method: {
      heading: "How this subagent cost simulator models token burn",
      lastVerified: SUBAGENT_COST_FACTS.lastVerified,
      paragraphs: [
        {
          text: "Token list prices (Claude Sonnet 5.5, Opus 5.5, Haiku 5.5, and GPT-5 mini) and the 90% prompt-cache read discount come from Anthropic's and OpenAI's published API rate cards.",
          sources: [SUBAGENT_COST_FACTS.sources[0], SUBAGENT_COST_FACTS.sources[1]],
        },
        {
          text: "Each agent turn models 18,000 rolling context tokens, 1,400 output tokens, and 1,200 schema tokens per connected MCP server. Child subagents start with fresh contexts and are modeled at a 15-percentage-point lower cache hit rate than the lead agent.",
        },
        {
          text: "The 3-hour runaway estimate models a stuck retry loop across 4 concurrent workers (~120 turns per hour per worker) with degraded cache hits, showing the financial ceiling of uncapped API keys.",
        },
        {
          text: "All figures are transparent estimates, not vendor quotes. Everything runs locally in your browser with no server calls.",
        },
      ],
    },
    examples: [
      {
        title: "4 Sonnet 5.5 subagents with 4 MCP servers (same model)",
        inputs: "Claude Sonnet 5.5, 4 subagents, 20 turns, 4 MCP servers, 70% cache hit, same model",
        command: "Estimated single run: ~$3.40 (~5.4x single-agent baseline) | 3h runaway loop: ~$65+",
        result:
          "Shows how parallel fan-out multiplies single-agent spend and why uncapped overnight API loops need hard turn limits.",
      },
      {
        title: "Same fan-out with subagents stepped down to Haiku 5.5",
        inputs: "Claude Sonnet 5.5 lead, 4 Haiku 5.5 subagents, 20 turns, 4 MCP servers, 70% cache hit",
        command: "Estimated single run drops to ~$0.95 (saves ~$2.45 per run vs all-Sonnet)",
        result:
          "Keeping the lead agent on Sonnet while routing child workers to Haiku cuts fan-out spend by over 70%.",
      },
      {
        title: "Single agent with 0 subagents and 10 MCP servers",
        inputs: "Claude Opus 5.5, 0 subagents, 20 turns, 10 MCP servers, 70% cache hit",
        command: "Single run with 12,000 MCP schema tokens injected on every turn",
        result:
          "Highlights the permanent per-turn MCP tax even without spawning any subagents.",
      },
    ],
  },
  {
    slug: "prompt-cache-auditor",
    name: "Prompt-Cache Prefix Auditor",
    h1: "Prompt-cache prefix and context-rot auditor",
    subhead: "Audit a system prompt or AGENTS.md locally in your browser to catch cache-busting timestamps, estimate monthly savings, and reorder the prefix.",
    metaTitle: "Prompt-Cache Prefix & Context-Rot Auditor",
    browserTitle: "Prompt-Cache Prefix Auditor | Hivra",
    metaDescription: "Audit a system prompt or AGENTS.md locally in your browser to catch cache-busting timestamps, estimate monthly savings, and reorder the prefix.",
    intro: {
      lede: "Putting a single live timestamp or session UUID on line 1 of your system prompt invalidates prompt caching for every token below it.",
      body: [
        "Paste your system prompt, `AGENTS.md`, or tool prefix below (or load a sample preset). The auditor scans locally in your browser for dynamic cache-busters, calculates the exact cache-safe prefix percentage, and generates a reordered version with dynamic values moved to the end.",
        "Nothing you paste ever leaves your browser or enters shared URLs.",
      ],
    },
    faqs: [
      {
        q: "Why does one timestamp at the top of a system prompt break prompt caching?",
        a: "Anthropic and OpenAI prompt caches match exact byte-for-byte prefixes starting from token 0. If line 1 changes on every turn or session (such as Current time or a UUID), every static rule and tool schema below line 1 misses the cache.",
      },
      {
        q: "Where should dynamic runtime variables like dates or session IDs go?",
        a: "Place static system instructions, repository maps, and tool schemas first, then append changing values like timestamps, user IDs, or active branch names at the very bottom or inside the user message.",
      },
      {
        q: "How much can fixing prompt-cache prefix order save?",
        a: "Because cached input reads cost roughly 10% of standard input tokens, moving a cache-busting timestamp from line 1 to the bottom of a 40-turn session can cut prefix input costs by 70% to 85%.",
      },
      {
        q: "Does this auditor send my prompt text to Hivra or any third-party API?",
        a: "No. All pattern checks, token estimates, and prefix reordering run 100% locally in your browser. Share links only encode the dropdown preset and session counts.",
      },
      {
        q: "What causes context rot in long coding agent sessions?",
        a: "Oversized static rule files, verbose tool outputs, and missing stop conditions cause the context window to fill with stale failed-attempt text, degrading reasoning quality over long runs.",
      },
      {
        q: "How long should my static AGENTS.md or system prompt prefix be?",
        a: "Aim for concise, verifiable commands and hard rules under roughly 1,000 to 2,000 tokens, loading deeper docs only when a task actually needs them.",
      },
    ],
    faqCode: ["Current time", "10%"],
    relatedLinks: [
      { href: "/tools/agents-md-generator", label: "AGENTS.md & CLAUDE.md Generator" },
      { href: "/tools/subagent-cost-simulator", label: "Subagent Fan-Out Cost Simulator" },
      { href: "/blog/cost-of-running-ai-agent", label: "The real cost of running an AI agent" },
    ],
    componentKey: "prompt-cache-auditor",
    primaryKeyword: "prompt cache prefix auditor",
    vendors: ["Anthropic", "OpenAI"],
    method: {
      heading: "How this prompt-cache auditor checks your prefix",
      lastVerified: PROMPT_CACHE_FACTS.lastVerified,
      paragraphs: [
        {
          text: "Prefix-matching cache semantics and the 90% cached-read input discount follow Anthropic's prompt caching documentation and OpenAI's prompt caching guide.",
          sources: [PROMPT_CACHE_FACTS.sources[0], PROMPT_CACHE_FACTS.sources[1]],
        },
        {
          text: "The scanner checks each line sequentially for ISO dates/timestamps, live clock labels, UUIDs, and request/session ID patterns, measuring what percentage of the prompt precedes the first changing line.",
        },
        {
          text: "Monthly savings compare Turn 2..N prefix input cost at the current cache-safe fraction against a reordered 92%-cacheable prefix at the selected model's published input rate.",
        },
        {
          text: "All inspection and reordering happen client-side in JavaScript; zero pasted text is transmitted or stored.",
        },
      ],
    },
    examples: [
      {
        title: "ISO timestamp and UUID on lines 1 and 2",
        inputs: "busted-timestamp preset, Claude Sonnet 5.5, 40 turns, 60 sessions/mo",
        command: "Cache-safe prefix: 0% -> Reordered moves 2 dynamic lines under ## Runtime context (append last)",
        result:
          "Restores prompt-cache hits across turns 2 to 40 without changing a single rule in the prompt.",
      },
      {
        title: "Dynamic request ID plus 45 verbose tool rules",
        inputs: "bloated-mcp preset, Claude Sonnet 5.5, 40 turns, 60 sessions/mo",
        command: "Flags both line-1 cache break and missing stop condition",
        result:
          "Shows how moving the request ID down and adding a two-failure stop rule prevents both cache misses and retry-loop rot.",
      },
      {
        title: "Clean static prefix with runtime footer",
        inputs: "clean-cached preset, Claude Sonnet 5.5, 40 turns, 60 sessions/mo",
        command: "Cache-safe prefix: ~88% (Cache-safe)",
        result:
          "Confirms static rules sit ahead of changing context.",
      },
    ],
  },
  {
    slug: "agent-webhook-debugger",
    name: "Agent Webhook & HTTP Echo Debugger",
    h1: "Agent webhook and HTTP echo debugger",
    subhead: "Test webhooks with a keyless, zero-CAPTCHA HTTP echo endpoint (/api/public/echo), a zero-dependency local catcher, and an offline HMAC verifier.",
    metaTitle: "Agent Webhook Debugger & Keyless HTTP Echo API",
    browserTitle: "Agent Webhook & HTTP Echo Debugger | Hivra",
    metaDescription: "Test webhooks with a keyless, zero-CAPTCHA HTTP echo endpoint (/api/public/echo), zero-dependency local catcher, and offline HMAC-SHA256 verifier.",
    intro: {
      lede: "Most webhook test bins block coding agents behind CAPTCHAs or logins. Hit `/api/public/echo` directly from `curl` or your agent with no API key.",
      body: [
        "Fire a live test request right from this page, copy the `curl` command for GitHub, Stripe, or Telegram payloads, or spin up a zero-dependency Python 3 or Node.js local webhook catcher on your own machine.",
        "Use the offline Web Crypto HMAC-SHA256 verifier at the bottom to check webhook signatures without sending your signing secret to any server.",
      ],
      note: "/api/public/echo is stateless, stores nothing, caps bodies at 32 KiB (30 req/min per IP), and strips cookies, Authorization headers, and internal proxy headers before echoing.",
    },
    faqs: [
      {
        q: "Can an AI coding agent call /api/public/echo directly via curl without an API key?",
        a: "Yes. /api/public/echo accepts GET, POST, PUT, PATCH, and DELETE requests with no API key, no signup, and no CAPTCHA, returning structured JSON with sanitized headers, parsed JSON body, and raw SHA-256 digest.",
      },
      {
        q: "Does /api/public/echo store payloads or reflect session cookies?",
        a: "No. The endpoint is stateless and writes nothing to disk or a database. Cookie, Authorization, X-API-Key, and internal proxy headers are stripped before the JSON response is built.",
      },
      {
        q: "What are the rate and payload limits on /api/public/echo?",
        a: "Requests are capped at 32 KiB per body (returning HTTP 413 if larger) and 30 requests per minute per IP (returning HTTP 429 with Retry-After).",
      },
      {
        q: "How does the offline HMAC-SHA256 verifier protect my webhook secret?",
        a: "It uses the browser's built-in Web Crypto API (crypto.subtle) to compute the sha256 digest locally. Your signing secret never leaves your browser tab.",
      },
      {
        q: "When should I use the local Python or Node catcher instead of /api/public/echo?",
        a: "Use the local catcher on 127.0.0.1 when you want to inspect real webhook deliveries inside your own machine or test private payloads without sending them over the public internet.",
      },
      {
        q: "Can I host a persistent webhook receiver for my agent on Hivra?",
        a: "Yes. Hivra Linux computers start at $9.99 a month for 2 vCPU and 4 GB, not paused for inactivity, so your agent can run persistent listeners or background workers off your laptop.",
      },
    ],
    faqCode: ["/api/public/echo", "crypto.subtle", "32 KiB", "127.0.0.1"],
    relatedLinks: [
      { href: "/tools/agent-preflight", label: "Agent Environment Preflight Check" },
      { href: "/tools/headless-agent-daemon-builder", label: "Headless Agent Daemon Builder" },
      { href: "/blog/ai-agent-hosting-guide", label: "AI agent hosting guide" },
    ],
    componentKey: "agent-webhook-debugger",
    primaryKeyword: "agent webhook echo debugger",
    vendors: ["GitHub", "Stripe"],
    method: {
      heading: "How this webhook debugger and echo endpoint work",
      lastVerified: WEBHOOK_DEBUGGER_FACTS.lastVerified,
      paragraphs: [
        {
          text: "HMAC-SHA256 webhook signature formats (`sha256=` hex digests over raw request bytes) follow GitHub's webhook validation docs and Stripe's webhook signature documentation.",
          sources: [WEBHOOK_DEBUGGER_FACTS.sources[0], WEBHOOK_DEBUGGER_FACTS.sources[1]],
        },
        {
          text: "The public `/api/public/echo` route is a stateless Node.js handler that parses raw bytes, computes SHA-256, strips sensitive headers (`cookie`, `authorization`, `x-clerk-*`, `x-vercel-*`, `x-forwarded-*`), and enforces a 32 KiB body cap and 30 req/min per-IP rate limit.",
        },
        {
          text: "Local webhook catcher scripts use only standard library modules (`http.server` in Python 3 or `http`/`crypto` in Node.js) so agents can run them on any machine with zero `npm install` or `pip install`.",
        },
        {
          text: "The browser HMAC verifier runs strictly in Web Crypto (`crypto.subtle`) and never transmits your secret.",
        },
      ],
    },
    examples: [
      {
        title: "Agent smoke-testing a GitHub push payload via curl",
        inputs: "github-push preset -> POST https://hivra.cloud/api/public/echo?preset=github-push",
        command: 'curl -sS -X POST "https://hivra.cloud/api/public/echo?preset=github-push" -H "Content-Type: application/json" -d \'{"ref":"refs/heads/canary"}\'',
        result:
          "Returns HTTP 200 JSON with parsed payload, bodyBytes, sha256 digest, and sanitized headers with zero CAPTCHA friction.",
      },
      {
        title: "Spinning up a zero-dependency local Python 3 webhook catcher",
        inputs: "Python 3 runtime, port 8787",
        command: "python3 -c '... HTTPServer((\"127.0.0.1\", 8787), H).serve_forever()'",
        result:
          "Prints every POST's headers, SHA-256, and body to stdout locally on 127.0.0.1:8787.",
      },
      {
        title: "Verifying a webhook signature offline in the browser",
        inputs: "JSON payload + test signing secret + sha256 header",
        command: "Web Crypto HMAC-SHA256 computes expected sha256=<hex> locally",
        result:
          "Confirms whether your signature matches raw body bytes without exposing your secret to a remote server.",
      },
    ],
  },
  {
    slug: "agent-preflight",
    name: "Agent Environment Preflight Check",
    h1: "Agent environment preflight check",
    subhead: "Run one read-only bash preflight script (/preflight.sh) to check RAM, disk, tmux, CLIs, and TLS for Claude Code and Codex, then decode fixes here.",
    metaTitle: "Agent Environment Preflight Check (/preflight.sh)",
    browserTitle: "Agent Environment Preflight Check | Hivra",
    metaDescription: "Run one read-only bash preflight script (/preflight.sh) to check RAM, disk, tmux, CLIs, and TLS for Claude Code and Codex, then decode fixes here.",
    intro: {
      lede: "Before handing a fresh laptop, VPS, or container to Claude Code or Codex, verify RAM, disk, `tmux`, git identity, CLIs, and outbound TLS in one read-only command.",
      body: [
        "Run `curl -fsSL https://hivra.cloud/preflight.sh | bash` (or download and inspect it first). It prints a clean JSON or `--markdown` readiness report without ever reading `.env` contents, SSH keys, or credentials.",
        "Paste the JSON output below to get a 0 to 100 readiness score and exact fix commands for every blocker.",
      ],
      note: "/preflight.sh is strictly read-only. For .env files it checks filesystem permission bits only via stat and never reads file contents.",
    },
    faqs: [
      {
        q: "Does /preflight.sh read my .env file, SSH keys, or API tokens?",
        a: "No. The script is plain readable bash and never opens .env, ~/.ssh, or credential files. It only checks whether .env has world-readable permission bits via stat.",
      },
      {
        q: "Can an AI coding agent run /preflight.sh itself and parse the output?",
        a: "Yes. By default /preflight.sh prints clean JSON to stdout (or pass --markdown for a bullet summary), so an agent can audit a new host in a single command instead of running ten ad-hoc checks.",
      },
      {
        q: "Why does the preflight check flag 1 GB RAM machines as a blocker?",
        a: "Node.js builds, TypeScript typechecks, and parallel test runners routinely exceed 1 GB RAM and trigger the Linux OOM killer mid-task. At least 4 GB RAM is recommended for unattended coding agents.",
      },
      {
        q: "Why is tmux required for unattended runs?",
        a: "Without tmux, closing your terminal or losing SSH drops SIGHUP onto the running Claude Code or Codex process and kills the session.",
      },
      {
        q: "Should I inspect /preflight.sh before piping it to bash?",
        a: "Yes. The page includes a copyable inspect-first command (curl -fsSLO https://hivra.cloud/preflight.sh && less preflight.sh && bash preflight.sh) so you can read every line first.",
      },
      {
        q: "What if my laptop or low-RAM VPS fails multiple preflight checks?",
        a: "You can apply the fix commands listed in the report, or run your agent on a Hivra Linux computer starting at $9.99 a month for 2 vCPU and 4 GB, not paused for inactivity.",
      },
    ],
    faqCode: ["/preflight.sh", "--markdown", "tmux", "stat", "~/.ssh"],
    relatedLinks: [
      { href: "/tools/agent-survival-check", label: "Agent Survival Check" },
      { href: "/tools/headless-agent-daemon-builder", label: "Headless Agent Daemon Builder" },
      { href: "/tools/tmux-cheat-sheet", label: "tmux Cheat Sheet for AI Agents" },
      { href: "/blog/ai-agent-hosting-guide", label: "AI agent hosting guide" },
    ],
    componentKey: "agent-preflight",
    primaryKeyword: "ai coding agent environment preflight check",
    vendors: ["Anthropic", "OpenAI"],
    method: {
      heading: "How this agent preflight script and decoder work",
      lastVerified: PREFLIGHT_FACTS.lastVerified,
      paragraphs: [
        {
          text: "CLI binary checks (`claude`, `codex`), git author checks, and session survival requirements follow Anthropic's Claude Code setup docs, OpenAI's Codex CLI docs, and the Linux tmux manual.",
          sources: [PREFLIGHT_FACTS.sources[0], PREFLIGHT_FACTS.sources[1], PREFLIGHT_FACTS.sources[2]],
        },
        {
          text: "The hosted `/preflight.sh` route serves a transparent, read-only bash script that probes OS/arch, RAM, free disk, tool presence, outbound TLS reachability to `api.anthropic.com` and `api.openai.com`, and `.env` permission bits via `stat`.",
        },
        {
          text: "The browser decoder scores reports out of 100, subtracting 25 points per hard blocker (under 2 GB RAM, under 5 GB free disk, missing tmux on unattended runs, missing target CLI, world-readable `.env`) and 10 points per warning.",
        },
        {
          text: "Report decoding happens entirely in your browser; nothing you paste is sent to a server or added to shared links.",
        },
      ],
    },
    examples: [
      {
        title: "Fresh 4 GB Linux VPS missing tmux and git identity",
        inputs: "vps-missing-tmux sample, both CLIs, unattended mode",
        command: "Readiness score: 65/100 (1 blocker: install tmux; 1 warning: set git user.name/email)",
        result:
          "Flags the exact two commands needed before leaving an agent running overnight on a fresh VPS.",
      },
      {
        title: "1 GB container with world-readable .env and missing claude CLI",
        inputs: "low-ram-container sample, both CLIs, unattended mode",
        command: "Readiness score: 0/100 (5 blockers: 1 GB RAM, 3 GB disk, no tmux, no claude, chmod 600 .env)",
        result:
          "Catches OOM risk and exposed .env permissions before an agent touches the environment.",
      },
      {
        title: "16 GB macOS laptop for interactive daytime coding",
        inputs: "laptop-ready sample, both CLIs, interactive mode",
        command: "Readiness score: 100/100 (0 blockers, 0 warnings)",
        result:
          "Confirms the machine is ready for interactive sessions without unnecessary cloud spend.",
      },
    ],
  },
];

/**
 * Every tool the site shows. The agent tools join the six original ones only while
 * NEXT_PUBLIC_HIVRA_AGENT_TOOLS_ENABLED is on, so merging them is not launching them.
 */
export const TOOL_ENTRIES: ToolEntry[] = isAgentToolsEnabled() ? [...BASE_TOOL_ENTRIES, ...AGENT_TOOL_ENTRIES] : BASE_TOOL_ENTRIES;

export function getToolEntry(slug: string): ToolEntry | undefined {
  return TOOL_ENTRIES.find((entry) => entry.slug === slug);
}

/** Absolute site path of a tool page. */
export function toolPath(slug: string): string {
  return `/tools/${slug}`;
}

/** Social card served by app/tools/[slug]/opengraph-image.tsx (or the hub's). */
export function toolOgImage(slug?: string) {
  return {
    url: slug ? `/tools/${slug}/opengraph-image` : "/tools/opengraph-image",
    width: 1200,
    height: 630,
    alt: slug ? `${getToolEntry(slug)?.name ?? "Free tool"}, a free tool from Hivra` : "Free tools for running AI agents, from Hivra",
    type: "image/png",
  };
}

/** "Hivra is independent and is not affiliated with A, B or C." */
export function nonAffiliationLine(vendors: readonly string[]): string {
  if (vendors.length === 0) return "Hivra is independent.";
  const list =
    vendors.length === 1
      ? vendors[0]
      : `${vendors.slice(0, -1).join(", ")} or ${vendors[vendors.length - 1]}`;
  return `Hivra is independent and is not affiliated with ${list}.`;
}
