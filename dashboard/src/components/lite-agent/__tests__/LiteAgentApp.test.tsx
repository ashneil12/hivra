/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

jest.mock("react-markdown", () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));

jest.mock("remark-gfm", () => ({
  __esModule: true,
  default: jest.fn(),
}));

jest.mock("@/components/hivra/chat/CodeBlock", () => ({
  CodeBlock: ({ value }: { value: string }) => <pre>{value}</pre>,
}));

jest.mock("@/components/ui/ThinkingOrb", () => ({
  ThinkingOrb: ({ label }: { label?: string }) => <span data-testid="thinking-orb" aria-label={label} />,
}));

import { LiteAgentApp } from "../LiteAgentApp";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as unknown as Response;
}

describe("LiteAgentApp", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    window.HTMLElement.prototype.scrollIntoView = jest.fn();
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/lite-agents/me") {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-01T00:00:00Z" }],
          allowance: { day: "2026-12-01", used: 0, limit: 20 },
          limits: { maxAgents: 5, maxSessions: 256 },
          modelsConfigured: true,
          entitlement: {
            tier: "starter",
            maxAgents: 1,
            dailyCronQuota: 3,
            veniceBoostActive: false,
            managedVeniceAvailableMicroUsd: 0,
            starterAllowance: { claimed: false, remainingMicroUsd: 1_000_000 },
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "GET") {
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: "Pip",
            persona: "Warm and direct.",
            usesOwnKey: false,
            ownKeyModel: null,
            sharedMemoryConnected: true,
            sharedMemoryBackend: "gbrain",
            compute: {
              canUseHomeComputer: true,
              canUseCloudSandbox: true,
              targets: [
                { id: "22222222-2222-4222-8222-222222222222", kind: "gvisor_sandbox", name: "Dev Sandbox", online: true },
              ],
            },
            channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
            notes: [],
            sessions: [{ id: SESSION_ID, title: "Morning chat", updatedAt: "2026-12-01T00:00:00Z" }],
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks`) {
        return jsonResponse({ tasks: [] });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules` && method === "GET") {
        return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 3 });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) {
        return jsonResponse({ messages: [] });
      }
      return jsonResponse({ ok: true });
    }) as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("renders a warm 1-to-1 personal agent UI with check-ins, all 4 channels, GBrain toggle, and plain human copy", async () => {
    const { container } = render(<LiteAgentApp />);

    await waitFor(() => expect(screen.getByRole("heading", { name: "Pip" })).toBeInTheDocument());
    // Header must be clean with no "Always ready" or "Shared memory on" subline clutter
    expect(screen.queryByText(/Always ready/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /GBrain on/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Starter credits included/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Get to know me and knock out my first quick win/i })).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/—|–|0\.25\/day|burn cap/i);
    // "Give it a computer" rail button is hidden when a sandbox/computer is already connected
    expect(screen.queryByRole("button", { name: /Give it a computer/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Settings$/i }));
    expect(await screen.findByText("Connected to GBrain")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /GBrain & memory settings/i })).toHaveAttribute(
      "href",
      "/dashboard/settings/memory",
    );
    expect(screen.getByRole("button", { name: /^Turn off$/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Connect$/i }));
    expect(screen.getByText("Dev Sandbox")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Spin up cloud sandbox/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Connect my computer/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Launch cloud computer/i })).toBeInTheDocument();
    expect(screen.getByText("Telegram")).toBeInTheDocument();
    expect(screen.getByText("WhatsApp")).toBeInTheDocument();
    expect(screen.getByText("Discord")).toBeInTheDocument();
    expect(screen.getByText(/iMessage \(Mac only\)/i)).toBeInTheDocument();
    expect(screen.getByText("Custom webhook")).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: /^Check-ins$/i })[0]);
    expect(screen.getByRole("button", { name: /Morning brief/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Evening wrap/i })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "WhatsApp" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /App & browser alert/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /Credits/i }));
    expect(screen.getByRole("link", { name: /Add credits/i })).toHaveAttribute(
      "href",
      "/dashboard/billing?tab=credits#managed-venice",
    );
  }, 15_000);

  it("lets the user turn on shared memory in one click without leaving the chat", async () => {
    let optedIn = false;
    const sharedMemoryPosts: Array<Record<string, unknown>> = [];

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/account/shared-memory" && method === "POST") {
        sharedMemoryPosts.push(JSON.parse(String(init?.body ?? "{}")));
        optedIn = true;
        return jsonResponse({ ok: true });
      }
      if (url === "/api/lite-agents/me") {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-01T00:00:00Z" }],
          allowance: { day: "2026-12-01", used: 0, limit: 20 },
          limits: { maxAgents: 5, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "GET") {
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: "Pip",
            persona: "Warm and direct.",
            usesOwnKey: false,
            ownKeyModel: null,
            sharedMemoryConnected: optedIn,
            sharedMemoryBackend: optedIn ? "hivra_pg" : null,
            channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
            notes: [],
            sessions: [{ id: SESSION_ID, title: "Morning chat", updatedAt: "2026-12-01T00:00:00Z" }],
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks`) return jsonResponse({ tasks: [] });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules`) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 3 });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) return jsonResponse({ messages: [] });
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    render(<LiteAgentApp />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Pip" })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /^Settings$/i }));
    expect(screen.getByText("Shared memory is off")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Turn on shared memory/i }));

    await waitFor(() => expect(screen.getByText("Connected to shared memory")).toBeInTheDocument());
    expect(sharedMemoryPosts).toEqual([{ action: "opt_in", autoJoinPersonalDefault: true }]);
  });

  it("shows starter allowance before managed credits, updates live from billing receipts, and handles daily pace cap & exhaustion cleanly", async () => {
    const entitlementState = {
      tier: "starter" as const,
      maxAgents: 1,
      dailyCronQuota: 3,
      veniceBoostActive: false,
      managedVeniceAvailableMicroUsd: 1_999_000,
      starterAllowance: { claimed: true, remainingMicroUsd: 959_000, remainingDailyMicroUsd: 209_000 },
    };

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/lite-agents/me") {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-01T00:00:00Z" }],
          allowance: { day: "2026-12-01", used: 0, limit: 20 },
          limits: { maxAgents: 5, maxSessions: 256 },
          modelsConfigured: true,
          entitlement: entitlementState,
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "GET") {
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: "Pip",
            persona: "Warm and direct.",
            usesOwnKey: false,
            ownKeyModel: null,
            sharedMemoryConnected: false,
            sharedMemoryBackend: null,
            channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
            notes: [],
            sessions: [{ id: SESSION_ID, title: "Morning chat", updatedAt: "2026-12-01T00:00:00Z" }],
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}/messages` && method === "POST") {
        return jsonResponse({
          reply: { id: 9, role: "assistant", content: "All set.", bubbles: ["All set."], createdAt: "2026-12-01T00:01:00Z" },
          allowance: null,
          billing: {
            starterAllowance: { claimed: true, remainingMicroUsd: 750_000, remainingDailyMicroUsd: 0 },
            managedVeniceAvailableMicroUsd: 1_999_000,
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks`) return jsonResponse({ tasks: [] });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules`) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 3 });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) return jsonResponse({ messages: [] });
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    const { container, unmount } = render(<LiteAgentApp />);
    await waitFor(() => expect(screen.getByText("Starter credits included ($0.95 left)")).toBeInTheDocument());
    expect(container.textContent).not.toMatch(/—|–|0\.25\/day|burn cap/i);

    fireEvent.change(screen.getByPlaceholderText(/Message Pip/i), { target: { value: "Hello" } });
    fireEvent.submit(screen.getByPlaceholderText(/Message Pip/i).closest("form")!);

    await waitFor(() => expect(screen.getByText("Hivra credits ready ($1.99)")).toBeInTheDocument());
    unmount();

    // Daily pace limit reached with $0 managed credits must not fall back to legacy reply count
    entitlementState.managedVeniceAvailableMicroUsd = 0;
    entitlementState.starterAllowance = { claimed: true, remainingMicroUsd: 750_000, remainingDailyMicroUsd: 0 };
    const paceView = render(<LiteAgentApp />);
    await waitFor(() => expect(screen.getByText(/Starter pace limit reached for today/i)).toBeInTheDocument());
    expect(paceView.container.textContent).not.toMatch(/starter replies left today|—|–|0\.25\/day|burn cap/i);
    paceView.unmount();

    // Both starter and managed credits exhausted
    entitlementState.starterAllowance = { claimed: true, remainingMicroUsd: 0, remainingDailyMicroUsd: 0 };
    const emptyView = render(<LiteAgentApp />);
    await waitFor(() => expect(screen.getByText(/No Hivra credits left/i)).toBeInTheDocument());
    expect(emptyView.container.textContent).not.toMatch(/starter replies left today/i);
    emptyView.unmount();
  });

  it("shows Hivra credits ready and updates live for paid non-holder accounts without starter allowance", async () => {
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/lite-agents/me") {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-01T00:00:00Z" }],
          allowance: { day: "2026-12-02", used: 0, limit: 20 },
          limits: { maxAgents: 5, maxSessions: 256 },
          modelsConfigured: true,
          entitlement: {
            tier: "paid",
            maxAgents: 5,
            dailyCronQuota: 20,
            veniceBoostActive: false,
            managedVeniceAvailableMicroUsd: 282_190,
            starterAllowance: { claimed: false, remainingMicroUsd: 0, remainingDailyMicroUsd: 0 },
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "GET") {
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: "Pip",
            persona: "Warm and direct.",
            usesOwnKey: false,
            ownKeyModel: null,
            sharedMemoryConnected: false,
            sharedMemoryBackend: null,
            channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
            notes: [],
            sessions: [{ id: SESSION_ID, title: "Morning chat", updatedAt: "2026-12-02T00:00:00Z" }],
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}/messages` && method === "POST") {
        return jsonResponse({
          reply: { id: 10, role: "assistant", content: "Done.", bubbles: ["Done."], createdAt: "2026-12-02T00:01:00Z" },
          allowance: null,
          billing: {
            source: "managed_venice",
            walletType: "card",
            costMicroUsd: 11_909,
            managedVeniceAvailableMicroUsd: 270_281,
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks`) return jsonResponse({ tasks: [] });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules`) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 20 });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) return jsonResponse({ messages: [] });
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    render(<LiteAgentApp />);
    await waitFor(() => expect(screen.getByText("Hivra credits ready ($0.28)")).toBeInTheDocument());

    fireEvent.change(screen.getByPlaceholderText(/Message Pip/i), { target: { value: "Ping" } });
    fireEvent.submit(screen.getByPlaceholderText(/Message Pip/i).closest("form")!);

    await waitFor(() => expect(screen.getByText("Hivra credits ready ($0.27)")).toBeInTheDocument());
  });

  it("supports Personal One bubble colors, instant-reply toggle, plus menu, and docked approval cards", async () => {
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/lite-agents/me") {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-01T00:00:00Z" }],
          allowance: { day: "2026-12-02", used: 0, limit: 20 },
          limits: { maxAgents: 5, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "GET") {
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: "Pip",
            persona: "Warm and direct.",
            usesOwnKey: false,
            ownKeyModel: null,
            sharedMemoryConnected: true,
            sharedMemoryBackend: "hivra_pg",
            channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
            notes: [],
            sessions: [{ id: SESSION_ID, title: "Morning chat", updatedAt: "2026-12-02T00:00:00Z" }],
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks`) {
        return jsonResponse({
          tasks: [
            {
              id: "task-1",
              sessionId: SESSION_ID,
              title: "Run uname -a on Mac",
              status: "awaiting_approval",
              approvalSummary: "Approve command on Ash Mac",
              result: null,
            },
          ],
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules`) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 3 });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) return jsonResponse({ messages: [] });
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    render(<LiteAgentApp />);
    await waitFor(() => expect(screen.getByText("Run uname -a on Mac")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /Approve/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Deny/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Attach or quick actions/i }));
    expect(screen.getByRole("menuitem", { name: /Add photos or images/i })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Attach files/i })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Name and bubbles/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: /Name and bubbles/i }));

    fireEvent.click(screen.getByRole("radio", { name: "Purple" }));
    expect(screen.getByRole("radio", { name: "Purple" })).toHaveAttribute("aria-checked", "true");
    const instantSwitch = screen.getByRole("switch", { name: /Send replies all at once/i });
    fireEvent.click(instantSwitch);
    expect(instantSwitch).toHaveAttribute("aria-checked", "true");
    expect(JSON.parse(window.localStorage.getItem(`hivra.liteAgent.prefs.${AGENT_ID}`) || "{}")).toEqual({
      accent: "purple",
      instantReplies: true,
    });

    // Clicking Approve locks and posts task approval
    fireEvent.click(screen.getByRole("button", { name: /Approve/i }));
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(
      `/api/lite-agents/agents/${AGENT_ID}/tasks/task-1/approve`,
      expect.objectContaining({ method: "POST" }),
    ));
  });

  it("preserves compute targets across PATCH saves and preserves secret inputs when a save fails", async () => {
    let savedName = "Pip";
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/lite-agents/me") {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: savedName, createdAt: "2026-12-01T00:00:00Z" }],
          allowance: { day: "2026-12-02", used: 0, limit: 20 },
          limits: { maxAgents: 5, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "GET") {
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: savedName,
            persona: "Warm.",
            usesOwnKey: false,
            ownKeyModel: null,
            sharedMemoryConnected: true,
            sharedMemoryBackend: "gbrain",
            compute: {
              canUseHomeComputer: true,
              canUseCloudSandbox: true,
              targets: [{ id: "cmp-1", kind: "home_computer", name: "Ash Mac", online: true }],
            },
            channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
            notes: [],
            sessions: [{ id: SESSION_ID, title: "Morning chat", updatedAt: "2026-12-02T00:00:00Z" }],
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.telegram) {
          return jsonResponse({ error: "worker_unreachable" }, 502);
        }
        savedName = body.name ?? savedName;
        // Worker PATCH response does not carry compute enrichment
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: savedName,
            persona: body.persona ?? "Warm.",
            usesOwnKey: false,
            ownKeyModel: null,
            channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
            notes: [],
            sessions: [{ id: SESSION_ID, title: "Morning chat", updatedAt: "2026-12-02T00:00:00Z" }],
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks`) return jsonResponse({ tasks: [] });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules`) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 3 });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) return jsonResponse({ messages: [] });
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    render(<LiteAgentApp />);
    await waitFor(() => expect(screen.getByText("1 computer ready")).toBeInTheDocument());

    // Rename agent via PATCH -> compute target must survive refresh
    fireEvent.click(screen.getByRole("button", { name: /^Settings$/i }));
    fireEvent.change(screen.getByLabelText(/^Name$/i), { target: { value: "Nova" } });
    fireEvent.click(screen.getByRole("button", { name: /Save changes/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Nova" })).toBeInTheDocument());
    expect(screen.getByText("1 computer ready")).toBeInTheDocument();

    // Failed Telegram save must NOT wipe entered token/secret
    fireEvent.click(screen.getByRole("tab", { name: /Channels/i }));
    const tokenInput = screen.getByPlaceholderText(/Paste BotFather token/i) as HTMLInputElement;
    fireEvent.change(tokenInput, { target: { value: "123456:test-token" } });
    fireEvent.click(screen.getByRole("button", { name: /Connect Telegram/i }));
    await waitFor(() => expect(screen.getByText(/Couldn't reach your agent/i)).toBeInTheDocument());
    expect(tokenInput.value).toBe("123456:test-token");
  });

  it("shows cloud computers in Connect, surfaces Approve immediately after send, and refreshes chat when approved task finishes", async () => {
    let taskState: "none" | "awaiting_approval" | "running" | "completed" = "none";
    let pollCount = 0;

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/lite-agents/me") {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-01T00:00:00Z" }],
          allowance: { day: "2026-12-02", used: 0, limit: 20 },
          limits: { maxAgents: 5, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "GET") {
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: "Pip",
            persona: "Warm and direct.",
            usesOwnKey: false,
            ownKeyModel: null,
            sharedMemoryConnected: false,
            sharedMemoryBackend: null,
            compute: {
              canUseHomeComputer: true,
              canUseCloudSandbox: true,
              targets: [
                { id: "44444444-4444-4444-8444-444444444444", kind: "cloud_computer", name: "Linux Box", label: "Linux computer", online: true, status: "running" },
                { id: "33333333-3333-4333-8333-333333333333", kind: "home_computer", name: "Ash Mac", label: "Home computer", online: true, status: "online" },
              ],
            },
            channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
            notes: [],
            sessions: [{ id: SESSION_ID, title: "Morning chat", updatedAt: "2026-12-02T00:00:00Z" }],
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}/messages` && method === "POST") {
        taskState = "awaiting_approval";
        return jsonResponse({
          reply: { id: 2, role: "assistant", content: "Waiting on Approve.", bubbles: ["Waiting on Approve."], createdAt: "2026-12-02T00:01:00Z" },
          allowance: null,
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks/task-1/approve` && method === "POST") {
        taskState = "running";
        return jsonResponse({ task: { id: "task-1", status: "running" } });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks`) {
        if (taskState === "running") {
          pollCount += 1;
          if (pollCount >= 2) taskState = "completed";
        }
        return jsonResponse({
          tasks:
            taskState === "none"
              ? []
              : [
                  {
                    id: "task-1",
                    sessionId: SESSION_ID,
                    title: "Run hostname",
                    status: taskState,
                    approvalSummary: "Run on your computer: hostname",
                    result: taskState === "completed" ? "ash-mac.local" : null,
                  },
                ],
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules`) {
        return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 20 });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) {
        return jsonResponse({
          messages:
            taskState === "completed"
              ? [
                  { id: 1, role: "user", content: "Run hostname" },
                  { id: 2, role: "assistant", content: "Waiting on Approve." },
                  { id: 3, role: "assistant", content: "Ran Run hostname (exit 0)\n\nash-mac.local", bubbles: ["Ran Run hostname (exit 0)", "ash-mac.local"] },
                ]
              : [],
        });
      }
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    render(<LiteAgentApp />);
    await waitFor(() => expect(screen.getByRole("button", { name: /^Connect$/i })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /^Connect$/i }));
    expect(screen.getByText("Linux Box")).toBeInTheDocument();
    expect(screen.getByText(/\(Linux computer\)/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Launch cloud computer/i })).toHaveAttribute(
      "href",
      "/dashboard/launch?kind=computer&start=1",
    );

    fireEvent.change(screen.getByPlaceholderText(/Message Pip/i), { target: { value: "Run hostname" } });
    fireEvent.submit(screen.getByPlaceholderText(/Message Pip/i).closest("form")!);

    await waitFor(() => expect(screen.getByRole("button", { name: /Approve/i })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /Approve/i }));
    await waitFor(() => expect(screen.getByText("ash-mac.local")).toBeInTheDocument(), { timeout: 5000 });
  }, 15_000);

  it("prevents duplicate blank chats, deduplicates check-in presets, protects delete with name confirmation, and opens compute modal when no computer is connected", async () => {
    let sessionPosts = 0;
    let schedulePosts = 0;
    let scheduleDeletes = 0;
    let agentDeletes = 0;
    const schedulesList: Array<{ id: string; title: string; prompt: string; intervalMinutes: number; channel: string; enabled: boolean; nextRunAt: number; lastRunAt: null }> = [];

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/lite-agents/me") {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-01T00:00:00Z" }],
          allowance: { day: "2026-12-02", used: 0, limit: 20 },
          limits: { maxAgents: 1, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "GET") {
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: "Pip",
            persona: "Warm.",
            usesOwnKey: false,
            ownKeyModel: null,
            compute: { canUseHomeComputer: false, canUseCloudSandbox: true, targets: [] },
            channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
            notes: [],
            sessions: [{ id: SESSION_ID, title: "New chat", updatedAt: "2026-12-02T00:00:00Z" }],
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "DELETE") {
        agentDeletes += 1;
        return jsonResponse({ deleted: true });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions` && method === "POST") {
        sessionPosts += 1;
        return jsonResponse({ session: { id: "new-sess" } }, 201);
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules` && method === "GET") {
        return jsonResponse({ schedules: schedulesList, usedToday: 0, dailyLimit: 3 });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules` && method === "POST") {
        schedulePosts += 1;
        const body = JSON.parse(String(init?.body ?? "{}"));
        const item = { id: `sched-${schedulePosts}`, ...body, enabled: true, nextRunAt: Date.now() + 60_000, lastRunAt: null };
        schedulesList.push(item);
        return jsonResponse({ schedule: item }, 201);
      }
      if (url.startsWith(`/api/lite-agents/agents/${AGENT_ID}/schedules/`) && method === "DELETE") {
        scheduleDeletes += 1;
        schedulesList.splice(0, schedulesList.length);
        return jsonResponse({ deleted: true });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks`) return jsonResponse({ tasks: [] });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) return jsonResponse({ messages: [] });
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    render(<LiteAgentApp />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Pip" })).toBeInTheDocument());

    // 1. Clicking "+ New chat" while already on an empty chat does NOT create a blank duplicate
    fireEvent.click(screen.getAllByRole("button", { name: /New chat/i })[0]);
    expect(sessionPosts).toBe(0);

    // 2. Clicking "+ New agent" at 1/1 plan cap opens the Agent Limit modal
    fireEvent.click(screen.getByRole("button", { name: /New agent/i }));
    expect(screen.getByText("Agent limit reached (1/1)")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: /^Close$/i })[0]);

    // 3. "Give it a computer" is visible when 0 computers are connected and opens the Compute modal
    fireEvent.click(screen.getByRole("button", { name: /Give it a computer/i }));
    expect(screen.getByText(/Give Pip a computer or sandbox/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Spin up cloud sandbox/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Close computer options/i }));

    // 4. Check-ins preset deduplication + 2-step delete confirmation
    fireEvent.click(screen.getByRole("button", { name: /^Check-ins$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Morning brief/i }));
    await waitFor(() => expect(schedulePosts).toBe(1));
    await waitFor(() => expect(screen.getByRole("button", { name: /Morning brief · Added/i })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /Morning brief · Added/i }));
    expect(schedulePosts).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: /Delete Morning brief/i }));
    expect(scheduleDeletes).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: /Confirm delete/i }));
    await waitFor(() => expect(scheduleDeletes).toBe(1));

    // 5. Protected agent deletion requires typing agent name before enabling Delete button
    fireEvent.click(screen.getByRole("tab", { name: /^Agent$/i }));
    fireEvent.click(screen.getByRole("button", { name: /Delete this agent/i }));
    const confirmDeleteBtn = screen.getByRole("button", { name: /^Delete Pip$/i });
    expect(confirmDeleteBtn).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText("Pip"), { target: { value: "Pip" } });
    expect(confirmDeleteBtn).not.toBeDisabled();
    fireEvent.click(confirmDeleteBtn);
    await waitFor(() => expect(agentDeletes).toBe(1));
  }, 15_000);

  it("lets users switch personality vibe in Settings without overwriting custom instructions", async () => {
    const patchBodies: Array<Record<string, unknown>> = [];
    let currentVibe = "sharp_friend";

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/lite-agents/me") {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-02T00:00:00Z" }],
          allowance: { day: "2026-12-02", used: 0, limit: 20 },
          limits: { maxAgents: 5, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "GET") {
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: "Pip",
            vibe: currentVibe,
            persona: "Track my launch checklist.",
            usesOwnKey: false,
            ownKeyModel: null,
            channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
            notes: [],
            sessions: [{ id: SESSION_ID, title: "New chat", updatedAt: "2026-12-02T00:00:00Z" }],
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        patchBodies.push(body);
        if (typeof body.vibe === "string") currentVibe = body.vibe;
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: "Pip",
            vibe: currentVibe,
            persona: "Track my launch checklist.",
            usesOwnKey: false,
            ownKeyModel: null,
            channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
            notes: [],
            sessions: [{ id: SESSION_ID, title: "New chat", updatedAt: "2026-12-02T00:00:00Z" }],
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks`) return jsonResponse({ tasks: [] });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules`) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 3 });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) return jsonResponse({ messages: [] });
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    render(<LiteAgentApp />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Pip" })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /Name and bubbles/i }));
    const brutalRadio = await screen.findByRole("radio", { name: /Brutally honest/i });
    expect(brutalRadio).toHaveAttribute("aria-checked", "false");
    fireEvent.click(brutalRadio);

    await waitFor(() => expect(patchBodies).toContainEqual({ vibe: "brutally_honest" }));
    expect(screen.getByDisplayValue("Track my launch checklist.")).toBeInTheDocument();
  }, 15_000);

  it("rolls back vibe on PATCH failure and preserves unsaved extra instructions when vibe succeeds", async () => {
    let failNextPatch = true;
    let currentVibe = "sharp_friend";

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/lite-agents/me") {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-02T00:00:00Z" }],
          allowance: { day: "2026-12-02", used: 0, limit: 20 },
          limits: { maxAgents: 5, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "GET") {
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: "Pip",
            vibe: currentVibe,
            persona: "Original notes.",
            usesOwnKey: false,
            ownKeyModel: null,
            channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
            notes: [],
            sessions: [{ id: SESSION_ID, title: "New chat", updatedAt: "2026-12-02T00:00:00Z" }],
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "PATCH") {
        if (failNextPatch) {
          failNextPatch = false;
          return jsonResponse({ error: "worker_unreachable" }, 502);
        }
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (typeof body.vibe === "string") currentVibe = body.vibe;
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: "Pip",
            vibe: currentVibe,
            persona: "Original notes.",
            usesOwnKey: false,
            ownKeyModel: null,
            channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
            notes: [],
            sessions: [{ id: SESSION_ID, title: "New chat", updatedAt: "2026-12-02T00:00:00Z" }],
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks`) return jsonResponse({ tasks: [] });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules`) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 3 });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) return jsonResponse({ messages: [] });
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    render(<LiteAgentApp />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Pip" })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /Name and bubbles/i }));
    const notesBox = await screen.findByDisplayValue("Original notes.");
    fireEvent.change(notesBox, { target: { value: "Unsaved draft notes" } });

    // First click fails PATCH -> should roll back selection to Sharp friend
    const playfulRadio = screen.getByRole("radio", { name: /Dry & playful/i });
    fireEvent.click(playfulRadio);
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("radio", { name: /Sharp friend/i })).toHaveAttribute("aria-checked", "true");

    // Second click succeeds -> vibe updates AND unsaved draft notes remain untouched
    fireEvent.click(playfulRadio);
    await waitFor(() => expect(playfulRadio).toHaveAttribute("aria-checked", "true"));
    expect(screen.getByDisplayValue("Unsaved draft notes")).toBeInTheDocument();
  }, 15_000);

  it("delivers finished background worker messages even when runningTaskKey clears immediately", async () => {
    jest.useFakeTimers();
    try {
      let taskStatus: "running" | "completed" = "running";
      let sessionMessages = [
        { id: 1, role: "user", content: "Compare top 5 Postgres hosts" },
        { id: 2, role: "assistant", content: "Sent a worker out to pull pricing." },
      ];

      global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/lite-agents/me") {
          return jsonResponse({
            agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-02T00:00:00Z" }],
            allowance: { day: "2026-12-02", used: 1, limit: 20 },
            limits: { maxAgents: 5, maxSessions: 256 },
            modelsConfigured: true,
          });
        }
        if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "GET") {
          return jsonResponse({
            agent: {
              id: AGENT_ID,
              name: "Pip",
              vibe: "sharp_friend",
              persona: "",
              usesOwnKey: false,
              ownKeyModel: null,
              channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
              notes: [],
              sessions: [{ id: SESSION_ID, title: "Postgres hosts", updatedAt: "2026-12-02T00:00:00Z" }],
            },
          });
        }
        if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks`) {
          const current = taskStatus;
          if (taskStatus === "running") {
            // Next poll transitions to completed
            taskStatus = "completed";
            sessionMessages = [
              ...sessionMessages,
              { id: 3, role: "assistant", content: "Got the Postgres pricing back. Neon and Supabase lead." },
            ];
          }
          return jsonResponse({
            tasks: [{ id: "task-bg-1", sessionId: SESSION_ID, title: "Compare Postgres hosts", status: current, approvalSummary: null, result: null }],
          });
        }
        if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules`) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 3 });
        if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) {
          return jsonResponse({ messages: sessionMessages });
        }
        return jsonResponse({ ok: true });
      }) as typeof fetch;

      render(<LiteAgentApp />);
      jest.advanceTimersByTime(50);
      await waitFor(() => expect(screen.getByText(/Worker running in the background · keep chatting/i)).toBeInTheDocument());

      // Trigger the 1500ms background poll: task transitions running -> completed (runningTaskKey becomes "")
      jest.advanceTimersByTime(1600);
      await waitFor(() =>
        expect(screen.getByText(/Got the Postgres pricing back/i)).toBeInTheDocument(),
      );
    } finally {
      jest.useRealTimers();
    }
  }, 15_000);

  it("supports Custom / Blank vibe, Venice frontier model picker, and Sign in with ChatGPT GPT-6.2 flow", async () => {
    const patchBodies: Array<Record<string, unknown>> = [];
    let currentAgent: Record<string, unknown> = {
      id: AGENT_ID,
      name: "Pip",
      vibe: "sharp_friend",
      persona: "",
      usesOwnKey: false,
      ownKeyModel: null,
      modelProvider: "managed",
      preferredModel: null,
      channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
      notes: [],
      sessions: [{ id: SESSION_ID, title: "Morning chat", updatedAt: "2026-12-03T00:00:00Z" }],
    };

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/lite-agents/me") {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-03T00:00:00Z" }],
          allowance: { day: "2026-12-03", used: 0, limit: 20 },
          limits: { maxAgents: 5, maxSessions: 256 },
          modelsConfigured: true,
          entitlement: {
            tier: "paid",
            maxAgents: 5,
            dailyCronQuota: 20,
            veniceBoostActive: false,
            managedVeniceAvailableMicroUsd: 5_000_000,
            starterAllowance: { claimed: false, remainingMicroUsd: 0 },
          },
        });
      }
      if (url === "/api/lite-agents/models") {
        return jsonResponse({
          managedDefaultModel: "deepseek-v4-1-flash",
          managedModels: [
            {
              id: "deepseek-v4-1-flash",
              label: "DeepSeek V4.1 Flash",
              group: "starter",
              starterIncluded: true,
              inputUsdPerMillion: 0.15,
              outputUsdPerMillion: 0.6,
              contextWindow: 131072,
              privacy: "private",
            },
            {
              id: "claude-sonnet-4-6",
              label: "Claude Sonnet 4.6",
              group: "frontier",
              starterIncluded: false,
              inputUsdPerMillion: 3.75,
              outputUsdPerMillion: 18.75,
              contextWindow: 200000,
              privacy: "anonymized",
            },
          ],
          codex: {
            connected: false,
            defaultModel: "gpt-6.2-sol",
            models: [
              { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", badge: "Default" },
              { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", badge: "Flagship" },
            ],
            source: "curated",
          },
        });
      }
      if (url === "/api/lite-agents/chatgpt-auth/start" && method === "POST") {
        return jsonResponse({
          verificationUrl: "https://auth.openai.com/codex/device",
          userCode: "HVR-6200",
          stateToken: "signed-state-1",
          intervalSeconds: 3,
          expiresInSeconds: 900,
        });
      }
      if (url === "/api/lite-agents/chatgpt-auth/poll" && method === "POST") {
        return jsonResponse({
          status: "connected",
          defaultModel: "gpt-6.2-sol",
          models: [
            { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", badge: "Default" },
            { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", badge: "Flagship" },
          ],
          source: "live",
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "GET") {
        return jsonResponse({ agent: currentAgent });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patchBodies.push(body);
        currentAgent = {
          ...currentAgent,
          ...(body.vibe ? { vibe: body.vibe } : {}),
          ...(body.modelProvider ? { modelProvider: body.modelProvider } : {}),
          ...("preferredModel" in body ? { preferredModel: body.preferredModel } : {}),
        };
        return jsonResponse({ agent: currentAgent });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks`) return jsonResponse({ tasks: [] });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules`) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 20 });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) return jsonResponse({ messages: [] });
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    render(<LiteAgentApp />);
    await waitFor(() => expect(screen.getByRole("button", { name: /^Settings$/i })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /^Settings$/i }));

    // 1. Select Custom / Blank vibe
    const customVibeRadio = await screen.findByRole("radio", { name: /Custom \/ Blank/i });
    fireEvent.click(customVibeRadio);
    await waitFor(() => expect(patchBodies).toContainEqual({ vibe: "custom" }));

    // 2. Open Credits/Model tab and select Claude Sonnet 4.6
    fireEvent.click(screen.getByRole("tab", { name: /Credits/i }));
    const cloudSelect = await screen.findByLabelText(/Hivra Cloud model/i);
    await waitFor(() => expect(cloudSelect).not.toBeDisabled());
    fireEvent.change(cloudSelect, { target: { value: "claude-sonnet-4-6" } });
    await waitFor(() =>
      expect(patchBodies).toContainEqual({
        ownKey: null,
        modelProvider: "managed",
        preferredModel: "claude-sonnet-4-6",
      }),
    );

    // 3. Switch to ChatGPT and start Sign in with ChatGPT device flow
    fireEvent.click(screen.getByRole("tab", { name: /^ChatGPT$/i }));
    const signInBtn = await screen.findByRole("button", { name: /Sign in with ChatGPT/i });
    fireEvent.click(signInBtn);
    await waitFor(() => expect(screen.getByText("HVR-6200")).toBeInTheDocument());
    expect(screen.getByRole("link", { name: /Open OpenAI sign-in/i })).toHaveAttribute(
      "href",
      "https://auth.openai.com/codex/device",
    );
  });

  it("handles Session expired -> Reconnect -> Cancel -> Remove expired session cleanly", async () => {
    let deleteCount = 0;
    const patchBodies: Array<Record<string, unknown>> = [];
    let currentAgent: Record<string, unknown> = {
      id: AGENT_ID,
      name: "Pip",
      vibe: "sharp_friend",
      persona: "",
      usesOwnKey: false,
      ownKeyModel: null,
      modelProvider: "codex",
      preferredModel: "gpt-6.2-astra",
      channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
      notes: [],
      sessions: [{ id: SESSION_ID, title: "Morning chat", updatedAt: "2026-12-03T00:00:00Z" }],
    };

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/lite-agents/me") {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-03T00:00:00Z" }],
          allowance: { day: "2026-12-03", used: 0, limit: 20 },
          limits: { maxAgents: 5, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url === "/api/lite-agents/models") {
        return jsonResponse({
          managedDefaultModel: "deepseek-v4-1-flash",
          managedModels: [],
          codex: {
            connected: false,
            needsReconnect: true,
            defaultModel: "gpt-6.2-sol",
            models: [
              { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", badge: "Default" },
              { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", badge: "Flagship" },
            ],
            source: "curated",
          },
        });
      }
      if (url === "/api/lite-agents/chatgpt-auth/start" && method === "POST") {
        return jsonResponse({
          verificationUrl: "https://auth.openai.com/codex/device",
          userCode: "RECON-6200",
          stateToken: "signed-state-reconnect",
          intervalSeconds: 5,
          expiresInSeconds: 900,
        });
      }
      if (url === "/api/lite-agents/chatgpt-auth" && method === "DELETE") {
        deleteCount += 1;
        return jsonResponse({ disconnected: true });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "GET") {
        return jsonResponse({ agent: currentAgent });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patchBodies.push(body);
        currentAgent = {
          ...currentAgent,
          ...(body.modelProvider ? { modelProvider: body.modelProvider } : {}),
          ...("preferredModel" in body ? { preferredModel: body.preferredModel } : {}),
        };
        return jsonResponse({ agent: currentAgent });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks`) return jsonResponse({ tasks: [] });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules`) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 20 });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) return jsonResponse({ messages: [] });
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    render(<LiteAgentApp />);
    await waitFor(() => expect(screen.getByRole("button", { name: /^Settings$/i })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /^Settings$/i }));
    fireEvent.click(screen.getByRole("tab", { name: /Credits/i }));

    expect(await screen.findAllByText("Session expired")).toHaveLength(1);
    const reconnectBtn = await screen.findByRole("button", { name: /Reconnect with ChatGPT/i });
    fireEvent.click(reconnectBtn);
    await waitFor(() => expect(screen.getByText("RECON-6200")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));
    const removeBtn = await screen.findByRole("button", { name: /Remove expired session/i });
    fireEvent.click(removeBtn);

    await waitFor(() => expect(deleteCount).toBe(1));
    await waitFor(() =>
      expect(patchBodies).toContainEqual({ modelProvider: "managed", preferredModel: null }),
    );
  });

  it("renders Dot-style quick replies, inline PostHog connect card, BYO Composio onboarding, and Proactive mode toggle", async () => {
    const sentMessages: string[] = [];
    const patchBodies: Array<Record<string, unknown>> = [];
    let hasComposioKey = false;

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/lite-agents/me") {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-03T00:00:00Z" }],
          allowance: { day: "2026-12-03", used: 0, limit: 20 },
          limits: { maxAgents: 5, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url === "/api/account/composio/key" && method === "GET") {
        return jsonResponse({ data: { enabled: true, hasKey: hasComposioKey, keyPreview: hasComposioKey ? "ck_...99" : null } });
      }
      if (url === "/api/account/composio/key" && method === "POST") {
        hasComposioKey = true;
        return jsonResponse({ data: { enabled: true, hasKey: true, keyPreview: "ck_...99" } });
      }
      if (url === "/api/account/composio/connected-apps") {
        return jsonResponse({ data: { apps: [] } });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "GET") {
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: "Pip",
            vibe: "sharp_friend",
            persona: "",
            usesOwnKey: false,
            ownKeyModel: null,
            proactiveMode: "on",
            channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
            notes: [],
            sessions: [{ id: SESSION_ID, title: "Grant check", updatedAt: "2026-12-03T00:00:00Z" }],
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patchBodies.push(body);
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: "Pip",
            vibe: "sharp_friend",
            persona: "",
            usesOwnKey: false,
            ownKeyModel: null,
            proactiveMode: body.proactiveMode ?? "on",
            channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
            notes: [],
            sessions: [{ id: SESSION_ID, title: "Grant check", updatedAt: "2026-12-03T00:00:00Z" }],
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}/messages` && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { content: string };
        sentMessages.push(body.content);
        return jsonResponse({
          reply: { id: 3, role: "assistant", content: "Got it!", bubbles: ["Got it!"], createdAt: "2026-12-03T13:45:00Z" },
          allowance: null,
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) {
        return jsonResponse({
          messages: [
            {
              id: 1,
              role: "assistant",
              content: "Have you already attended an Enterprise drop-in?",
              bubbles: ["Have you already attended an Enterprise drop-in?"],
              actions: [
                { type: "quick_replies", options: ["Yes, I've attended one", "No, not yet"] },
                { type: "connect_app", slug: "posthog", label: "PostHog", status: "needs_composio_key", reason: "Check where new users drop off." },
              ],
              createdAt: "2026-12-03T13:44:00Z",
            },
          ],
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks`) return jsonResponse({ tasks: [] });
      if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules`) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 20 });
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    render(<LiteAgentApp />);
    const qrBtn = await screen.findByRole("button", { name: "Yes, I've attended one" });
    expect(screen.getByText("PostHog")).toBeInTheDocument();

    const connectButtons = screen.getAllByRole("button", { name: /^Connect$/i });
    fireEvent.click(connectButtons[connectButtons.length - 1]);
    expect(await screen.findByText(/Link your own Composio account once to connect PostHog/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /Check-ins/i }));
    const offRadio = await screen.findByRole("radio", { name: /^Off$/i });
    fireEvent.click(offRadio);
    await waitFor(() => expect(patchBodies).toContainEqual({ proactiveMode: "off" }));

    fireEvent.click(qrBtn);
    await waitFor(() => expect(sentMessages).toContain("Yes, I've attended one"));
  });

  it("supports live voice call, composer dictation, and durable task progress text", async () => {
    const sentMessages: string[] = [];
    const spokenTexts: string[] = [];
    const createdRecognizers: MockSpeechRecognition[] = [];

    class MockSpeechRecognition {
      lang = "en-US";
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onresult: ((e: unknown) => void) | null = null;
      stop = jest.fn(() => {
        this.onend?.();
      });
      abort = jest.fn();
      start = jest.fn(() => {
        this.onstart?.();
      });
      constructor() {
        createdRecognizers.push(this);
      }
    }

    const origSpeechRec = (window as unknown as Record<string, unknown>).SpeechRecognition;
    const origSpeechSynth = window.speechSynthesis;
    const origUtterance = (globalThis as unknown as Record<string, unknown>).SpeechSynthesisUtterance;

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/lite-agents/me") {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-01T00:00:00Z" }],
          allowance: { day: "2026-12-03", used: 0, limit: 20 },
          limits: { maxAgents: 5, maxSessions: 20 },
          modelsConfigured: true,
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}` && method === "GET") {
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: "Pip",
            vibe: "sharp_friend",
            persona: "",
            usesOwnKey: false,
            ownKeyModel: null,
            proactiveMode: "on",
            channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
            notes: [],
            sessions: [{ id: SESSION_ID, title: "Voice test", updatedAt: "2026-12-03T00:00:00Z" }],
          },
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}/messages` && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { content: string };
        sentMessages.push(body.content);
        return jsonResponse({
          reply: {
            id: 9,
            role: "assistant",
            content: "On it, checking your inbox now.",
            bubbles: ["On it, checking your inbox now."],
            createdAt: "2026-12-03T14:00:00Z",
          },
          allowance: null,
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) {
        return jsonResponse({ messages: [] });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks`) {
        return jsonResponse({
          tasks: [
            {
              id: "task-durable-1",
              sessionId: SESSION_ID,
              title: "Deep research",
              status: "running",
              approvalSummary: null,
              progressText: "Step 6/24 · Continuing…",
              result: null,
            },
          ],
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules`) {
        return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 20 });
      }
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    try {
      delete (window as unknown as Record<string, unknown>).SpeechRecognition;
      delete (window as unknown as Record<string, unknown>).webkitSpeechRecognition;

      render(<LiteAgentApp />);
      expect(await screen.findByText(/Step 6\/24 · Continuing… · keep chatting/i)).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: /Start voice call/i }));
      expect(await screen.findByText(/Browser voice unavailable/i)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /End voice call/i }));
      expect(screen.queryByRole("dialog", { name: /Live call with Pip/i })).not.toBeInTheDocument();

      (window as unknown as Record<string, unknown>).SpeechRecognition = MockSpeechRecognition;
      class MockUtterance {
        text: string;
        rate = 1;
        pitch = 1;
        voice: unknown = null;
        onstart: (() => void) | null = null;
        onend: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(text: string) {
          this.text = text;
        }
      }
      (globalThis as unknown as Record<string, unknown>).SpeechSynthesisUtterance = MockUtterance;
      const cancelMock = jest.fn();
      Object.defineProperty(window, "speechSynthesis", {
        configurable: true,
        value: {
          cancel: cancelMock,
          getVoices: () => [],
          speak: (u: { text: string; onstart: (() => void) | null }) => {
            spokenTexts.push(u.text);
            u.onstart?.();
          },
        },
      });

      fireEvent.click(screen.getByRole("button", { name: /Start voice call/i }));
      expect(await screen.findByText(/Listening… speak naturally/i)).toBeInTheDocument();
      expect(createdRecognizers.length).toBeGreaterThan(0);

      act(() => {
        createdRecognizers[createdRecognizers.length - 1]?.onresult?.({
          resultIndex: 0,
          results: {
            length: 1,
            0: { isFinal: true, length: 1, 0: { transcript: "Check my emails", confidence: 0.98 } },
          },
        });
      });

      await waitFor(() => expect(sentMessages).toContain("Check my emails"));
      await waitFor(() => expect(spokenTexts).toContain("On it, checking your inbox now."));
      expect(await screen.findByRole("button", { name: /Interrupt and speak/i })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: /End voice call/i }));
      expect(cancelMock).toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: /Dictate message/i }));
      act(() => {
        createdRecognizers[createdRecognizers.length - 1]?.onresult?.({
          resultIndex: 0,
          results: {
            length: 1,
            0: { isFinal: true, length: 1, 0: { transcript: "Draft a launch note", confidence: 0.95 } },
          },
        });
      });
      expect(screen.getByPlaceholderText(/Message Pip/i)).toHaveValue("Draft a launch note");
      fireEvent.click(screen.getByRole("button", { name: /Stop voice dictation/i }));
    } finally {
      if (origSpeechRec === undefined) delete (window as unknown as Record<string, unknown>).SpeechRecognition;
      else (window as unknown as Record<string, unknown>).SpeechRecognition = origSpeechRec;
      Object.defineProperty(window, "speechSynthesis", { configurable: true, value: origSpeechSynth });
      if (origUtterance === undefined) delete (globalThis as unknown as Record<string, unknown>).SpeechSynthesisUtterance;
      else (globalThis as unknown as Record<string, unknown>).SpeechSynthesisUtterance = origUtterance;
    }
  });

  it("includes Apps shortcut in the plus menu and 1-click Start beside stopped cloud computers in Channels", async () => {
    const startRequests: Array<{ url: string; body: unknown }> = [];
    const stoppedTarget = {
      id: "vm-1",
      kind: "cloud_computer",
      name: "MY_UBUNTU_DESKTOP",
      label: "Ubuntu desktop",
      status: "stopped",
      online: false,
    };
    const provisioningTarget = {
      id: "vm-2",
      kind: "cloud_computer",
      name: "BUILDING_BOX",
      label: "Ubuntu desktop",
      status: "provisioning",
      online: false,
    };

    const agentWithStoppedVm = {
      id: "agent-vm-1",
      name: "Pip",
      avatarUrl: null,
      vibe: "sharp_friend",
      persona: "",
      createdAt: "2026-12-02T00:00:00Z",
      usesOwnKey: false,
      ownKeyModel: null,
      proactiveMode: "on",
      sharedMemoryConnected: true,
      sessions: [{ id: "sess-vm-1", title: "New chat", updatedAt: "2026-12-02T00:00:00Z" }],
      channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
      compute: {
        canUseCloudSandbox: true,
        canUseHomeComputer: true,
        targets: [stoppedTarget, provisioningTarget],
      },
      memories: [],
    };

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();
      if (url.endsWith("/api/lite-agents/me")) {
        return jsonResponse({
          agents: [{ id: agentWithStoppedVm.id, name: agentWithStoppedVm.name, createdAt: agentWithStoppedVm.createdAt, avatarUrl: null }],
          allowance: {
            used: 0,
            limit: 20,
            remaining: 20,
            resetsAt: "2026-12-03T00:00:00Z",
            starterAllowance: { claimed: true, remainingMicroUsd: 50000, remainingDailyMicroUsd: 50000 },
            managedVeniceAvailableMicroUsd: 0,
          },
          starterAllowance: { claimed: true, remainingMicroUsd: 50000, remainingDailyMicroUsd: 50000 },
          managedVeniceAvailableMicroUsd: 0,
          limits: { maxAgents: 5, maxSessions: 256, dailyMessages: 20 },
          entitlement: {
            tier: "builder",
            maxAgents: 5,
            starterAllowance: { claimed: true, remainingMicroUsd: 50000, remainingDailyMicroUsd: 50000 },
            managedVeniceAvailableMicroUsd: 0,
          },
        });
      }
      if (url.includes("/sessions/")) {
        return jsonResponse({ messages: [] });
      }
      if (url.includes("/api/lite-agents/agents/agent-vm-1/tasks")) {
        return jsonResponse({ tasks: [] });
      }
      if (url.includes("/api/lite-agents/agents/agent-vm-1/schedules")) {
        return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 20 });
      }
      if (url.endsWith("/api/lite-agents/agents/agent-vm-1")) {
        return jsonResponse({ agent: agentWithStoppedVm });
      }
      if (url.includes("/api/composio/")) {
        return jsonResponse({ configured: false, hasKey: false, keyPreview: null, connectedApps: [], items: [] });
      }
      if (url.includes("/api/pwa/push/config")) {
        return jsonResponse({ success: true, data: { enabled: false, subscribedCount: 0, endpoints: [] } });
      }
      if (url.includes("/api/hivra/agents/vm-1/action") && method === "POST") {
        startRequests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
        return jsonResponse({ ok: true, status: "starting" });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    render(<LiteAgentApp />);
    expect(await screen.findByPlaceholderText(/Message Pip/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Attach or quick actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Apps \(Composio\)/i }));
    expect(await screen.findByRole("tab", { name: "Apps", selected: true })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Channels" }));
    const startButtons = await screen.findAllByRole("button", { name: /^Start$/i });
    expect(startButtons).toHaveLength(1);
    fireEvent.click(startButtons[0]);
    await waitFor(() => expect(startRequests.length).toBe(1));
    expect(startRequests[0].body).toEqual({ action: "start" });
  });

  it("renders inline suggest_watch card, creates watch in current session, and displays Last checked / Why I pinged / Pause view", async () => {
    const now = Date.now();
    const watchList: Array<Record<string, unknown>> = [];
    const createdBodies: Array<Record<string, unknown>> = [];
    const patchedBodies: Array<Record<string, unknown>> = [];
    let checkCount = 0;

    const agentWithStatus = {
      id: AGENT_ID,
      name: "Pip",
      avatarUrl: null,
      vibe: "sharp_friend",
      persona: "",
      createdAt: "2026-12-02T00:00:00Z",
      usesOwnKey: false,
      ownKeyModel: null,
      proactiveMode: "on",
      proactiveStatus: {
        lastCheckedAt: now - 15 * 60_000,
        lastOutcome: "silent",
        lastOutcomeReason: "Nothing urgent to interrupt you about today.",
        lastPingedAt: null,
        lastPingReason: null,
      },
      sharedMemoryConnected: false,
      sessions: [{ id: SESSION_ID, title: "Hermes watch thread", updatedAt: "2026-12-04T10:00:00Z" }],
      channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
      notes: [],
    };

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();
      if (url === "/api/lite-agents/me") {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-02T00:00:00Z", avatarUrl: null }],
          allowance: { day: "2026-12-04", used: 1, limit: 20 },
          limits: { maxAgents: 1, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}`) {
        return jsonResponse({ agent: agentWithStatus });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/tasks`) {
        return jsonResponse({ tasks: [] });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/schedules`) {
        return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 3 });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/watches` && method === "GET") {
        return jsonResponse({
          watches: watchList,
          limits: { maxActive: 1, minIntervalMinutes: 1440 },
          activeCount: watchList.filter((w) => w.enabled).length,
        });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/watches` && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        createdBodies.push(body);
        const created = {
          id: "00000000-0000-4000-8000-000000000099",
          title: body.title,
          what: body.what,
          sourceKind: "github_releases",
          sourceUrl: "https://github.com/NousResearch/hermes-agent/releases",
          sourceLabel: "Release notes",
          compareUrl: "https://github.com/hivra-cloud/hivra/blob/canary/pin.txt",
          compareLabel: "Hivra pin",
          pingCriteria: body.pingCriteria,
          originSessionId: body.originSessionId ?? null,
          channel: body.channel ?? "web",
          intervalMinutes: 1440,
          enabled: true,
          nextRunAt: now + 86_400_000,
          lastCheckedAt: now - 5 * 60_000,
          lastOutcome: "pinged",
          lastOutcomeReason: "Hermes v0.9.1 is newer than Hivra pin v0.9.0",
          lastPingedAt: now - 5 * 60_000,
          lastPingReason: "Hermes v0.9.1 is newer than Hivra pin v0.9.0",
          lastPingLinks: [
            { label: "Release notes", url: "https://github.com/NousResearch/hermes-agent/releases/tag/v0.9.1" },
            { label: "Hivra pin", url: "https://github.com/hivra-cloud/hivra/blob/canary/pin.txt" },
          ],
          recentChecks: [
            {
              checkedAt: now - 5 * 60_000,
              outcome: "pinged",
              changed: true,
              reason: "Hermes v0.9.1 is newer than Hivra pin v0.9.0",
            },
          ],
          createdAt: "2026-12-04T10:00:00Z",
          updatedAt: "2026-12-04T10:00:00Z",
        };
        watchList.splice(0, watchList.length, created);
        return jsonResponse({ watch: created }, 201);
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/watches/00000000-0000-4000-8000-000000000099/check` && method === "POST") {
        checkCount += 1;
        return jsonResponse({ outcome: "unchanged", changed: false, pinged: false, reason: "No change since last check." });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/watches/00000000-0000-4000-8000-000000000099` && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patchedBodies.push(body);
        if (watchList[0]) watchList[0] = { ...watchList[0], enabled: body.enabled };
        return jsonResponse({ watch: watchList[0] });
      }
      if (url === `/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) {
        return jsonResponse({
          messages: [
            {
              id: 1,
              role: "assistant",
              content: "Want me to watch Hermes releases and tell you when Hivra needs an update?",
              bubbles: ["Want me to watch Hermes releases and tell you when Hivra needs an update?"],
              actions: [
                {
                  type: "suggest_watch",
                  title: "Hermes releases vs Hivra pin",
                  what: "Watch Hermes releases against Hivra pin",
                  sourceUrl: "https://github.com/NousResearch/hermes-agent/releases",
                  sourceLabel: "Release notes",
                  compareUrl: "https://github.com/hivra-cloud/hivra/blob/canary/pin.txt",
                  compareLabel: "Hivra pin",
                  pingCriteria: "Only ping if Hermes shipped a newer release than Hivra pins",
                  intervalMinutes: 1440,
                  reason: "Checks daily and only speaks when Hivra needs an update.",
                },
              ],
            },
          ],
        });
      }
      if (url.includes("/api/composio/")) {
        return jsonResponse({ configured: false, hasKey: false, keyPreview: null, connectedApps: [], items: [] });
      }
      if (url.includes("/api/pwa/push/config")) {
        return jsonResponse({ success: true, data: { enabled: false, subscribedCount: 0, endpoints: [] } });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    render(<LiteAgentApp />);
    expect(await screen.findByText("Hermes releases vs Hivra pin")).toBeInTheDocument();
    expect(screen.getByText(/Checks daily · only pings on change/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Start watching$/i }));
    await waitFor(() => expect(createdBodies).toHaveLength(1));
    expect(createdBodies[0].originSessionId).toBe(SESSION_ID);

    const manageBtn = await screen.findByRole("button", { name: /Watching · Manage/i });
    fireEvent.click(manageBtn);

    expect(await screen.findByText(/Nothing urgent to interrupt you about today\./i)).toBeInTheDocument();
    expect(screen.getByText("1 / 1 daily")).toBeInTheDocument();
    expect(screen.getByText(/Why I pinged/i)).toBeInTheDocument();
    expect(screen.getAllByText(/Hermes v0\.9\.1 is newer than Hivra pin v0\.9\.0/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Check history \(1\)/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Check now: Hermes releases vs Hivra pin/i }));
    await waitFor(() => expect(checkCount).toBe(1));
    expect(await screen.findByText(/No change since last check\./i)).toBeInTheDocument();

    const pauseBtn = screen.getByRole("button", { name: /Pause Hermes releases vs Hivra pin/i });
    await waitFor(() => expect(pauseBtn).not.toBeDisabled());
    fireEvent.click(pauseBtn);
    await waitFor(() => expect(patchedBodies).toContainEqual({ enabled: false }));
  });

  it("shows Paused · Manage for paused suggested watches, blocks unsafe javascript: links, and surfaces watch check errors as alerts", async () => {
    const pausedWatch = {
      id: "watch-2",
      title: "Paused watch",
      what: "Watch releases",
      sourceKind: "github_releases",
      sourceUrl: "https://github.com/NousResearch/hermes-agent/releases",
      sourceLabel: "Release notes",
      compareUrl: null,
      compareLabel: null,
      pingCriteria: "Ping on change",
      intervalMinutes: 1440,
      channel: "web",
      originSessionId: SESSION_ID,
      enabled: false,
      lastCheckedAt: Date.now() - 10 * 60_000,
      lastOutcome: "pinged",
      lastOutcomeReason: "Found update",
      lastPingedAt: Date.now() - 10 * 60_000,
      lastPingReason: "New release shipped",
      lastPingLinks: [
        { label: "Safe link", url: "https://github.com/NousResearch/hermes-agent/releases" },
        { label: "Bad XSS link", url: "javascript:alert(1)" },
      ],
      nextRunAt: Date.now() + 86_400_000,
      createdAt: Date.now() - 86_400_000,
      recentChecks: [],
    };

    const agentFixture = {
      id: AGENT_ID,
      name: "Pip",
      persona: "Helpful personal assistant.",
      vibe: "default",
      modelProvider: "managed",
      preferredModel: "deepseek-v4-1-flash",
      hasOwnKey: false,
      webSearch: true,
      proactiveMode: "on",
      proactiveStatus: null,
      sharedMemoryConnected: false,
      sessions: [{ id: SESSION_ID, title: "Paused watch thread", updatedAt: "2026-12-04T10:00:00Z" }],
      channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
      notes: [],
    };

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/lite-agents/me")) {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-02T00:00:00Z", avatarUrl: null }],
          allowance: { day: "2026-12-04", used: 1, limit: 20 },
          limits: { maxAgents: 1, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url.endsWith("/api/lite-agents/models")) {
        return jsonResponse({
          managedDefaultModel: "deepseek-v4-1-flash",
          managedModels: [{ id: "deepseek-v4-1-flash", label: "DeepSeek V4.1 Flash", recommended: true }],
          codex: { connected: false, needsReconnect: false, defaultModel: "gpt-5.4", models: [] },
        });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}`)) {
        return jsonResponse({ agent: agentFixture });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/tasks`)) {
        return jsonResponse({ tasks: [] });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/schedules`)) {
        return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 3 });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/watches`)) {
        return jsonResponse({ watches: [pausedWatch], limits: { maxActive: 1, minIntervalMinutes: 1440 } });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/watches/watch-2/check`) && method === "POST") {
        return jsonResponse({
          outcome: "error",
          changed: false,
          pinged: false,
          reason: "Watch probe failed (HTTP 502).",
          watch: pausedWatch,
        });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`)) {
        return jsonResponse({
          messages: [
            {
              id: 1,
              role: "assistant",
              content: "Want me to watch Hermes releases?",
              bubbles: ["Want me to watch Hermes releases?"],
              actions: [
                {
                  type: "suggest_watch",
                  title: "Paused watch",
                  what: "Watch releases",
                  sourceUrl: "https://github.com/NousResearch/hermes-agent/releases",
                  sourceLabel: "Release notes",
                  pingCriteria: "Ping on change",
                  intervalMinutes: 1440,
                },
              ],
            },
          ],
        });
      }
      if (url.includes("/api/composio/")) {
        return jsonResponse({ configured: false, hasKey: false, keyPreview: null, connectedApps: [], items: [] });
      }
      if (url.includes("/api/pwa/push/config")) {
        return jsonResponse({ success: true, data: { enabled: false, subscribedCount: 0, endpoints: [] } });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    render(<LiteAgentApp />);
    const pausedManageBtn = await screen.findByRole("button", { name: /Paused · Manage/i });
    fireEvent.click(pausedManageBtn);

    expect(await screen.findByRole("link", { name: "Safe link" })).toHaveAttribute(
      "href",
      "https://github.com/NousResearch/hermes-agent/releases",
    );
    expect(screen.queryByRole("link", { name: "Bad XSS link" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Check now: Paused watch/i }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Watch probe failed (HTTP 502).");
  });

  it("renders verified desktop screenshot attachments on assistant replies and blocks unsafe non-data URLs", async () => {
    const fakeJpeg = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";
    const agentFixture = {
      id: AGENT_ID,
      name: "Pip",
      persona: "Helpful personal assistant.",
      vibe: "default",
      modelProvider: "managed",
      preferredModel: "deepseek-v4-1-flash",
      hasOwnKey: false,
      webSearch: true,
      proactiveMode: "on",
      proactiveStatus: null,
      sharedMemoryConnected: false,
      sessions: [{ id: SESSION_ID, title: "Desktop session", updatedAt: "2026-12-04T21:00:00Z" }],
      channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
      notes: [],
    };
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/lite-agents/me")) {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-02T00:00:00Z", avatarUrl: null }],
          allowance: { day: "2026-12-04", used: 1, limit: 20 },
          limits: { maxAgents: 1, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url.endsWith("/api/lite-agents/models")) {
        return jsonResponse({
          managedDefaultModel: "deepseek-v4-1-flash",
          managedModels: [{ id: "deepseek-v4-1-flash", label: "DeepSeek V4.1 Flash", recommended: true }],
          codex: { connected: false, needsReconnect: false, defaultModel: "gpt-6.2-sol", models: [] },
        });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}`)) return jsonResponse({ agent: agentFixture });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/tasks`)) return jsonResponse({ tasks: [] });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/schedules`)) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 3 });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/watches`)) return jsonResponse({ watches: [], limits: { maxActive: 1, minIntervalMinutes: 1440 } });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`)) {
        return jsonResponse({
          messages: [
            {
              id: 1,
              role: "assistant",
              content: "Clicked Deploy on your cloud desktop.",
              bubbles: ["Clicked Deploy on your cloud desktop."],
              attachments: [
                { kind: "image", name: "screen.jpg", mimeType: "image/jpeg", dataUrl: fakeJpeg, sizeBytes: 120 },
                { kind: "image", name: "evil.jpg", mimeType: "image/jpeg", dataUrl: "https://evil.example/track.png", sizeBytes: 10 },
              ],
            },
          ],
        });
      }
      if (url.includes("/api/composio/")) return jsonResponse({ configured: false, hasKey: false, keyPreview: null, connectedApps: [], items: [] });
      if (url.includes("/api/pwa/push/config")) return jsonResponse({ success: true, data: { enabled: false, subscribedCount: 0, endpoints: [] } });
      return jsonResponse({});
    }) as unknown as typeof fetch;

    render(<LiteAgentApp />);
    expect(await screen.findByRole("button", { name: "View screen.jpg" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "View evil.jpg" })).not.toBeInTheDocument();
  });

  it("supports Allow 10 min home CUA pass, live preview lightbox, 1-click Stop revocation, and collapsed multi-task strip", async () => {
    const HOME_ID = "22222222-2222-4222-8222-222222222222";
    const fakeJpeg = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";
    const futureExpiry = new Date(Date.now() + 580_000).toISOString();
    let granted = false;
    let revoked = false;
    const postedBodies: Array<{ url: string; body: unknown }> = [];

    const agentFixture = {
      id: AGENT_ID,
      name: "Pip",
      persona: "Helpful personal assistant.",
      vibe: "default",
      modelProvider: "managed",
      preferredModel: "deepseek-v4-1-flash",
      hasOwnKey: false,
      webSearch: true,
      proactiveMode: "on",
      proactiveStatus: null,
      sharedMemoryConnected: false,
      compute: {
        canUseHomeComputer: true,
        canUseCloudSandbox: true,
        targets: [{ id: HOME_ID, kind: "home_computer", name: "Ash's Mac", online: true, status: "online" }],
      },
      sessions: [{ id: SESSION_ID, title: "Desktop workflow", updatedAt: "2026-12-04T21:00:00Z" }],
      channels: { telegramConnected: false, whatsappConnected: false, discordConnected: false, webhookConnected: false },
      notes: [],
    };

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/lite-agents/me")) {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-02T00:00:00Z", avatarUrl: null }],
          allowance: { day: "2026-12-04", used: 1, limit: 20 },
          limits: { maxAgents: 1, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url.endsWith("/api/lite-agents/models")) {
        return jsonResponse({
          managedDefaultModel: "deepseek-v4-1-flash",
          managedModels: [{ id: "deepseek-v4-1-flash", label: "DeepSeek V4.1 Flash", recommended: true }],
          codex: { connected: false, needsReconnect: false, defaultModel: "gpt-6.2-sol", models: [] },
        });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}`)) return jsonResponse({ agent: agentFixture });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/tasks`) && method === "GET") {
        return jsonResponse({
          tasks: granted
            ? [
                {
                  id: "task-cua-1",
                  sessionId: SESSION_ID,
                  title: "Open Linear inbox",
                  status: "running",
                  approvalSummary: null,
                  progressText: "Opening linear.app · step 2",
                  previewImageUrl: fakeJpeg,
                  result: null,
                },
                {
                  id: "task-bg-2",
                  sessionId: SESSION_ID,
                  title: "Check GitHub PRs",
                  status: "running",
                  approvalSummary: null,
                  progressText: "Searching PRs · step 1",
                  previewImageUrl: "https://evil.example/nope.png",
                  result: null,
                },
              ]
            : [
                {
                  id: "task-cua-1",
                  sessionId: SESSION_ID,
                  title: "Open Linear inbox",
                  status: "awaiting_approval",
                  approvalSummary: "Click (420, 80) on your computer and take a screenshot afterward",
                  approvalKind: "home_cua",
                  approvalTargetId: HOME_ID,
                  progressText: "Open Linear inbox",
                  previewImageUrl: fakeJpeg,
                  result: null,
                },
              ],
          cuaGrants:
            granted && !revoked
              ? [{ targetId: HOME_ID, sessionId: SESSION_ID, expiresAt: futureExpiry, remainingMs: 580_000 }]
              : [],
        });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/tasks/task-cua-1/approve`) && method === "POST") {
        postedBodies.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
        granted = true;
        return jsonResponse({
          task: { id: "task-cua-1", status: "queued" },
          cuaGrants: [{ targetId: HOME_ID, sessionId: SESSION_ID, expiresAt: futureExpiry, remainingMs: 580_000 }],
        });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/cua-grants/${HOME_ID}/revoke`) && method === "POST") {
        postedBodies.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
        revoked = true;
        return jsonResponse({ revoked: true, tasks: [], cuaGrants: [] });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/schedules`)) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 3 });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/watches`)) return jsonResponse({ watches: [], limits: { maxActive: 1, minIntervalMinutes: 1440 } });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`)) return jsonResponse({ messages: [] });
      if (url.includes("/api/composio/")) return jsonResponse({ configured: false, hasKey: false, keyPreview: null, connectedApps: [], items: [] });
      if (url.includes("/api/pwa/push/config")) return jsonResponse({ success: true, data: { enabled: false, subscribedCount: 0, endpoints: [] } });
      return jsonResponse({});
    }) as unknown as typeof fetch;

    render(<LiteAgentApp />);

    const allow10mBtn = await screen.findByRole("button", { name: /Allow 10 min/i });
    expect(screen.getByRole("button", { name: /^Once$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Deny$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Inspect live desktop preview for Open Linear inbox/i })).toBeInTheDocument();

    fireEvent.click(allow10mBtn);

    expect(await screen.findByText(/Screen control active on/i)).toBeInTheDocument();
    expect(screen.getByText(/10m left/i)).toBeInTheDocument();
    expect(screen.getByText("2 tasks running")).toBeInTheDocument();
    expect(postedBodies[0]).toEqual({
      url: `/api/lite-agents/agents/${AGENT_ID}/tasks/task-cua-1/approve`,
      body: { approved: true, grantMode: "session_10m" },
    });

    const detailsBtn = screen.getByRole("button", { name: /Details/i });
    expect(detailsBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(detailsBtn);
    expect(screen.getByText("Check GitHub PRs")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Inspect live desktop preview for Check GitHub PRs/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Stop screen control on Ash's Mac/i }));
    await waitFor(() => expect(screen.queryByText(/Screen control active on/i)).not.toBeInTheDocument());
    expect(postedBodies[1]?.url).toBe(`/api/lite-agents/agents/${AGENT_ID}/cua-grants/${HOME_ID}/revoke`);
  });
  it("verifies and saves Anthropic BYOK with Vault sync, supports keyless model switch, live refresh, and web search toggle", async () => {
    const VAULT_OPENAI_ID = "00000000-0000-4000-8000-000000000055";
    const VAULT_ANTH_ID = "00000000-0000-4000-8000-000000000066";
    const patchedBodies: Array<Record<string, unknown>> = [];
    let verifySavedCalls = 0;

    let agentState: Record<string, unknown> = {
      id: AGENT_ID,
      name: "Pip",
      persona: "Helpful assistant.",
      vibe: "default",
      usesOwnKey: false,
      ownKeyModel: null,
      ownKeyProvider: null,
      ownKeyWire: null,
      ownKeyBaseUrl: null,
      ownKeyPreview: null,
      ownKeyVaultId: null,
      ownKeyAllowSearch: false,
      modelProvider: "managed",
      preferredModel: null,
      notes: [],
      sessions: [{ id: SESSION_ID, title: "New chat", updatedAt: "2026-12-05T00:00:00Z" }],
    };

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith("/api/lite-agents/me")) {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-05T00:00:00Z" }],
          allowance: { day: "2026-12-05", used: 0, limit: 20 },
          limits: { maxAgents: 1, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url.endsWith("/api/lite-agents/models")) {
        return jsonResponse({
          managedDefaultModel: "deepseek-v4-1-flash",
          managedModels: [],
          codex: { connected: false, defaultModel: "gpt-6.2-sol", models: [], source: "curated" },
          byok: {
            presets: [],
            vaultKeys: [
              {
                id: VAULT_OPENAI_ID,
                providerId: "openai",
                name: "OpenAI",
                keyPreview: "sk-p...9911",
                updatedAt: "2026-12-05T00:00:00Z",
              },
            ],
          },
        });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}`) && method === "GET") {
        return jsonResponse({ agent: agentState });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}`) && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patchedBodies.push(body);
        const okPatch = body.ownKey as Record<string, unknown> | null | undefined;
        if (okPatch === null) {
          agentState = {
            ...agentState,
            usesOwnKey: false,
            ownKeyModel: null,
            ownKeyProvider: null,
            ownKeyWire: null,
            ownKeyPreview: null,
            ownKeyVaultId: null,
            ownKeyAllowSearch: false,
          };
        } else if (okPatch) {
          agentState = {
            ...agentState,
            usesOwnKey: true,
            ownKeyProvider: (okPatch.providerId as string | undefined) ?? agentState.ownKeyProvider ?? "anthropic",
            ownKeyWire: (okPatch.wire as string | undefined) ?? agentState.ownKeyWire ?? "anthropic",
            ownKeyModel: (okPatch.model as string | undefined) ?? agentState.ownKeyModel ?? "claude-sonnet-4-6",
            ownKeyPreview: okPatch.apiKey ? "sk-ant-...8877" : (agentState.ownKeyPreview ?? "sk-ant-...8877"),
            ownKeyVaultId: okPatch.saveToVault ? VAULT_ANTH_ID : (agentState.ownKeyVaultId ?? null),
            ownKeyAllowSearch:
              typeof okPatch.allowManagedSearch === "boolean"
                ? okPatch.allowManagedSearch
                : Boolean(agentState.ownKeyAllowSearch),
          };
        }
        return jsonResponse({ agent: agentState });
      }
      if (url.endsWith("/api/lite-agents/byok/verify") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (body.apiKey === "sk-ant-api03-invalid") {
          return jsonResponse(
            { ok: false, code: "own_key_auth_failed", error: "Anthropic rejected this API key." },
            401,
          );
        }
        return jsonResponse({
          ok: true,
          providerId: "anthropic",
          wire: "anthropic",
          baseUrl: "https://api.anthropic.com/v1",
          keyPreview: "sk-ant-...8877",
          models: [
            { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", badge: "Recommended" },
            { id: "claude-opus-4-7", label: "Claude Opus 4.7", badge: "Flagship" },
          ],
          defaultModel: "claude-sonnet-5-5",
          source: "live",
        });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/own-key/verify`) && method === "POST") {
        verifySavedCalls += 1;
        return jsonResponse({
          ok: true,
          providerId: "anthropic",
          wire: "anthropic",
          baseUrl: "https://api.anthropic.com/v1",
          keyPreview: "sk-ant-...8877",
          models: [
            { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
            { id: "claude-opus-4-7", label: "Claude Opus 4.7" },
            { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
          ],
          source: "live",
        });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/tasks`)) return jsonResponse({ tasks: [], cuaGrants: [] });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/schedules`)) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 3 });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/watches`)) return jsonResponse({ watches: [], limits: { maxActive: 1, minIntervalMinutes: 1440 } });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`)) return jsonResponse({ messages: [] });
      if (url.includes("/api/composio/")) return jsonResponse({ configured: false, hasKey: false, keyPreview: null, connectedApps: [], items: [] });
      if (url.includes("/api/pwa/push/config")) return jsonResponse({ success: true, data: { enabled: false, subscribedCount: 0, endpoints: [] } });
      return jsonResponse({});
    }) as unknown as typeof fetch;

    render(<LiteAgentApp />);
    const settingsBtn = await screen.findByRole("button", { name: /^Settings$/i });
    fireEvent.click(settingsBtn);
    fireEvent.click(await screen.findByRole("tab", { name: /^Credits$/i }));
    fireEvent.click(await screen.findByRole("tab", { name: /^Own key$/i }));

    // Saved Hivra Vault key chip appears
    expect(await screen.findByText(/sk-p...9911/i)).toBeInTheDocument();

    // Bad key fails live verification before patching
    const keyInput = screen.getByLabelText(/^API key$/i);
    fireEvent.change(keyInput, { target: { value: "sk-ant-api03-invalid" } });
    fireEvent.click(screen.getByRole("button", { name: /Test & save key/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Anthropic rejected this API key/i);
    expect(patchedBodies).toHaveLength(0);

    // Valid Anthropic key verifies, syncs to Vault, and saves cleanly
    fireEvent.change(keyInput, { target: { value: "sk-ant-api03-valid8877" } });
    fireEvent.click(screen.getByRole("button", { name: /Test & save key/i }));

    await waitFor(() => expect(patchedBodies).toHaveLength(1));
    expect(patchedBodies[0]).toEqual({
      ownKey: {
        providerId: "anthropic",
        wire: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        model: "claude-sonnet-5-5",
        apiKey: "sk-ant-api03-valid8877",
        saveToVault: true,
      },
    });

    expect(await screen.findByText("In Vault")).toBeInTheDocument();
    expect(screen.getByText("Anthropic · Claude Sonnet 5.5 (own key)")).toBeInTheDocument();

    // Switch model WITHOUT re-pasting the API key
    const activeModelSelect = screen.getByLabelText(/^Model$/i);
    fireEvent.change(activeModelSelect, { target: { value: "claude-opus-4-7" } });
    await waitFor(() => expect(patchedBodies).toHaveLength(2));
    expect(patchedBodies[1]).toEqual({ ownKey: { model: "claude-opus-4-7" } });

    // Opt-in web search toggle
    fireEvent.click(screen.getByLabelText(/Allow Hivra web search/i));
    await waitFor(() => expect(patchedBodies).toHaveLength(3));
    expect(patchedBodies[2]).toEqual({ ownKey: { allowManagedSearch: true } });

    // Live test & refresh models uses saved encrypted key endpoint
    fireEvent.click(screen.getByRole("button", { name: /Test & refresh models/i }));
    await waitFor(() => expect(verifySavedCalls).toBe(1));
  });

  it("activates a saved Hivra Vault key in one click without exposing the raw secret", async () => {
    const VAULT_OPENAI_ID = "00000000-0000-4000-8000-000000000055";
    const verifyBodies: Array<Record<string, unknown>> = [];
    const patchedBodies: Array<Record<string, unknown>> = [];

    let agentState: Record<string, unknown> = {
      id: AGENT_ID,
      name: "Pip",
      persona: "Helpful assistant.",
      vibe: "default",
      usesOwnKey: false,
      ownKeyModel: null,
      ownKeyProvider: null,
      modelProvider: "managed",
      preferredModel: null,
      notes: [],
      sessions: [{ id: SESSION_ID, title: "New chat", updatedAt: "2026-12-05T00:00:00Z" }],
    };

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith("/api/lite-agents/me")) {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-05T00:00:00Z" }],
          allowance: { day: "2026-12-05", used: 0, limit: 20 },
          limits: { maxAgents: 1, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url.endsWith("/api/lite-agents/models")) {
        return jsonResponse({
          managedDefaultModel: "deepseek-v4-1-flash",
          managedModels: [],
          codex: { connected: false, defaultModel: "gpt-6.2-sol", models: [], source: "curated" },
          byok: {
            presets: [],
            vaultKeys: [
              {
                id: VAULT_OPENAI_ID,
                providerId: "openai",
                name: "OpenAI",
                keyPreview: "sk-p...9911",
                updatedAt: "2026-12-05T00:00:00Z",
              },
            ],
          },
        });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}`) && method === "GET") return jsonResponse({ agent: agentState });
      if (url.endsWith("/api/lite-agents/byok/verify") && method === "POST") {
        verifyBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return jsonResponse({
          ok: true,
          providerId: "openai",
          wire: "openai",
          baseUrl: "https://api.openai.com/v1",
          keyPreview: "sk-p...9911",
          models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
          defaultModel: "gpt-5.4",
          source: "live",
        });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}`) && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        patchedBodies.push(body);
        agentState = {
          ...agentState,
          usesOwnKey: true,
          ownKeyProvider: "openai",
          ownKeyWire: "openai",
          ownKeyModel: "gpt-5.4",
          ownKeyPreview: "sk-p...9911",
          ownKeyVaultId: VAULT_OPENAI_ID,
        };
        return jsonResponse({ agent: agentState });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/tasks`)) return jsonResponse({ tasks: [], cuaGrants: [] });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/schedules`)) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 3 });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/watches`)) return jsonResponse({ watches: [], limits: { maxActive: 1, minIntervalMinutes: 1440 } });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`)) return jsonResponse({ messages: [] });
      if (url.includes("/api/composio/")) return jsonResponse({ configured: false, hasKey: false, keyPreview: null, connectedApps: [], items: [] });
      if (url.includes("/api/pwa/push/config")) return jsonResponse({ success: true, data: { enabled: false, subscribedCount: 0, endpoints: [] } });
      return jsonResponse({});
    }) as unknown as typeof fetch;

    render(<LiteAgentApp />);
    fireEvent.click(await screen.findByRole("button", { name: /^Settings$/i }));
    fireEvent.click(await screen.findByRole("tab", { name: /^Credits$/i }));
    fireEvent.click(await screen.findByRole("tab", { name: /^Own key$/i }));

    fireEvent.click(await screen.findByRole("button", { name: /OpenAI.*sk-p...9911/i }));
    await waitFor(() => expect(patchedBodies).toHaveLength(1));
    expect(verifyBodies[0]).toEqual({ vaultKeyId: VAULT_OPENAI_ID });
    expect(patchedBodies[0]).toEqual({
      ownKey: { vaultKeyId: VAULT_OPENAI_ID, model: "gpt-5.4" },
    });
    expect(await screen.findByText("OpenAI · GPT-5.4 (own key)")).toBeInTheDocument();
  });
it("maps raw own-key verify error codes cleanly, handles custom provider + auto model without double-key copy, and preserves search on Change key", async () => {
    const patchedBodies: Array<Record<string, unknown>> = [];
    let agentState: Record<string, unknown> = {
      id: AGENT_ID,
      name: "Pip",
      persona: "Helpful assistant.",
      vibe: "default",
      usesOwnKey: true,
      ownKeyModel: "auto",
      ownKeyProvider: "custom",
      ownKeyWire: "openai",
      ownKeyBaseUrl: "https://gateway.example.test/v1",
      ownKeyPreview: "cust...9999",
      ownKeyVaultId: null,
      ownKeyAllowSearch: true,
      modelProvider: "managed",
      preferredModel: null,
      notes: [],
      sessions: [{ id: SESSION_ID, title: "New chat", updatedAt: "2026-12-05T00:00:00Z" }],
    };

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith("/api/lite-agents/me")) {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-05T00:00:00Z" }],
          allowance: { day: "2026-12-05", used: 0, limit: 20 },
          limits: { maxAgents: 1, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url.endsWith("/api/lite-agents/models")) {
        return jsonResponse({
          managedDefaultModel: "deepseek-v4-1-flash",
          managedModels: [],
          codex: { connected: false, defaultModel: "gpt-6.2-sol", models: [], source: "curated" },
          byok: { presets: [], vaultKeys: [] },
        });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}`) && method === "GET") return jsonResponse({ agent: agentState });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/own-key/verify`) && method === "POST") {
        return jsonResponse({ error: "own_key_auth_failed" }, 401);
      }
      if (url.endsWith("/api/lite-agents/byok/verify") && method === "POST") {
        return jsonResponse({
          ok: true,
          providerId: "custom",
          wire: "openai",
          baseUrl: "https://gateway.example.test/v1",
          keyPreview: "cust...1111",
          models: [{ id: "auto", label: "auto" }],
          defaultModel: "auto",
          source: "curated",
        });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}`) && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        patchedBodies.push(body);
        if (body.ownKey === null) {
          agentState = { ...agentState, usesOwnKey: false, ownKeyModel: null, ownKeyProvider: null };
        }
        return jsonResponse({ agent: agentState });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/tasks`)) return jsonResponse({ tasks: [], cuaGrants: [] });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/schedules`)) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 3 });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/watches`)) return jsonResponse({ watches: [], limits: { maxActive: 1, minIntervalMinutes: 1440 } });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`)) return jsonResponse({ messages: [] });
      if (url.includes("/api/composio/")) return jsonResponse({ configured: false, hasKey: false, keyPreview: null, connectedApps: [], items: [] });
      if (url.includes("/api/pwa/push/config")) return jsonResponse({ success: true, data: { enabled: false, subscribedCount: 0, endpoints: [] } });
      return jsonResponse({});
    }) as unknown as typeof fetch;

    render(<LiteAgentApp />);
    // Custom BYOK model literally named "auto" renders "Own key · auto" (never "Auto (DeepSeek...)" or "Own key key")
    expect(await screen.findByText("Own key · auto")).toBeInTheDocument();
    expect(screen.queryByText(/Own key key/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Settings$/i }));
    fireEvent.click(await screen.findByRole("tab", { name: /^Credits$/i }));

    // Raw snake_case error code maps to human copy (never displays "own_key_auth_failed")
    fireEvent.click(await screen.findByRole("button", { name: /Test & refresh models/i }));
    const alertEl = await screen.findByRole("alert");
    expect(alertEl).toHaveTextContent(/rejected this API key/i);
    expect(alertEl).not.toHaveTextContent("own_key_auth_failed");

    // Change key seeds custom URL, model, and preserves Allow Hivra web search
    fireEvent.click(screen.getByRole("button", { name: /^Change key$/i }));
    const baseUrlInput = screen.getByLabelText(/Provider base URL/i) as HTMLInputElement;
    expect(baseUrlInput.value).toBe("https://gateway.example.test/v1");
    expect((screen.getByLabelText(/Allow Hivra web search/i) as HTMLInputElement).checked).toBe(true);

    // Show API key toggle keeps static accessible name + toggles aria-pressed
    const toggleBtn = screen.getByRole("button", { name: "Show API key" });
    expect(toggleBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-pressed", "true");

    // Client-side http:// URL validation rejects before network
    fireEvent.change(baseUrlInput, { target: { value: "http://insecure.example.test/v1" } });
    fireEvent.change(screen.getByLabelText(/^API key$/i), { target: { value: "custom-secret-1111" } });
    fireEvent.click(screen.getByRole("button", { name: /Test & save key/i }));
    expect(await screen.findByText("Provider base URL must start with https://.")).toBeInTheDocument();
    expect(patchedBodies).toHaveLength(0);

    // Fix URL -> submit preserves allowManagedSearch: true
    fireEvent.change(baseUrlInput, { target: { value: "https://gateway.example.test/v1" } });
    fireEvent.click(screen.getByRole("button", { name: /Test & save key/i }));
    await waitFor(() => expect(patchedBodies).toHaveLength(1));
    expect((patchedBodies[0].ownKey as Record<string, unknown>).allowManagedSearch).toBe(true);

    // Remove key returns to Hivra Cloud
    fireEvent.click(await screen.findByRole("button", { name: /Remove key/i }));
    await waitFor(() => expect(patchedBodies).toHaveLength(2));
    expect(patchedBodies[1]).toEqual({ ownKey: null, modelProvider: "managed", preferredModel: null });
  });

  it("streams texting bubbles live as <<<BUBBLE>>> completes and streams words immediately in instant mode", async () => {
    const makeSseResponse = (steps: Array<string | (() => Promise<string>)>) => {
      let idx = 0;
      return {
        ok: true,
        status: 200,
        headers: { get: (k: string) => (k.toLowerCase() === "content-type" ? "text/event-stream; charset=utf-8" : null) },
        body: {
          getReader: () => ({
            read: async () => {
              if (idx >= steps.length) return { done: true, value: undefined };
              const step = steps[idx++];
              const text = typeof step === "function" ? await step() : step;
              return { done: false, value: Uint8Array.from(Buffer.from(text, "utf8")) };
            },
            releaseLock: () => {},
          }),
        },
      };
    };

    const release: { fn: (() => void) | null } = { fn: null };
    let streamCallCount = 0;

    const agentState = {
      id: AGENT_ID,
      name: "Pip",
      persona: "Helpful assistant.",
      vibe: "default",
      usesOwnKey: false,
      ownKeyModel: null,
      modelProvider: "codex",
      preferredModel: "gpt-6.2-sol",
      notes: [],
      sessions: [{ id: SESSION_ID, title: "New chat", updatedAt: "2026-12-05T00:00:00Z" }],
    };

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      if (url.endsWith("/api/lite-agents/me")) {
        return jsonResponse({
          agents: [{ id: AGENT_ID, name: "Pip", createdAt: "2026-12-05T00:00:00Z" }],
          allowance: { day: "2026-12-05", used: 0, limit: 20 },
          limits: { maxAgents: 1, maxSessions: 256 },
          modelsConfigured: true,
        });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}`) && method === "GET") {
        return jsonResponse({ agent: agentState });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}`) && method === "GET") {
        return jsonResponse({ messages: [] });
      }
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/tasks`)) return jsonResponse({ tasks: [], cuaGrants: [] });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/schedules`)) return jsonResponse({ schedules: [], usedToday: 0, dailyLimit: 3 });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/watches`)) return jsonResponse({ watches: [], limits: { maxActive: 1, minIntervalMinutes: 1440 } });
      if (url.endsWith("/api/lite-agents/models")) {
        return jsonResponse({
          managedDefaultModel: "deepseek-v4-1-flash",
          managedModels: [],
          codex: { connected: true, defaultModel: "gpt-6.2-sol", models: [], source: "live" },
          byok: { presets: [], vaultKeys: [] },
        });
      }
      if (url.includes("/api/composio/")) return jsonResponse({ configured: false, hasKey: false, keyPreview: null, connectedApps: [], items: [] });
      if (url.includes("/api/pwa/push/config")) return jsonResponse({ success: true, data: { enabled: false, subscribedCount: 0, endpoints: [] } });
      if (url.endsWith(`/api/lite-agents/agents/${AGENT_ID}/sessions/${SESSION_ID}/messages`) && method === "POST") {
        streamCallCount += 1;
        if (streamCallCount === 1) {
          return makeSseResponse([
            'event: delta\ndata: ' + JSON.stringify({ delta: 'First bubble done!<<<BUBBLE>>>Still typ' }) + '\n\n',
            () =>
              new Promise<string>((resolve) => {
                release.fn = () =>
                  resolve(
                    'event: delta\ndata: ' +
                      JSON.stringify({ delta: 'ing second.' }) +
                      '\n\nevent: done\ndata: ' +
                      JSON.stringify({
                        reply: {
                          id: 901,
                          role: 'assistant',
                          content: 'First bubble done!\n\nStill typing second.',
                          bubbles: ['First bubble done!', 'Still typing second.'],
                          createdAt: '2026-12-05T02:45:00Z',
                        },
                        allowance: { day: '2026-12-05', used: 1, limit: 20 },
                      }) +
                      '\n\n',
                  );
              }),
          ]);
        }
        return makeSseResponse([
          'event: delta\ndata: ' + JSON.stringify({ delta: 'Live word stream' }) + '\n\n',
          () =>
            new Promise<string>((resolve) => {
              release.fn = () =>
                resolve(
                  'event: done\ndata: ' +
                    JSON.stringify({
                      reply: {
                        id: 902,
                        role: 'assistant',
                        content: 'Live word stream complete.',
                        bubbles: ['Live word stream complete.'],
                        createdAt: '2026-12-05T02:46:00Z',
                      },
                      allowance: { day: '2026-12-05', used: 2, limit: 20 },
                    }) +
                    '\n\n',
                );
            }),
        ]);
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    render(<LiteAgentApp />);
    const input = await screen.findByPlaceholderText(/Message Pip/i);
    fireEvent.change(input, { target: { value: "Text me" } });
    fireEvent.click(screen.getByRole("button", { name: /^Send$/i }));

    // Bubble 1 pops in live while Bubble 2 is still behind typing dots
    expect(await screen.findByText("First bubble done!")).toBeInTheDocument();
    expect(screen.queryByText(/Still typ/)).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Pip is typing/i)).toBeInTheDocument();

    // Release rest of stream -> Bubble 2 lands cleanly
    release.fn?.();
    expect(await screen.findByText("Still typing second.")).toBeInTheDocument();

    // Turn on "Send replies all at once" (instant word-by-word streaming)
    fireEvent.click(screen.getByRole("button", { name: /Name and bubbles/i }));
    const instantSwitch = await screen.findByRole("switch", { name: /Send replies all at once/i });
    fireEvent.click(instantSwitch);
    fireEvent.click(screen.getAllByRole("button", { name: /Close settings/i })[0]);

    fireEvent.change(input, { target: { value: "Stream words" } });
    fireEvent.click(screen.getByRole("button", { name: /^Send$/i }));

    // Partial words render immediately before done!
    expect(await screen.findByText("Live word stream")).toBeInTheDocument();
    release.fn?.();
    expect(await screen.findByText("Live word stream complete.")).toBeInTheDocument();
  });
});
