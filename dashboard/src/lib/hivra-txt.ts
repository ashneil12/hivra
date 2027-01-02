/**
 * Dynamic plain-text product overview builder for `/hivra.txt`.
 *
 * Pure fiat (zero token/crypto language regardless of country or feature flag),
 * zero em/en dashes, zero software license names, zero internal runtime jargon,
 * and strictly aligned with `docs/STATUS.md` and `SUITE_TIER_QUOTAS`.
 */

import { MONEY_BACK_GUARANTEE } from "@/lib/blog/plan-facts";
import { PUBLIC_REPOSITORY_URL } from "@/lib/llms-txt";
import { SELF_HOST_QUICKSTART_URL } from "@/lib/public-project-links";
import { SITE_URL } from "@/lib/seo-urls";
import { PAYG_SANDBOX_SUMMARY, SUITE_TIER_QUOTAS } from "@/lib/suite-tier-quotas";

export const HIVRA_TXT_UPDATED_AT = "2027-01-02";

export interface BuildHivraTxtOptions {
  siteUrl?: string;
  rootInstallerEnabled?: boolean;
  paidSleep?: boolean;
  updatedAt?: string;
}

function trimTrailingSlash(url: string): string {
  let out = url;
  while (out.endsWith("/")) {
    out = out.slice(0, -1);
  }
  return out;
}

export function buildHivraTxt({
  siteUrl = SITE_URL,
  rootInstallerEnabled = false,
  paidSleep = false,
  updatedAt = HIVRA_TXT_UPDATED_AT,
}: BuildHivraTxtOptions = {}): string {
  const base = trimTrailingSlash(siteUrl);
  const { free, prime, pro, max } = SUITE_TIER_QUOTAS;

  const quickLinks = [
    `  Download desktop app:  ${base}/download`,
    ...(rootInstallerEnabled
      ? [
          `  CLI quick install:     curl -fsSL ${base} | sh`,
          `  Inspect installer:     ${base}/install.sh`,
        ]
      : []),
    `  CLI quickstart:        npm install -g @hivra/cli && hivra setup`,
    `  MCP discovery:         ${base}/.well-known/mcp/server-card.json`,
    `  Agent setup guide:     ${base}/setup.md`,
    `  Self-host quickstart:  ${SELF_HOST_QUICKSTART_URL}`,
    `  Pricing:               ${base}/pricing`,
    `  Docs:                  ${base}/docs`,
    `  Crawler index:         ${base}/llms.txt`,
    `  GitHub:                ${PUBLIC_REPOSITORY_URL}`,
  ];

  const sleepLine = paidSleep
    ? "  persistent files (plus idle sleep on supported paid cloud computers)."
    : "  persistent files.";

  return [
    "Hivra",
    base,
    `Updated: ${updatedAt}`,
    "",
    "A computer for you and your AI agents. Run agents free on your own machines",
    "first ($0 Hivra fee; bring your own AI keys or subscriptions), and burst into",
    "Hivra Cloud sandboxes or 24/7 cloud computers when you need extra capacity.",
    "",
    ...quickLinks,
    "",
    "",
    "WHAT HIVRA IS",
    "Hivra is an open-source computer and workspace platform for AI agents and",
    "people. One membership brings together four layers:",
    "- Always-on isolated cloud computers and fast isolated cloud sandboxes with",
    sleepLine,
    "- Open-source CLI tools including Hivra Memory (1,000 hosted memories free,",
    "  uncapped locally via CLI), Hivra Drive (persistent versioned workspaces",
    "  with local sync and optional Hivra Cloud sync), and Hivra Mesh (uncapped",
    "  LAN peer-to-peer transfers plus optional cloud relay). Additional standalone",
    "  CLI packages are rolling out on GitHub.",
    "- Desktop clients for macOS (0.3.0, signed and notarized), Windows (0.1.1,",
    "  x64 installer, currently unsigned so Windows SmartScreen may prompt), and",
    "  Linux (0.1.1, AppImage and .deb), plus browser access. Desktop apps are",
    "  clients for Hivra, not hosted macOS or Windows computers.",
    "- Specialist harnesses included with paid plans as access opens: Hivra Design",
    "  (Coming Soon) and Hivra GTM (Coming Soon; unified Social, Signal, and SEO",
    "  workflows).",
    "",
    "",
    "WHO USES HIVRA",
    "- Non-developers: Open the Hivra web dashboard or native desktop app and",
    "  launch an isolated cloud computer or sandbox straight from the browser,",
    "  with zero Docker, Proxmox, or terminal setup required.",
    "- Developers and teams: Use the dashboard Developer section, install @hivra/cli",
    "  (with built-in MCP tools), self-host on your own hardware or connect a",
    "  Proxmox or Ubuntu server, or launch parallel cloud sandboxes with",
    "  persistent files.",
    "",
    "",
    "WHERE HIVRA FITS",
    "- Versus sandbox-only APIs (such as E2B or Modal): Hivra includes both",
    "  ephemeral-style parallel cloud sandboxes and full permanent cloud computers",
    "  with mounted Hivra Drive storage and shared Hivra Memory under one plan.",
    "- Versus local-only desktop wrappers (such as Conductor or Codync): Hivra",
    "  gives agents a dedicated 24/7 cloud computer that keeps working after your",
    "  laptop closes, while still letting you self-host or connect your own server.",
    "",
    "",
    "THREE WAYS TO RUN HIVRA",
    "1. On your laptop ($0/mo): Install the free desktop client (macOS, Windows,",
    "   Linux) and run standalone local CLI tools (local Hivra Memory, local",
    "   Hivra Drive sync, uncapped LAN peer-to-peer Hivra Mesh).",
    "2. On your own server ($0/mo): Self-host the open-source core with Docker",
    "   Compose (no Hivra account required), or sign in free on hivra.cloud and",
    "   connect your own Proxmox VE server (for full agents and Ubuntu Desktop) or",
    "   Ubuntu server (for Linux Sandbox).",
    `3. On Hivra Cloud (from ${prime.priceLabel}): Launch dedicated permanent cloud compute`,
    "   and fast isolated cloud sandboxes straight from the browser, with zero",
    "   Docker or Proxmox setup and encrypted Hivra Drive cloud sync.",
    "",
    "",
    "SUPPORTED AGENTS AND COMPUTERS",
    "Agents available to launch:",
    "- Claude Code, Codex, OpenClaw, Agent Zero, Aeon: Hivra Cloud or your own",
    "  connected Proxmox VE server.",
    "- Hermes: Hivra Cloud only (official unmodified Hermes Agent).",
    "- DeepSeek Harness (alpha): Hivra Cloud paid plans on eligible hosts.",
    "- OpenBot and Nuphos: Hivra Cloud paid plans where enabled (own keys/logins).",
    "",
    "Computers and sandboxes:",
    "- Ubuntu Desktop: Hivra Cloud or your own connected Proxmox VE server.",
    "- Linux computer (headless Ubuntu): Hivra Cloud paid plans.",
    "- Cloud sandboxes: Isolated persistent Linux shells on a connected Ubuntu",
    "  server, Free accounts with prepaid pay-as-you-go sandbox credits ($10",
    "  minimum top-up, up to 4 concurrent sandboxes / 4 vCPU / 8 GB pool), or",
    "  Hivra Cloud paid plans.",
    "- Omarchy: Prepared computer on Hivra Cloud paid plans (subject to slots).",
    "- Windows: Your own connected Proxmox VE server with your own licensed",
    "  Windows ISO only. Hivra-managed Windows is not offered.",
    "- Hosted macOS computers: Not offered (planned only).",
    "",
    `Full catalog and availability details: ${base}/agents`,
    "",
    "",
    "BRING YOUR OWN AI ACCOUNTS OR KEYS",
    "Memberships cover compute, storage, and platform tooling, not recurring AI",
    "model credits. Bring your own Claude, OpenAI/ChatGPT, Gemini, Venice, or",
    "other supported account or API key with zero markup, or buy optional Hivra",
    "credits where supported. Hivra is not affiliated with Anthropic, OpenAI,",
    "Google, or Nous Research.",
    "",
    "",
    "PRICING (USD, MONTHLY)",
    "Individual memberships on Prime and Pro, team drives on Max, and zero",
    `per-seat fees when self-hosting on your own hardware. ${MONEY_BACK_GUARANTEE}`,
    "across paid plans. All paid plans include Hivra Design (Coming Soon) and",
    "Hivra GTM (Coming Soon) as access opens.",
    "",
    `  ${free.label}   ${free.priceLabel}      ${free.computeSummary}.`,
    `                    ${free.memoryQuota}, ${free.driveQuota}, ${free.meshCloudQuota}.`,
    `                    ${free.sandboxCreditSummary}.`,
    "",
    `  ${prime.label}  ${prime.priceLabel}  ${prime.computeSummary}`,
    `                    ${prime.sandboxCreditSummary}`,
    `                    ${prime.driveQuota}, ${prime.memoryQuota}, ${prime.meshCloudQuota}`,
    "",
    `  ${pro.label}    ${pro.priceLabel}     ${pro.computeSummary}`,
    `                    ${pro.sandboxCreditSummary}`,
    `                    ${pro.driveQuota}, ${pro.memoryQuota}, ${pro.meshCloudQuota}`,
    "",
    `  ${max.label}    ${max.priceLabel}     ${max.computeSummary}`,
    `                    ${max.sandboxCreditSummary}`,
    `                    ${max.driveQuota}, ${max.memoryQuota}, ${max.meshCloudQuota}`,
    "",
    PAYG_SANDBOX_SUMMARY,
    "",
    `Full pricing and VPS cost estimator: ${base}/pricing`,
    "",
    "",
    "SELF-HOSTED OR HIVRA CLOUD",
    `                     Self-hosted / Own Server     Hivra Cloud (from ${prime.priceLabel})`,
    "Who runs it          You, on your own server      Hivra, on isolated cloud hosts",
    "Agents run on        Your Proxmox/Linux server    Hivra Cloud or your servers",
    "Account required     No (Docker Compose)          Yes (Free for own server;",
    "                                                  paid plan for Hivra compute)",
    "AI models            Your own accounts or keys    Your own accounts, keys, or",
    "                                                  optional Hivra credits",
    "Always-on 24/7       While your server stays up   Yes, with persistent files",
    `Cost                 $0                           $0 on your own server;`,
    `                                                  Prime ${prime.priceLabel}, Pro ${pro.priceLabel}, Max ${max.priceLabel}`,
    "",
    "",
    "SECURITY",
    "- Isolated cloud computers and isolated cloud sandboxes.",
    "- API keys stay in Hivra's vault or on your own hardware, never in chat logs.",
    `- Security model and vulnerability disclosure: ${base}/security`,
    "",
    "",
    "HIVRA ENTERPRISE",
    "Private custom AI models trained and fine-tuned for your workflow, paired",
    "with isolated cloud workspaces and deterministic verification software.",
    "Starts with a fixed-fee 2-week benchmark sprint on your own data (GBP 2,500",
    "founding pilot / GBP 5,000 to GBP 10,000 standard).",
    `Details: ${base}/enterprise`,
    "Book:    https://cal.com/hivra/enterprise",
    "",
    "",
    "AGENT AND STATUS LINKS",
    `- Complete agent & MCP handbook: ${base}/agent-guide.md`,
    `- Canonical naming & factual rules: ${base}/ai-instructions`,
    `- Live status & changelog: ${base}/status | ${base}/changelog`,
    "",
  ].join("\n");
}
