/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import LandingPage from "@/app/page";
import DownloadPage from "@/app/download/page";
import { AGENTS_SECTION, AGENT_LAUNCH_HREF, CLOSING, HOMEPAGE_FAQ, HOME_AGENTS, PRICING, SHOW_FOUNDER_SECTION, STEPS, homepageFaq, publicLaunchHref } from "@/components/landing/home/content";
import { MONEY_BACK_GUARANTEE } from "@/lib/blog/plan-facts";

const mockHeaders = jest.fn();
jest.mock("@clerk/nextjs/server", () => ({ auth: async () => ({ userId: null }) }));
jest.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => mockHeaders() }));
jest.mock("@/components/public-site/PublicSite", () => ({ __esModule: true, default: ({ children }: { children: ReactNode }) => <>{children}</> }));

// The live count is read on the server and cached; the page test hands it in.
const mockCount = jest.fn();
jest.mock("@/components/landing/home/agents-deployed", () => ({ getHomeAgentsDeployed: () => mockCount() }));

async function renderHome() {
  return render(await LandingPage({}));
}

// jsdom has no matchMedia; the hero's ThinkingOrb reads the reduced-motion preference.
beforeAll(() => {
  if (typeof window.matchMedia !== "function") {
    window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as unknown as typeof window.matchMedia;
  }
});

const surfacesBefore = process.env.HIVRA_NEW_TOKEN_SURFACES;
beforeEach(() => {
  mockCount.mockReset();
  mockCount.mockResolvedValue({ total: 2517, asOf: "2026-10-20" });
  mockHeaders.mockReset();
  mockHeaders.mockReturnValue({ get: () => null });
});
afterEach(() => {
  if (surfacesBefore === undefined) delete process.env.HIVRA_NEW_TOKEN_SURFACES;
  else process.env.HIVRA_NEW_TOKEN_SURFACES = surfacesBefore;
});

test("the first screen says what it is and asks once", async () => {
  await renderHome();
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Give your AI agent a computer of its own.");
  // Chrome drops a lone whitespace text node from the heading's accessible name ("yourAI"); keep the space inside the lead text.
  expect(document.getElementById("home-title")?.firstChild?.textContent).toBe("Give your ");
  expect(screen.getByText((_, element) => element?.tagName === "P" && /^Close your laptop and let Claude Code, Codex, Hermes and OpenClaw keep working on isolated cloud computers instead of your daily machine\./.test(element.textContent ?? ""))).toBeInTheDocument();
  expect(document.getElementById("hero-primary-cta")).toHaveAttribute("href", publicLaunchHref(AGENT_LAUNCH_HREF, false));
  const hero = within(document.querySelector("#home-title")?.closest("section") as HTMLElement);
  expect(hero.getByRole("link", { name: "See how Hivra works" })).toHaveAttribute("href", "#how");
  // The illustration repeats a proof phrase as a label, so look in the proof list itself.
  const proof = within(hero.getByRole("list", { name: "What you get" }));
  expect(proof.getByText("Isolated cloud computer per agent")).toBeInTheDocument();
  expect(proof.getByText("Hivra Cloud or your own server")).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: /Hermes OS is now Hivra/ })).not.toBeInTheDocument();
  expect(document.querySelector("#home-title")?.closest("section")).not.toHaveTextContent(/\$9\.99|money-back/);
  expect(screen.queryByRole("link", { name: "Download the app" })).not.toBeInTheDocument();
  expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
});

test("the hero preview switches cleanly between Claude Code, Hermes and Codex without a tablist", async () => {
  await renderHome();
  const group = screen.getByRole("group", { name: "Preview an agent" });
  const claudeBtn = within(group).getByRole("button", { name: "Claude Code" });
  const hermesBtn = within(group).getByRole("button", { name: "Hermes" });
  expect(claudeBtn).toHaveAttribute("aria-pressed", "true");
  expect(hermesBtn).toHaveAttribute("aria-pressed", "false");
  expect(screen.getByText("claude-01")).toBeInTheDocument();

  fireEvent.click(hermesBtn);
  expect(hermesBtn).toHaveAttribute("aria-pressed", "true");
  expect(claudeBtn).toHaveAttribute("aria-pressed", "false");
  expect(screen.getByText("hermes-01")).toBeInTheDocument();
  expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
});

test("the separate section contrasts your laptop with a Hivra computer", async () => {
  await renderHome();
  const separate = within(document.getElementById("separate") as HTMLElement);
  expect(separate.getByRole("heading", { level: 3, name: "On your laptop" })).toBeInTheDocument();
  expect(separate.getByRole("heading", { level: 3, name: "On a Hivra computer" })).toBeInTheDocument();
});

test("the hero shows the live count with its date when the page has one", async () => {
  await renderHome();
  const stat = screen.getByRole("link", { name: /agents and computers launched on Hivra/ });
  expect(stat).toHaveAttribute("href", "/stats");
  expect(stat).toHaveTextContent("2,517");
  expect(stat).toHaveTextContent("As of 20 October 2026");
});

test("no count shows when the lookup fails", async () => {
  mockCount.mockResolvedValue(null);
  await renderHome();
  expect(screen.queryByRole("link", { name: /agents and computers launched on Hivra/ })).not.toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/agents and computers launched on Hivra/);
});

test("the page is short: hero, agents, four steps, pricing, questions and one closing ask", async () => {
  await renderHome();
  const headings = Array.from(document.querySelectorAll("main h2")).map(node => node.textContent);
  expect(headings).toEqual([
    "Your agent needs a real machine. It doesn't need yours.",
    "Pick your agent. We give it a computer.",
    "Built into every Hivra computer. Local first, cloud when you need it.",
    "From sign-up to a working agent, without managing a server.",
    "Your agent's computer. Your choice of where it runs.",
    "Frequently asked questions",
    "Your agent doesn't need to run on your computer.",
  ]);
  // The long story lives on its own pages now.
  for (const id of ["why", "fit", "workspace", "open-source"]) expect(document.getElementById(id)).toBeNull();
});

test("every section the header and footer link to is still on the page", async () => {
  await renderHome();
  const sectionIds = ["launch", "agents", "computers", "how", "pricing", "hosting", "own-server", "faq", "start"];
  for (const id of sectionIds) {
    expect(document.getElementById(id)).not.toBeNull();
  }
  if (!SHOW_FOUNDER_SECTION) {
    expect(document.getElementById("founder")).toBeNull();
    expect(screen.queryByRole("heading", { name: /Why I'm building Hivra/i })).not.toBeInTheDocument();
  }
});

test("each agent card launches that agent and links to its canonical guide page, and a computer launches on its own", async () => {
  await renderHome();
  const agentsSection = within(document.getElementById("launch") as HTMLElement);
  for (const agent of HOME_AGENTS) {
    expect(agentsSection.getByRole("link", { name: `Launch ${agent.name}` })).toHaveAttribute("href", publicLaunchHref(agent.href, false));
    expect(agentsSection.getByRole("link", { name: `Read about ${agent.name} on Hivra` })).toHaveAttribute("href", agent.detailsHref);
    expect(agentsSection.getByRole("heading", { level: 3, name: agent.name })).toBeInTheDocument();
  }
  const hermesCard = agentsSection.getByRole("heading", { level: 3, name: "Hermes Agent" }).closest("article") as HTMLElement;
  expect(hermesCard).toHaveTextContent("Recommended");
  for (const agent of HOME_AGENTS) expect(agentsSection.getByRole("link", { name: `Launch ${agent.name}` })).not.toHaveTextContent(/paid size|needs a paid/i);
  expect(agentsSection.getByText(AGENTS_SECTION.intro)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Compare all agents" })).toHaveAttribute("href", "/agents");
  expect(screen.getByRole("link", { name: "Compare Hivra vs alternatives" })).toHaveAttribute("href", "/compare");

  const computers = within(document.getElementById("computers") as HTMLElement);
  expect(computers.getByRole("link", { name: /Launch Ubuntu/ })).toHaveAttribute(
    "href",
    publicLaunchHref("/dashboard/launch?kind=computer&start=1&profile=ubuntu-desktop", false),
  );
  expect(computers.getByRole("link", { name: "Compare Linux sandboxes and VMs" })).toHaveAttribute("href", "/sandboxes");
  expect(document.querySelector("main")).not.toHaveTextContent(/preview/i);
});

test("the four steps go from choosing an agent to launching it, with conversion CTAs", async () => {
  await renderHome();
  const how = within(document.getElementById("how") as HTMLElement);
  expect(how.getAllByRole("heading", { level: 3 }).map(heading => heading.textContent)).toEqual(STEPS.steps.map(step => step.title));
  expect(how.getAllByRole("listitem")).toHaveLength(4);
  expect(how.getByRole("link", { name: /Launch an agent/ })).toHaveAttribute("href", publicLaunchHref(AGENT_LAUNCH_HREF, false));
  expect(how.getByRole("link", { name: /See pricing/ })).toHaveAttribute("href", "#pricing");
});

test("pricing shows the three offers that can be had today and links straight to checkout", async () => {
  await renderHome();
  const pricing = within(document.getElementById("pricing") as HTMLElement);
  expect(pricing.getAllByRole("article")).toHaveLength(3);
  expect(pricing.getAllByRole("heading", { level: 3 }).map(heading => heading.textContent)).toEqual(["Hivra Cloud", "More room", "Your own server"]);
  expect(pricing.getByRole("link", { name: /Get started with Hivra Cloud/ })).toHaveAttribute("href", "/get-started?plan=operator");
  expect(pricing.getByRole("link", { name: /Get started with More room/ })).toHaveAttribute("href", "/get-started?plan=fleet");
  expect(pricing.getByRole("link", { name: /Compare plans/ })).toHaveAttribute("href", "/pricing");
  expect(pricing.getByRole("link", { name: /Connect your server/ })).toHaveAttribute("href", "/sign-up");
  expect(pricing.getByRole("link", { name: /Estimate VPS vs managed cost/ })).toHaveAttribute("href", "/tools/ai-agent-hosting-cost-calculator");
  const more = within(pricing.getByRole("article", { name: "More room" }));
  expect(more.getByText("4 vCPU and 8 GB of RAM")).toBeInTheDocument();
  expect(more.getByText(`${MONEY_BACK_GUARANTEE}.`)).toBeInTheDocument();
  const cloud = within(pricing.getByRole("article", { name: "Hivra Cloud" }));
  expect(cloud.getByText(`${MONEY_BACK_GUARANTEE}.`)).toBeInTheDocument();
  expect(pricing.getByText(PRICING.cloud.tagline)).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/Most popular|Start here|not yet available as shown|two months free|\$49|\$99|Starter|Power/);
  expect(document.querySelector('a[href^="/dashboard/infrastructure"]')).toBeNull();
});

test("the page answers its questions and ends on one ask", async () => {
  await renderHome();
  const faq = document.getElementById("faq") as HTMLElement;
  expect(within(faq).getByRole("heading", { level: 2 })).toHaveTextContent("Frequently asked questions");
  expect(within(faq).getByRole("link", { name: /Read security details/ })).toHaveAttribute("href", "/security");
  expect(faq.querySelectorAll("details")).toHaveLength(HOMEPAGE_FAQ.length);
  const closing = within(document.getElementById("start") as HTMLElement);
  expect(closing.getByRole("heading", { level: 2 })).toHaveTextContent("Your agent doesn't need to run on your computer.");
  for (const text of CLOSING.paragraphs) expect(closing.getByText(text)).toBeInTheDocument();
  expect(closing.getByRole("link", { name: /Use my own server/ })).toHaveAttribute("href", "/sign-up");
  expect(closing.getByRole("link", { name: /Launch an agent/ })).toHaveAttribute("href", publicLaunchHref(AGENT_LAUNCH_HREF, false));
  expect(closing.getByRole("button", { name: /Motion/ })).toBeInTheDocument();
  expect(document.querySelector("main")).not.toHaveTextContent(/\$HIVRA|\$HermesOS/);
});

test("no question mentions a token, whether or not the token surfaces are visible", async () => {
  process.env.HIVRA_NEW_TOKEN_SURFACES = "true";
  const on = await renderHome();
  expect(on.container).not.toHaveTextContent(/Token-related access|Do I need a token/);
  on.unmount();

  process.env.HIVRA_NEW_TOKEN_SURFACES = "false";
  const off = await renderHome();
  const answers = Array.from(off.container.querySelectorAll("#faq details p")).map(node => node.textContent);
  expect(answers).toEqual(homepageFaq(false).flatMap(({ a }) => a.split("\n\n")));
});

test("browser access still works when the installer link is hidden", async () => {
  const env = jest.replaceProperty(process, "env", { ...process.env, HIVRA_DESKTOP_BROWSER_SIGNIN: "off" });
  try {
    render(await DownloadPage());
    expect(screen.getByRole("heading", { level: 1, name: "Hivra on your computer." })).toBeVisible();
    expect(screen.queryByRole("link", { name: /Download for (Mac|Windows)/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Download for (Mac|Windows)/i })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Hivra" })).toHaveAttribute("href", "/dashboard");
  } finally {
    env.restore();
  }
});

test("advertises OS-recommended desktop downloads in the hero and #downloads section when desktop sign-in is enabled", async () => {
  mockHeaders.mockReturnValue(new Headers({ "sec-ch-ua-platform": '"Windows"' }));
  const env = jest.replaceProperty(process, "env", {
    ...process.env,
    HIVRA_DESKTOP_BROWSER_SIGNIN: "1",
    HIVRA_AUTH_MODE: "hosted",
  });
  try {
    await renderHome();
    const hero = within(document.querySelector("#home-title")?.closest("section") as HTMLElement);
    expect(hero.getByRole("link", { name: "Download for Windows" })).toHaveAttribute(
      "href",
      "https://github.com/ashneil12/hivra/releases/download/windows-v0.1.1/Hivra_0.1.1_x64-setup.exe",
    );
    expect(hero.getByRole("link", { name: "Also on Mac & Linux" })).toHaveAttribute("href", "/#downloads");

    const downloads = within(document.getElementById("downloads") as HTMLElement);
    expect(downloads.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
      "For Windows",
      "For macOS",
      "For Linux",
    ]);
    expect(downloads.getByText("Recommended for this computer")).toBeInTheDocument();
    expect(downloads.getByRole("link", { name: "Download for Mac" })).toBeInTheDocument();
    expect(downloads.getByRole("link", { name: "Download AppImage" })).toBeInTheDocument();
    expect(downloads.getByRole("link", { name: "Download .deb (Ubuntu / Debian)" })).toBeInTheDocument();
  } finally {
    env.restore();
  }
});
