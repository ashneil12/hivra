// Homepage copy, in one place so the visible page, the FAQPage JSON-LD and the
// copy tests all read the same strings.
//
// SEO and conversion pass approved by Ash (2026-12-01). Rules this copy keeps
// (tested in __tests__/home-copy.test.ts):
// - Prices, sizes and the guarantee come from lib/blog/plan-facts.ts and
//   app/pricing/pricing-content.ts, so they move with checkout. The guarantee
//   is always "7-day money-back guarantee on card payments".
// - "Free" never means free compute: the free account runs on a server the
//   person provides and pays for. Holder-funded access is separate.
// - A promised login always carries "subject to the provider's terms".
// - No unlimited or counted agents, no speed promises, no complete-security
//   claim, and no starter credit until it is active. Copy may link the live
//   open-source repository (never say "public domain" or name the licence).
// - Agents keep their own interfaces; nothing promises a generic chat.

import {
  ENTRY_PLAN_PRICE,
  ENTRY_PLAN_SIZE,
  LARGER_PLAN_PRICE,
  LARGER_PLAN_SIZE,
  MONEY_BACK_GUARANTEE,
  PLAN_DISPLAY,
} from "@/lib/blog/plan-facts";
import { HOSTED_SIZES, SELF_HOST_SOURCE_URL } from "@/lib/pricing-facts";
import { buildLaunchHref } from "@/lib/hivra/launch-navigation";
import { PUBLIC_START_HREF } from "@/lib/public-start";

export { SELF_HOST_SOURCE_URL };

/** Launch destination for starting a new agent (also pinned by litepaper-launch.test.ts). */
export const AGENT_LAUNCH_HREF = "/dashboard/launch?kind=agent&start=1";

export function computerLaunchHref(profile: "ubuntu-desktop" | "windows" | "omarchy"): string {
  return `/dashboard/launch?kind=computer&start=1&profile=${profile}`;
}

/**
 * Send signed-out visitors straight to /sign-up with their exact Launch target
 * preserved in redirect_url (avoiding Clerk's /sign-in detour and keeping the
 * chosen agent or computer). Signed-in visitors go straight to Launch.
 */
export function publicLaunchHref(launchHref: string, isSignedIn = false): string {
  return isSignedIn ? launchHref : `/sign-up?redirect_url=${encodeURIComponent(launchHref)}`;
}

export const GUARANTEE_LINE = `${MONEY_BACK_GUARANTEE}.`;

/** The approved stays-on wording (no full stop, so a sentence can carry on from it). */
export const STAYS_ON = "A paid Hivra Cloud computer stays on and is not paused for inactivity";

/** The first screen. */
export const HERO = {
  titleLead: "Give your",
  titleWord: "AI agent",
  titleTail: "a computer of its own.",
  subhead:
    "Close your laptop and let Claude Code, Codex, Hermes and OpenClaw keep working on isolated cloud computers instead of your daily machine. Keep your files separate, verify real browser and test runs, and run on Hivra Cloud or your own server.",
  primary: "Launch an agent",
  secondary: "See how Hivra works",
  secondaryHref: "#how",
  /** Three short trust points under the buttons, in this order (one icon each in Hero.tsx). */
  proof: ["Isolated cloud computer per agent", "Verified browser and test receipts", "Hivra Cloud or your own server"],
} as const;

/** Straight under the hero: why the agent gets a computer of its own. */
export const SEPARATE = {
  title: "Your agent needs a real machine.",
  titleTail: "It doesn't need yours.",
  paragraphs: [
    "Capable agents run shell commands, install packages, browse logged-in sites and edit code. That's why they're useful.",
    "Your daily laptop holds your SSH keys, browser sessions, personal files and client work. One stray command reaches all of it, and closing the lid puts the machine to sleep.",
    "Hivra puts each agent on a separate cloud computer built for the job. Give it the repo it needs, watch its screen from any browser, and step in whenever you want.",
  ],
  comparison: {
    laptop: {
      label: "On your laptop",
      items: [
        "Shares disk with personal files and SSH keys",
        "Browser holds your signed-in accounts",
        "Goes to sleep when you shut the lid",
      ],
    },
    hivra: {
      label: "On a Hivra computer",
      items: [
        "Isolated cloud VM with its own disk",
        "Only the repo and AI key you hand it",
        "Paid Hivra Cloud stays on when your laptop closes",
      ],
    },
  },
} as const;

/**
 * The live count beside the hero: label and link only; the number and date come
 * from the server. The count is the get_agents_deployed_stats RPC, which counts
 * every agent and every computer that provisioned (archived ones included), so
 * the label says both.
 */
export const AGENTS_STAT = {
  label: "agents and computers launched on Hivra",
  asOf: "As of",
  link: "Full stats",
  href: "/stats",
} as const;

export interface HomeAgent {
  id: "claude-code" | "codex" | "hermes" | "openclaw" | "agent-zero";
  name: string;
  role: string;
  line: string;
  /** A second paragraph under the line, such as how the agent signs in. */
  detail?: string;
  /** A limit worth seeing before the click, shown in italics under the description. */
  note?: string;
  /** A short label on the card's top edge. Only the one agent most people should start with carries it. */
  badge?: string;
  href: string;
  /** Canonical SEO guide page for this agent. */
  detailsHref: string;
  detailsLabel: string;
  /** Illustrative activity for the card's small screen. */
  screen: string[];
}

export const AGENTS_SECTION = {
  title: "Pick your agent.",
  titleTail: "We give it a computer.",
  intro: "Choose the agent you already trust. Each one gets its own isolated environment, persistent files and native interface.",
  compare: "Compare all agents",
  compareAlternatives: "Compare Hivra vs alternatives",
  compareAlternativesHref: "/compare",
  screensNote: "Card screens are illustrations.",
} as const;

export const HOME_AGENTS: HomeAgent[] = [
  {
    id: "hermes",
    name: "Hermes Agent",
    role: "Research and automation",
    line: "Research topics, browse the web, automate repeat tasks and keep memory across runs on its own computer.",
    badge: "Recommended",
    href: buildLaunchHref({ start: true, profile: "hermes" }),
    detailsHref: "/agents/hermes",
    detailsLabel: "Read guide",
    screen: ["hermes › compare these pages", "reading the sources", "✓ Saved notes/pricing.md"],
  },
  {
    id: "claude-code",
    name: "Claude Code",
    role: "Coding with Claude",
    line: "Build features, fix bugs and run test suites in an isolated cloud environment, off your laptop.",
    detail: "Sign in with your Claude account, subject to the provider's terms, or use Hivra credits where supported.",
    href: buildLaunchHref({ start: true, profile: "claude-code" }),
    detailsHref: "/agents/claude-code",
    detailsLabel: "Read guide",
    screen: ["> fix the flaky auth test", "● Editing src/auth.ts", "✓ Tests pass"],
  },
  {
    id: "codex",
    name: "OpenAI Codex",
    role: "Coding with Codex",
    line: "Write, debug and test code on a dedicated cloud computer without exposing your local machine.",
    detail: "Sign in with your ChatGPT account, subject to the provider's terms, or use a supported API key.",
    href: buildLaunchHref({ start: true, profile: "codex" }),
    detailsHref: "/agents/codex",
    detailsLabel: "Read guide",
    screen: ["› add rate limiting", "• Writing middleware/limit.ts", "✓ Ready for review"],
  },
  {
    id: "openclaw",
    name: "OpenClaw",
    role: "Your agent in your messaging apps",
    line: "Message your agent from supported chat apps while every command runs on a separate computer.",
    href: buildLaunchHref({ start: true, profile: "openclaw" }),
    detailsHref: "/agents/openclaw",
    detailsLabel: "Read guide",
    screen: ["openclaw › sort today's messages", "drafting replies", "✓ Waiting for you"],
  },
  {
    id: "agent-zero",
    name: "Agent Zero",
    role: "For more involved tasks",
    line: "Hand over multi-step work and let it plan, run tools and report back on its own screen.",
    href: buildLaunchHref({ start: true, profile: "agent-zero" }),
    detailsHref: "/agents/agent-zero",
    detailsLabel: "Read guide",
    screen: ["a0 › write the weekly report", "planning 3 steps", "✓ Report ready"],
  },
];

export interface ToolboxCapability {
  id: string;
  tag: string;
  title: string;
  command: string;
  body: string;
}

/** Built-in capabilities on every Hivra computer and local-first CLI. Anchor #toolbox. */
export const TOOLBOX = {
  title: "Built into every Hivra computer.",
  titleTail: "Local first, cloud when you need it.",
  intro:
    "Everything a bare server does not give you: shared memory across chats, verified browser and test proof, and dedicated cloud computers when you close your laptop. Local tools work offline with no account required.",
  installCommand: "hivra setup",
  installNote: "Local memory and QA run offline with no account. Run hivra login only when launching cloud computers.",
  moreSummary: "Under the hood: more built-in tools (agent mesh, desktop automation, local knowledge graph)",
  guideLabel: "Read the agent handbook",
  guideHref: "/agent-guide.md",
  sandboxesLabel: "Explore Linux sandboxes",
  sandboxesHref: "/sandboxes",
  items: [
    {
      id: "compute",
      tag: "On demand",
      title: "Cloud computers and sandboxes",
      command: "hivra computers launch",
      body: "Spin up isolated Linux computers and gVisor sandboxes on Hivra Cloud, your own Proxmox server or a paired spare laptop.",
    },
    {
      id: "memory",
      tag: "Local first",
      title: "Shared memory and verified handoffs",
      command: "hivra checkpoint",
      body: "Keep shared memory offline across Claude Code, Codex and Cursor, and record verified git state and check output before starting a fresh chat.",
    },
    {
      id: "qa",
      tag: "Real proof",
      title: "Real browser and test proof",
      command: "hivra qa run",
      body: "Catch agents claiming tests passed without running them. Grade real CLI, HTTP and isolated browser runs with SHA-256 receipts.",
    },
  ] as readonly ToolboxCapability[],
  moreItems: [
    {
      id: "mesh",
      tag: "Local and cloud",
      title: "Local and cloud agent mesh",
      command: "hivra peer ls",
      body: "Discover active agents across your laptop and cloud computers, exchange context with secrets scrubbed and wake idle peers on demand.",
    },
    {
      id: "cua",
      tag: "Desktop control",
      title: "Cross-platform desktop automation",
      command: "hivra cua see",
      body: "Inspect pruned accessibility trees and run batched local desktop workflows with built-in blocks for OS auth dialogs and password managers.",
    },
    {
      id: "gbrain",
      tag: "Optional",
      title: "Managed local knowledge graph",
      command: "hivra mem status",
      body: "Turn on optional local knowledge-graph indexing and optional encrypted cloud sync while coexisting with memory tools you already use.",
    },
  ] as readonly ToolboxCapability[],
} as const;

/** One line under the agents for people who only want a computer. Anchor #computers. */
export const COMPUTERS = {
  lead: "Just need a computer?",
  label: "Launch Ubuntu",
  href: computerLaunchHref("ubuntu-desktop"),
} as const;

/** How it works: four steps, with where it runs as its own step. */
export const STEPS = {
  title: "From sign-up to a working agent,",
  titleTail: "without managing a server.",
  cta: "Launch an agent",
  secondaryCta: "See pricing",
  secondaryHref: "#pricing",
  steps: [
    {
      n: "1",
      title: "Choose your agent",
      body: "Pick Hermes, Claude Code, Codex, OpenClaw or Agent Zero. Each gets its own isolated computer, persistent files and tools.",
    },
    {
      n: "2",
      title: "Connect its AI",
      body: "Use Hivra credits or your own API key. Supported agents also let you sign in with your Claude or ChatGPT account, subject to the provider's terms.",
    },
    {
      n: "3",
      title: "Choose where it runs",
      body: "Run it on Hivra Cloud so we handle the machine, or connect a supported Proxmox VE server you already control.",
    },
    {
      n: "4",
      title: "Launch and get to work",
      body: "Open your agent from any browser in its native interface. On a paid Hivra Cloud plan the computer stays on when you close your laptop.",
    },
  ],
} as const;

const [ENTRY_SIZE, LARGER_SIZE] = HOSTED_SIZES;

export const PRICING = {
  title: "Your agent's computer.",
  titleTail: "Your choice of where it runs.",
  lead: ["Run it on Hivra Cloud, or use infrastructure you already control.", `Hivra Cloud starts at ${ENTRY_PLAN_PRICE}/month.`],
  cloud: {
    name: PLAN_DISPLAY.entry,
    badge: "Managed",
    tagline: `Managed hosting | From ${ENTRY_PLAN_PRICE}/month`,
    price: ENTRY_PLAN_PRICE,
    per: "/month",
    size: ENTRY_PLAN_SIZE,
    body: [
      "We provision and maintain the computer so you never manage a server.",
    ],
    features: [
      `${ENTRY_PLAN_SIZE} on a dedicated VM`,
      `${ENTRY_SIZE.storageGb} GB SSD storage`,
      "Stays on and isn't paused for inactivity",
      "Open from any browser, terminal or remote screen",
      "Bring your own AI key, login or Hivra credits",
    ],
    cta: "Get started with Hivra Cloud",
    href: ENTRY_SIZE.href,
    note: `${MONEY_BACK_GUARANTEE}.`,
  },
  larger: {
    name: PLAN_DISPLAY.larger,
    tagline: "Additional computing resources",
    price: LARGER_PLAN_PRICE,
    per: "/month",
    size: LARGER_PLAN_SIZE,
    body: [
      "Step up when heavier codebases or builds need extra headroom.",
    ],
    features: [
      `${LARGER_PLAN_SIZE}, twice the compute`,
      `${LARGER_SIZE.storageGb} GB SSD storage`,
      "Stays on and isn't paused for inactivity",
      "Built for bigger repos and parallel builds",
      "Bring your own AI key, login or Hivra credits",
    ],
    checkoutCta: "Get started with More room",
    cta: "Compare plans",
    href: "/pricing",
    note: `${MONEY_BACK_GUARANTEE}.`,
  },
  free: {
    name: "Your own server",
    tagline: "No Hivra hosting charge",
    body: [
      "You provide and maintain the server. Hivra doesn't charge you for hosting it.",
      `You can also self-host the open-source control plane directly from ${SELF_HOST_SOURCE_URL} with self-host/install.sh.`,
    ],
    features: [
      "Connect a supported Proxmox VE server you own",
      "Hivra doesn't charge you for hosting it",
      "Compatible agents run on your own hardware",
      "Self-host the open-source control plane via self-host/install.sh",
      "Hermes currently requires Hivra Cloud through the hosted service",
    ],
    cta: "Connect your server",
    href: PUBLIC_START_HREF,
  },
  comparePlansLabel: "Compare full plan specs",
  comparePlansHref: "/pricing",
  calculatorLabel: "Estimate VPS vs managed cost",
  calculatorHref: "/tools/ai-agent-hosting-cost-calculator",
  /** Kept for the larger size's checkout link, which the pricing page uses. */
  largerCheckoutHref: LARGER_SIZE.href,
} as const;

/** From FOUNDER_EXCERPTS and LITEPAPER.md. Not shown while SHOW_FOUNDER_SECTION is false. */
export const FOUNDER = {
  eyebrow: "Why I'm building Hivra",
  lines: [
    "I run agents every day. I build software with them, dig through problems with them, and get through work that would otherwise take a week.",
    "I don't want that progress to mean handing more of my own computer to software I can't fully predict.",
    "The more capable the agent, the less sense it makes to let the model decide where the boundary is.",
  ],
  name: "Ash",
  role: "Founder",
  link: "Read why I'm building Hivra",
  href: "/why-hivra",
} as const;

/**
 * Homepage founder / personal-background section and chrome links to it.
 * Off until Ash finishes the page. Flip to true to restore the section,
 * header/footer links, and the #founder anchor. Content above stays intact.
 */
export const SHOW_FOUNDER_SECTION = false;

export const FAQ_TITLE = "Frequently asked questions";

export const FAQ_LINKS = [
  { label: "Read security details", href: "/security", cta: "faq-security" },
  { label: "Compare plans", href: "/pricing", cta: "faq-pricing" },
] as const;

export const TOKEN_FAQ_SENTENCE = "Where holder access is enabled, qualified token holders can launch supported computers without a subscription, subject to capacity.";

/**
 * The questions, in order. An answer's paragraphs are separated by a blank
 * line; the page shows each as its own paragraph.
 */
export function homepageFaq(showTokenSentence = false): { q: string; a: string }[] {
  return [
    {
      q: "Is Hivra free?",
      a: [
        "Creating a Hivra account is free.",
        "You can connect supported infrastructure you own without paying Hivra for hosting. You'll still be responsible for the cost and maintenance of that infrastructure.",
        `Paid Hivra Cloud plans start at ${ENTRY_PLAN_PRICE} per month.`,
        ...(showTokenSentence ? [TOKEN_FAQ_SENTENCE] : []),
        "Some agents, including Hermes, currently require Hivra Cloud through the hosted service.",
      ].join("\n\n"),
    },
    {
      q: "Do I need my own server?",
      a: [
        "No. Hivra Cloud provides the computer and handles the infrastructure for you.",
        "If you already have compatible infrastructure, you can connect that instead.",
      ].join("\n\n"),
    },
    {
      q: "Do I need an API key?",
      a: [
        "Not necessarily.",
        "You can use Hivra credits, connect a supported model provider's API key, or sign in with an eligible Claude or ChatGPT account where the agent supports it, subject to the provider's terms.",
      ].join("\n\n"),
    },
    {
      q: "Will my agent keep running if I close my laptop?",
      a: [
        "Yes, provided its computer remains running.",
        "The agent's files and environment stay on its computer rather than your laptop. Scheduled and background work depends on the agent's capabilities and configuration.",
      ].join("\n\n"),
    },
    {
      q: "Is my agent completely isolated and secure?",
      a: [
        "Hivra gives agents separate computing environments so they don't need to run directly on your personal computer.",
        "This reduces direct exposure to your local files and accounts, but no environment can guarantee complete security. What an agent can access also depends on the credentials, networking, permissions and integrations you give it.",
      ].join("\n\n"),
    },
    {
      q: "Can I use my own Claude or ChatGPT subscription?",
      a: [
        "Where the selected agent supports account sign-in, you can use an eligible provider account, subject to that provider's terms.",
        "You can also use supported API keys or Hivra credits, depending on the agent.",
      ].join("\n\n"),
    },
    {
      q: "Is Hivra open source?",
      a: [
        `Yes. Hivra is open source and self-hostable, with the public repository at ${SELF_HOST_SOURCE_URL}.`,
        "You can run the self-host control plane on your own machine or server using self-host/install.sh in the repository, with no Hivra account required.",
      ].join("\n\n"),
    },
  ];
}

/** What every viewer sees. */
export const HOMEPAGE_FAQ = homepageFaq(false);

export const CLOSING = {
  title: "Your agent doesn't need to run on your computer.",
  paragraphs: [
    "Give it a computer of its own, keep your work separate, and open it from any browser.",
    `Launch on Hivra Cloud from ${ENTRY_PLAN_PRICE}/month, with a ${MONEY_BACK_GUARANTEE}.`,
    "Or connect supported infrastructure you already control.",
  ],
  primary: "Launch an agent",
  secondary: "Use my own server",
  secondaryHref: PUBLIC_START_HREF,
} as const;

export const STICKY = {
  cta: "Launch an agent",
  note: `Hivra Cloud from ${ENTRY_PLAN_PRICE}/month`,
} as const;
