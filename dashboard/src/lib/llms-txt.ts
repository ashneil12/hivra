// Builder for the public /llms.txt — the emerging AI-crawler discovery
// convention (like robots.txt, but a curated plain-text map of the product for
// LLM agents/search). Pure string output: public marketing/docs links only, no
// auth, no tenant/instance/ops data. (#llms-txt)
//
// Kept separate from the route handler so the content is unit-testable in
// isolation, mirroring lib/changelog-rss.ts + app/changelog/rss.xml/route.ts.
//
// The $HIVRA sentences follow the token phase (token-phase-copy.ts). Dormant,
// the document is exactly what it was before the phase copy existed.
//
// `restricted` is the copy for a viewer the token geo-policy blocks (the route
// decides from the request country): no token sentence, no Tokenomics link, no
// token page link and no "no token" aside. Everything else is the same text.

import { getHivraTokenPhase, type HivraTokenPhase } from "@/lib/billing/token-registry";
import { NON_AFFILIATION_LINE, SITE_DESCRIPTION } from "@/lib/brand-description";
import { CONNECTED_SERVER_ELIGIBILITY, HOSTED_COMPUTE_NEEDS_PLAN_SHORT, HOSTED_COMPUTE_PAID_PLANS_DEFAULT, MONEY_BACK_GUARANTEE } from "@/lib/blog/plan-facts";
import { HOSTED_AI, hostedSizes } from "@/lib/pricing-facts";
import { HOSTED_COMPETITORS, hostedComparisonPath } from "@/lib/compare/hosted-competitors";
import { ECOSYSTEM_STAGES } from "@/lib/ecosystem-map";
import { SELF_HOST_QUICKSTART_URL } from "@/lib/public-project-links";
import { getTokenPhaseCopy } from "@/lib/token-phase-copy";
import { isAgentToolsEnabled } from "@/lib/tools/agent-tools-flag";

export interface LlmsTxtSection {
  heading: string;
  links: Array<{ label: string; path: string; note?: string }>;
}

// The curated public surfaces, grouped. Site-relative paths are resolved to
// absolute SITE_URL-based URLs by buildLlmsTxt; the source links are absolute
// GitHub URLs. Every link is a real public page.
export const PUBLIC_REPOSITORY_URL = "https://github.com/hivra-cloud/hivra";

/** "A", "A and B" or "A, B and C". */
function joinNames(names: readonly string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The products the /ecosystem page puts under "Next" (planned, not available), read
 * from the same module as the page so the two cannot name different products.
 */
const ECOSYSTEM_NEXT_NAMES = joinNames(
  ECOSYSTEM_STAGES.filter((stage) => stage.id === "next").flatMap((stage) => stage.products.map((product) => product.name)),
);

/**
 * The curated sections for a $HIVRA phase (only the Tokenomics note differs).
 * `restricted` leaves out the Tokenomics and Token rows.
 */
export function llmsTxtSections(
  phase: HivraTokenPhase = getHivraTokenPhase(),
  { restricted = false, tokenSurfaces = true, agentTools = isAgentToolsEnabled(), entryMonthlyCents, paidSleep = false }: {
    restricted?: boolean;
    tokenSurfaces?: boolean;
    agentTools?: boolean;
    entryMonthlyCents?: number;
    paidSleep?: boolean;
  } = {}
): readonly LlmsTxtSection[] {
  const { tokenomicsNote } = getTokenPhaseCopy(phase).llmsTxt;
  const sizes = hostedSizes(entryMonthlyCents);
  return [
    {
      heading: "Product",
      links: [
        { label: "Home", path: "/", note: "Launch an agent on a computer of its own, or start with a computer and use it yourself, on Hivra Cloud, your own server or self-hosted" },
        { label: "Linux sandboxes", path: "/sandboxes", note: "Compare gVisor isolation, persistent files and managed Light access with a full KVM computer" },
        { label: "Agent catalog", path: "/agents", note: "Available agents, where each one runs and how its model access works" },
        { label: "Set up from your coding agent", path: "/setup.md", note: "Step-by-step instructions for an AI coding agent (Claude Code, Codex, Cursor) to set its person up with an agent on Hivra, and to carry its current work over" },
        { label: "Complete agent handbook", path: "/agent-guide.md", note: "Full reference for any AI agent on Hivra capabilities, CLI, MCP, Shared Memory, Unified Agent Mesh, self-hosting and guiding a user step by step" },
        { label: "Pricing", path: "/pricing", note: `Self-host the open-source platform at no software cost, or use Hivra Cloud at ${sizes.map((size) => `${size.price} a month for ${size.cpu} vCPU and ${size.ramGb} GB of RAM`).join(" or ")}, with a ${MONEY_BACK_GUARANTEE}. The plan does not include AI usage. ${CONNECTED_SERVER_ELIGIBILITY}` },
        {
          label: "Free tools",
          path: "/tools",
          note: `Keep-awake commands, a tmux cheat sheet, Claude Code plan and limit-reset calculators, Codex pricing calculator, permissions risk check, Mac mini vs cloud cost calculator, AGENTS.md and CLAUDE.md generator, headless agent daemon builder, subagent fan-out cost simulator, prompt-cache prefix auditor, agent webhook debugger, agent environment preflight check, agent survival check and AI agent hosting cost calculator${agentTools ? ", plus the 7 Free Agent Tools (Hermes vs OpenClaw agent picker, AI agent running cost calculator, free and cheap models table, AI agent jobs library, Telegram and Discord bot setup, AI agent security checklist and SOUL.md generator)" : ""}. Free, with no signup`,
        },
        { label: "Claude Code plan calculator", path: "/tools/claude-code-plan-calculator", note: "Compares Anthropic Pro ($20), Max 5x ($100), Max 20x ($200) and estimated API list price for your weekly Claude Code schedule" },
        { label: "Codex pricing calculator", path: "/tools/codex-pricing-calculator", note: "Compares ChatGPT Free, Go, Plus ($20), Pro 100, Pro 200, Pro 500 and API keys for OpenAI Codex by surface and speed mode" },
        { label: "Claude Code and Codex permissions check", path: "/tools/claude-code-permissions-check", note: "Checks the blast radius of skip-permissions or Codex bypass mode and generates an example settings.json or sandbox command" },
        { label: "Mac mini vs cloud agent cost calculator", path: "/tools/mac-mini-vs-cloud-cost", note: "Compares 12 to 36 month cost and break-even of buying a home Mac mini against an always-on Hivra Linux computer" },
        { label: "AGENTS.md and CLAUDE.md generator", path: "/tools/agents-md-generator", note: "Generates a concise AGENTS.md and optional CLAUDE.md pointer with stack commands, unattended PR rules and guardrails" },
        { label: "Headless agent daemon builder", path: "/tools/headless-agent-daemon-builder", note: "Builds a flock-guarded wrapper script and systemd timer, launchd plist or crontab schedule for unattended Claude Code or Codex CLI runs" },
        { label: "Subagent fan-out cost simulator", path: "/tools/subagent-cost-simulator", note: "Simulates multi-turn coding agent cost across parallel subagents, MCP tool-schema tax, prompt caching and worst-case 3-hour runaway loops" },
        { label: "Prompt-cache prefix auditor", path: "/tools/prompt-cache-auditor", note: "Audits a system prompt or AGENTS.md locally in the browser to flag cache-busting timestamps, estimate savings and reorder the prefix" },
        { label: "Agent webhook and HTTP echo debugger", path: "/tools/agent-webhook-debugger", note: "Pairs a keyless, zero-CAPTCHA HTTP echo endpoint with a local Python/Node catcher and offline HMAC-SHA256 verifier" },
        { label: "Agent environment preflight check", path: "/tools/agent-preflight", note: "Provides a read-only bash preflight script (/preflight.sh) and JSON report decoder checking RAM, disk, tmux, CLIs and outbound TLS" },
        { label: "Agent survival check", path: "/tools/agent-survival-check", note: "Scores whether an AI coding agent survives lid close, SSH drops, crashes and reboots, with free fixes first" },
        { label: "AI agent hosting cost calculator", path: "/tools/ai-agent-hosting-cost-calculator", note: "Compares 12-month DIY VPS cost (server plus your hours) against a managed Hivra computer" },
        { label: "Claude Code limit reset calculator", path: "/tools/claude-code-limit-reset-calculator", note: "Estimates when a rolling five-hour Claude Code window closes on your local clock, with offline .ics calendar export" },
        { label: "Keep a Mac awake (caffeinate)", path: "/tools/keep-mac-awake", note: "Builds the caffeinate (macOS) or systemd-inhibit (Linux) command that keeps a laptop awake while an agent runs, and lists what it does not cover" },
        { label: "tmux cheat sheet", path: "/tools/tmux-cheat-sheet", note: "tmux commands and keys with copy buttons, plus running AI coding agents in named sessions" },
        ...(agentTools
          ? [
              { label: "Hermes vs OpenClaw agent picker", path: "/tools/hermes-vs-openclaw", note: "Six questions to choose between Hermes, OpenClaw, Agent Zero, Claude Code and Codex, with the tradeoffs stated" },
              { label: "AI agent running cost calculator", path: "/tools/ai-agent-running-cost-calculator", note: "Monthly cost of one always-on agent split into server, model usage and your own time" },
              { label: "Free and cheap models for AI agents", path: "/tools/best-free-models-for-ai-agents", note: "A filterable table of tool-calling models with prices, context size and privacy" },
              { label: "AI agent jobs library", path: "/tools/ai-agent-use-cases", note: "Forty copy-and-paste jobs to hand an AI agent, with schedules and what each needs connected" },
              { label: "Telegram and Discord bot setup", path: "/tools/telegram-discord-bot-setup", note: "Step-by-step bot creation, a credential format check and a Discord invite link builder" },
              { label: "AI agent security checklist", path: "/tools/ai-agent-security-checklist", note: "Twelve checks for a self-run agent, with the fix for each" },
              { label: "SOUL.md generator", path: "/tools/soul-md-generator", note: "Builds a SOUL.md for Hermes or OpenClaw from a short form" },
            ]
          : []),
        { label: "Ecosystem", path: "/ecosystem", note: "What is available now, what is planned next and then, and what is still research, with the status of each product" },
        { label: "Features", path: "/features", note: "Persistent memory, browser automation, scheduled tasks and several agents on one account, and which agent and plan each depends on" },
        { label: "About", path: "/about", note: "What Hivra is, what it does today and what it is not, its open source code, what it costs, where it is going and how to contact it" },
        { label: "Why I'm building Hivra", path: "/why-hivra", note: "The founder's note on why AI agents need separate computers, meaningful limits and infrastructure people can inspect" },
        { label: "Compare", path: "/compare", note: "Compare personal agent hosting, sandbox services and self-hosting" },
        { label: "Best OpenClaw hosting", path: "/compare/best-openclaw-hosting", note: "Compare Hivra Cloud, a connected Proxmox server, a DIY VPS and managed OpenClaw hosts" },
      ],
    },
    {
      heading: "Hosted plans and comparisons",
      links: [
        ...sizes.map((size) => ({
          label: `Hivra Cloud: ${size.cpu} vCPU and ${size.ramGb} GB RAM`,
          path: `/pricing#cloud-${size.planKey}`,
          note: `${size.price} USD a month for ${size.cpu} vCPU and ${size.ramGb} GB of RAM in a plan-level pool with ${size.storageGb} GB SSD storage. Full virtual machine hosting. ${paidSleep ? "Stays on by default. Supported owner access wakes eligible computers with idle sleep turned on." : "Stays on when you close your browser."} ${HOSTED_AI}`,
        })),
        ...HOSTED_COMPETITORS.map((provider) => ({
          label: `Hivra vs ${provider.name}`,
          path: hostedComparisonPath(provider.slug),
          note: `${provider.description} Source checked ${provider.checked}.`,
        })),
      ],
    },
    ...(tokenSurfaces ? [    {
      heading: "Papers",
      links: [
        { label: "Litepaper", path: "/LITEPAPER.md", note: "The short version of what Hivra is building and why" },
        { label: "White paper", path: "/WHITEPAPER.md", note: "The long-form design and security paper" },
        ...(restricted
          ? []
          : [
              { label: "Tokenomics", path: "/TOKENOMICS.md", note: tokenomicsNote },
              { label: "Token", path: "/token", note: "The canonical contract page. Check token addresses here and nowhere else" },
            ]),
      ],
    }] : []),
    {
      heading: "Source and self-hosting",
      links: [
        { label: "Source code", path: PUBLIC_REPOSITORY_URL, note: "The open source repository" },
        { label: "Self-host quickstart", path: SELF_HOST_QUICKSTART_URL, note: "Run the single-operator platform on your own hardware with Docker Compose" },
      ],
    },
    {
      heading: "Updates",
      links: [
        { label: "Docs", path: "/docs", note: "How to launch, open and update an agent, with a page for every supported agent and computer" },
        { label: "Blog", path: "/blog", note: "Guides and explainers on AI agents, hosting, and memory" },
        { label: "Changelog", path: "/changelog", note: "A dated shipping history of notable changes: new features, fixes, upstream syncs and infrastructure work. Not a promise of future features" },
        { label: "Changelog RSS feed", path: "/changelog/rss.xml", note: "Subscribe to product ships" },
        { label: "Roadmap", path: "/roadmap", note: "What is available today, what is planned next and then, what is still research and what happened to the original 2026 plan" },
      ],
    },
    {
      heading: "Status",
      links: [
        { label: "Status", path: "/status", note: "Live status of the public pages, checked from your browser in real time" },
        { label: "Stats", path: "/stats", note: "A live, dated count of the agents and computers launched on Hivra, with a 30-day chart when one is available" },
      ],
    },
    {
      heading: "Legal",
      links: [
        { label: "Security", path: "/security", note: "How to report a vulnerability privately, which versions receive fixes and the limits of the agent security model" },
        { label: "Privacy", path: "/privacy" },
        { label: "Terms", path: "/terms" },
      ],
    },
  ];
}

function absoluteUrl(siteUrl: string, path: string): string {
  if (path === "/") return siteUrl;
  if (path.startsWith("https://")) return path;
  return `${siteUrl}${path}`;
}

// Serialises the curated sections into a well-formed llms.txt document:
// an H1 product line, a short '> ' blurb, then Markdown link sections.
export function buildLlmsTxt({
  siteUrl,
  phase = getHivraTokenPhase(),
  restricted = false,
  tokenSurfaces = true,
  agentTools = isAgentToolsEnabled(),
  entryMonthlyCents,
  paidSleep,
}: {
  siteUrl: string;
  phase?: HivraTokenPhase;
  restricted?: boolean;
  /** False while HIVRA_NEW_TOKEN_SURFACES is off: no papers section, no token sentence. */
  tokenSurfaces?: boolean;
  agentTools?: boolean;
  entryMonthlyCents?: number;
  paidSleep?: boolean;
}): string {
  const lines: string[] = [];
  const entry = hostedSizes(entryMonthlyCents)[0];
  const hostedCompute = restricted || !tokenSurfaces ? HOSTED_COMPUTE_PAID_PLANS_DEFAULT : HOSTED_COMPUTE_NEEDS_PLAN_SHORT;

  lines.push("# Hivra");
  lines.push("");
  lines.push(`> ${SITE_DESCRIPTION}`);
  lines.push("");
  lines.push(
    `Examples of agents you can launch on Hivra Cloud: Claude Code, Codex, Hermes, Agent Zero, OpenClaw, Aeon and DeepSeek Harness (alpha). You can also launch an Ubuntu computer and use it yourself. Hermes runs on Hivra Cloud (paid plan) or on a connected Proxmox server ($0 with your own Venice API key or native provider setup and provisioner release 2026.11.12.1 or later). DeepSeek Harness runs on Hivra Cloud (paid plan) or on a connected Proxmox server ($0 with your own Venice API key and provisioner release 2026.11.10.5 or later). OpenBot and Nuphos run on Hivra Cloud (paid plan) or on a connected Proxmox server ($0 with an eligible provisioner; OpenBot also needs your own CopilotKit Intelligence key; Nuphos uses your own Nuphos and Claude sign-ins). ${hostedCompute} Paid Hivra Cloud plans start at ${entry.price} a month for ${entry.cpu} vCPU and ${entry.ramGb} GB of RAM. You can also self-host the platform on your own server with Docker Compose, with no Hivra account${restricted ? "" : " and no token"}.`
  );
  lines.push("");
  lines.push(
    `Also offered, with conditions: Omarchy (prepared computer), and Windows on your own server with your licensed image (your own Proxmox host and your own licensed ISO). Coming next, planned and not yet available: ${ECOSYSTEM_NEXT_NAMES} on the ecosystem map. We also intend to explore an Orchestrator, macOS computers where technically and legally feasible, and custom images.${restricted || !tokenSurfaces ? "" : ` ${getTokenPhaseCopy(phase).llmsTxt.tokenStatus}`}`
  );
  lines.push("");
  lines.push(NON_AFFILIATION_LINE);
  lines.push("");

  for (const section of llmsTxtSections(phase, { restricted, tokenSurfaces, agentTools, entryMonthlyCents, paidSleep })) {
    lines.push(`## ${section.heading}`);
    lines.push("");
    for (const link of section.links) {
      const url = absoluteUrl(siteUrl, link.path);
      lines.push(link.note ? `- [${link.label}](${url}): ${link.note}` : `- [${link.label}](${url})`);
    }
    lines.push("");
  }

  // Single trailing newline.
  return `${lines.join("\n").trimEnd()}\n`;
}
