/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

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
    const pill = screen.getByRole("button", { name: /GBrain on/i });
    expect(pill).toBeInTheDocument();
    expect(screen.getByText(/Starter credits included/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Help me plan today/i })).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/—|–|0\.25\/day|burn cap/i);

    fireEvent.click(pill);
    expect(screen.getByText("Connected to GBrain")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /GBrain & memory settings/i })).toHaveAttribute(
      "href",
      "/dashboard/settings/memory",
    );
    expect(screen.getByRole("button", { name: /^Turn off$/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Connect$/i }));
    expect(screen.getByText("Dev Sandbox")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Connect my computer/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Launch gVisor sandbox/i })).toBeInTheDocument();
    expect(screen.getByText("Telegram")).toBeInTheDocument();
    expect(screen.getByText("WhatsApp")).toBeInTheDocument();
    expect(screen.getByText("Discord")).toBeInTheDocument();
    expect(screen.getByText("Custom webhook")).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: /^Check-ins$/i })[0]);
    expect(screen.getByRole("button", { name: /Morning brief/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Evening wrap/i })).toBeInTheDocument();
  });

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
    await waitFor(() => expect(screen.getByRole("button", { name: /Shared memory: Off/i })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /Shared memory: Off/i }));
    fireEvent.click(screen.getByRole("button", { name: /Turn on shared memory/i }));

    await waitFor(() => expect(screen.getByRole("button", { name: /Shared memory on/i })).toBeInTheDocument());
    expect(sharedMemoryPosts).toEqual([{ action: "opt_in", autoJoinPersonalDefault: true }]);
  });
});
