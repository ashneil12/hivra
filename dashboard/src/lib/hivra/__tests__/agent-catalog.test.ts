import { AGENTS, BASE_FLOOR, canLaunchAgent, getAgent, hostingDisclaimer, isPoolExempt, resizeFloor } from "../agent-catalog";
import { isNuphosAgentEnabled } from "../nuphos-flag";
import { isOpenBotAgentEnabled } from "../openbot-flag";
import { WELCOME_AGENT_TYPES } from "@/lib/welcome-agent-catalog";

describe("Hivra agent catalog", () => {
  it.each(AGENTS)("discloses managed infrastructure access for $name without impossible credential guarantees", (agent) => {
    const copy = hostingDisclaimer(agent);
    expect(copy).toContain("Credentials may be stored on the agent computer");
    expect(copy).toContain("Hivra administrators retain infrastructure access");
    expect(copy).not.toMatch(/never (sees|stores)|does not see or store/i);
  });

  it.each(AGENTS)("attributes infrastructure access to the operator for a self-managed $name computer", (agent) => {
    const copy = hostingDisclaimer(agent, "self-managed");
    expect(copy).toContain("Hivra does not become the host operator");
    expect(copy).not.toContain("Hivra administrators retain infrastructure access");
  });

  // F-19: these lines are shown in the launch picker and the welcome cards, and
  // the owner's copy rule is no em or en dashes.
  it("writes every tagline and welcome card without em or en dashes", () => {
    const launchPicker = [...AGENTS.map((agent) => agent.tagline), getAgent("aeon")!.tagline, getAgent("agent-zero")!.tagline];
    const welcomeCards = WELCOME_AGENT_TYPES.flatMap((agent) => [
      agent.tagline,
      agent.description,
      ...agent.features,
      agent.deployCard.summary,
      ...agent.deployCard.included,
      ...agent.deployCard.starterTasks,
      ...agent.deployCard.guardrails,
    ]);
    expect(launchPicker.length).toBeGreaterThan(3);
    expect(welcomeCards.length).toBeGreaterThan(20);
    expect([...launchPicker, ...welcomeCards].filter((text) => /[\u2013\u2014]/.test(text))).toEqual([]);
  });

  it("makes the native Codex API-key option visible before launch", () => {
    const codex = WELCOME_AGENT_TYPES.find(agent => agent.key === "codex")!;
    expect(codex.tagline).toContain("API key");
    expect(codex.description).toContain("API key");
    expect(codex.deployCard.summary).toContain("API key");
    expect(codex.deployCard.guardrails.join(" ")).not.toMatch(/does not see or store/);
    expect(hostingDisclaimer(getAgent("codex"))).toContain("OpenAI API key");
  });

  it("does not contradict the credential boundary in welcome-card guardrails", () => {
    for (const agent of WELCOME_AGENT_TYPES) {
      expect(agent.deployCard.guardrails.join(" ")).not.toMatch(/never (sees|stores)|does not see or store/i);
    }
  });

  it("does not advertise Operator OS while its first-party runtime source is outside the public boundary", () => {
    expect(WELCOME_AGENT_TYPES.some((agent) => String(agent.key) === "operatoros")).toBe(false);
  });
  it("keeps Claude Code launchable on the free half-core tier without browser automation", () => {
    const claude = getAgent("claude-code");

    expect(claude).toBeDefined();
    expect(BASE_FLOOR).toEqual({ cpu: 0.5, ram: 1 });
    expect(canLaunchAgent(claude!, "free")).toEqual({ ok: true });
  });

  it("offers Hermes, Claude Code, Codex, Aeon, OpenClaw, Agent Zero, and DeepSeek Harness as launchable box agents", () => {
    expect(AGENTS.map((agent) => agent.id)).toEqual(["hermes", "claude-code", "codex", "aeon", "openclaw", "agent-zero", "deepseek-harness"]);
    expect(getAgent("codex")).toMatchObject({
      id: "codex",
      cliKind: "codex",
      browser: true,
    });
  });

  it("keeps the Linux desktop runtime out of the agent picker", () => {
    expect(getAgent("linux-desktop")).toMatchObject({
      id: "linux-desktop",
      resourceKind: "computer",
      provisionKind: "linux-desktop",
      surface: "computer",
      available: true,
      floor: { cpu: 2, ram: 4 },
    });
    expect(AGENTS.some(agent => agent.id === "linux-desktop")).toBe(false);
  });

  it("makes Codex launchable on the free tier, with the same browser surcharge as Claude Code when toggled on", () => {
    const codex = getAgent("codex");

    expect(codex).toBeDefined();
    expect(codex!.browser).toBe(true);
    expect(canLaunchAgent(codex!, "free")).toEqual({ ok: true });
    // Browser off → plain floor; on → same +1 CPU / +2 GB surcharge as claude.
    expect(resizeFloor("codex", false)).toEqual({ cpu: BASE_FLOOR.cpu, ram: BASE_FLOOR.ram });
    expect(resizeFloor("codex", true)).toEqual(resizeFloor("claude-code", true));
  });

  it("treats Aeon as a pool-exempt dashboard host with a fixed 0.5 CPU / 1 GB floor", () => {
    const aeon = getAgent("aeon");

    expect(aeon).toMatchObject({
      id: "aeon",
      surface: "dashboard",
      poolExempt: true,
      connect: "github",
      browser: false,
    });
    expect(aeon!.cliKind).toBeUndefined();
    expect(isPoolExempt("aeon")).toBe(true);
    expect(isPoolExempt("claude-code")).toBe(false);
    // Fixed tiny footprint to host the Next.js dashboard (pool-exempt, so free).
    expect(resizeFloor("aeon", false)).toEqual({ cpu: 0.5, ram: 1 });
    expect(canLaunchAgent(aeon!, "free")).toEqual({ ok: true });
  });

  it("treats OpenClaw as a non-pool-exempt dashboard host needing a paid tier and a 1 CPU / 2 GB floor", () => {
    const openclaw = getAgent("openclaw");

    expect(openclaw).toMatchObject({
      id: "openclaw",
      surface: "dashboard",
      browser: true,
      minPlan: "pro",
      dashboardPort: 18789,
      // Bills inference to the user's managed-Venice wallet (minted at launch).
      managedVenice: true,
    });
    expect(openclaw!.cliKind).toBeUndefined();
    // Runs a real agent loop on-box → charges the compute pool (unlike Aeon).
    expect(isPoolExempt("openclaw")).toBe(false);
    // Browser off → 1/2 (pro); opt in → +1 CPU / +2 GB surcharge → 2/4.
    expect(resizeFloor("openclaw", false)).toEqual({ cpu: 1, ram: 2 });
    expect(resizeFloor("openclaw", true)).toEqual({ cpu: 2, ram: 4 });
    // Paid tier required: the 1/2 footprint can't fit the free pool.
    expect(canLaunchAgent(openclaw!, "free")).toEqual({ ok: false, reason: "Needs Prime" });
    expect(canLaunchAgent(openclaw!, "pro")).toEqual({ ok: true });
  });

  it("treats Agent Zero as a non-pool-exempt dashboard host needing a paid tier and a fixed 1 CPU / 2 GB floor", () => {
    const agentZero = getAgent("agent-zero");

    expect(agentZero).toMatchObject({
      id: "agent-zero",
      surface: "dashboard",
      // Agent Zero ships its own browser in-container; the box CDP stack is off.
      browser: false,
      minPlan: "pro",
      dashboardPort: 50080,
      // Bills inference to the user's managed-Venice wallet (minted at launch).
      managedVenice: true,
    });
    expect(agentZero!.cliKind).toBeUndefined();
    // Runs the Agent Zero container on-box → charges the compute pool (unlike Aeon).
    expect(isPoolExempt("agent-zero")).toBe(false);
    // Floor footprint; no box CDP browser surcharge either way (browser:false).
    expect(resizeFloor("agent-zero", false)).toEqual({ cpu: 1, ram: 2 });
    expect(resizeFloor("agent-zero", true)).toEqual({ cpu: 1, ram: 2 });
    // Paid tier required: the 2/4 footprint can't fit the free pool.
    expect(canLaunchAgent(agentZero!, "free")).toEqual({ ok: false, reason: "Needs Prime" });
    expect(canLaunchAgent(agentZero!, "pro")).toEqual({ ok: true });
  });

  it("defines OpenBot as a dashboard agent that is launchable only behind its flag", () => {
    const openbot = getAgent("openbot");

    expect(openbot).toMatchObject({
      id: "openbot",
      name: "OpenBot",
      vendor: "CopilotKit",
      surface: "dashboard",
      browser: false,
      minPlan: "pro",
      weight: 2,
      badge: "Coworkers",
      accent: "#6e56cf",
      dashboardPort: 3101,
      managedVenice: true,
      llm: { wire: "openai", providers: ["venice"] },
      available: isOpenBotAgentEnabled(),
    });
    expect(openbot!.cliKind).toBeUndefined();
    expect(isPoolExempt("openbot")).toBe(false);
    expect(resizeFloor("openbot", false)).toEqual({ cpu: 1, ram: 3 });
    expect(AGENTS.some((agent) => agent.id === "openbot")).toBe(isOpenBotAgentEnabled());
    const copy = hostingDisclaimer(openbot);
    expect(copy).toContain("official OpenBot image from CopilotKit");
    expect(copy).toContain("Hivra administrators retain infrastructure access");
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(hostingDisclaimer(openbot, "self-managed")).toContain("Hivra does not become the host operator");
  });

  it("keeps OpenBot out of the launch picker while its flag is off", () => {
    expect(getAgent("openbot")).toBeDefined();
    if (!isOpenBotAgentEnabled()) expect(canLaunchAgent(getAgent("openbot")!, "pro")).toEqual({ ok: false, reason: "Coming soon" });
  });

  it("defines Nuphos as a dashboard agent with no Hivra model, launchable only behind its flag", () => {
    const nuphos = getAgent("nuphos");

    expect(nuphos).toMatchObject({
      id: "nuphos",
      name: "Nuphos",
      vendor: "Nuphos",
      tagline: "Claude Code your team chats with from the Nuphos app",
      surface: "dashboard",
      browser: false,
      minPlan: "pro",
      weight: 2,
      badge: "Coworkers",
      accent: "#0ea5e9",
      dashboardPort: 3102,
      available: isNuphosAgentEnabled(),
    });
    expect(nuphos!.managedVenice).toBeFalsy();
    expect(nuphos!.llm).toBeUndefined();
    expect(nuphos!.cliKind).toBeUndefined();
    expect(isPoolExempt("nuphos")).toBe(false);
    expect(resizeFloor("nuphos", false)).toEqual({ cpu: 1, ram: 3 });
    expect(AGENTS.some((agent) => agent.id === "nuphos")).toBe(isNuphosAgentEnabled());
    const copy = hostingDisclaimer(nuphos);
    expect(copy).toContain("official runtime image");
    expect(copy).toContain("separate product by its makers");
    expect(copy).toContain("your own Claude subscription");
    expect(copy).toContain("Hivra administrators retain infrastructure access");
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(hostingDisclaimer(nuphos, "self-managed")).toContain("Hivra does not become the host operator");
  });

  it("keeps Nuphos out of the launch picker while its flag is off", () => {
    expect(getAgent("nuphos")).toBeDefined();
    if (!isNuphosAgentEnabled()) expect(canLaunchAgent(getAgent("nuphos")!, "pro")).toEqual({ ok: false, reason: "Coming soon" });
  });

  it("lists DeepSeek Harness as a launchable dashboard agent that keeps its floor", () => {
    const harness = getAgent("deepseek-harness");
    expect(harness).toMatchObject({ surface: "dashboard", available: true, minPlan: "pro", floor: { cpu: 2, ram: 3 }, browser: false });
    expect(AGENTS.some(agent => agent.id === "deepseek-harness")).toBe(true);
    expect(canLaunchAgent(harness!, "free")).toEqual({ ok: false, reason: "Needs Prime" });
    expect(canLaunchAgent(harness!, "pro")).toEqual({ ok: true });
    // It gets its model at launch: Hivra credits through managed Venice, or a Venice key.
    expect(harness?.llm).toEqual({ wire: "openai", providers: ["venice"] });
    expect(harness?.managedVenice).toBe(true);
    expect(resizeFloor("deepseek-harness", false)).toEqual({ cpu: 2, ram: 3 });
  });

  it("describes DeepSeek Harness's hosting without claiming a CLI sign-in or Hivra tabs it lacks", () => {
    const text = hostingDisclaimer(getAgent("deepseek-harness"));
    expect(text).toContain("DeepSeek's coding agent");
    expect(text).toContain("It runs on DeepSeek V4.1 Flash through Hivra credits, or your own Venice API key.");
    expect(text).not.toMatch(/official .* CLI|chat, terminal, files/);
  });

  it("keeps the standard BASE_FLOOR for CLI agents (no per-agent override)", () => {
    expect(resizeFloor("claude-code", false)).toEqual({ cpu: BASE_FLOOR.cpu, ram: BASE_FLOOR.ram });
  });
});

describe("resize floor by computer profile", () => {
  it("holds a desktop to 2 CPU / 4 GB and a Linux computer without a desktop to 0.5 CPU / 1 GB", () => {
    expect(resizeFloor("linux-desktop", false)).toEqual({ cpu: 2, ram: 4 });
    expect(resizeFloor("linux-desktop", false, "ubuntu-desktop")).toEqual({ cpu: 2, ram: 4 });
    expect(resizeFloor("linux-desktop", false, null)).toEqual({ cpu: 2, ram: 4 });
    expect(resizeFloor("linux-desktop", false, "ubuntu-server")).toEqual({ cpu: 0.5, ram: 1 });
  });

  it("does not let the profile change any other type's floor", () => {
    expect(resizeFloor("codex", false, "ubuntu-server")).toEqual(resizeFloor("codex", false));
  });
});
