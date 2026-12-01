/** @jest-environment jsdom */

import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { AgentSharedMemoryCard } from "../AgentSharedMemoryCard";
import type { SharedMemoryStateView } from "../SharedMemorySettingsPanel";

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function makeState(overrides: Partial<SharedMemoryStateView> = {}): SharedMemoryStateView {
  return {
    enabled: true,
    optedIn: true,
    orgId: "org_1",
    config: {
      backend: "hivra_pg",
      migrationState: "idle",
      sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
      sharedMemoryConsentVersion: "v1",
      autoJoinPersonalDefault: true,
      gbrainEndpoint: null,
      gbrainPoolProfile: {},
      maxPages: 500,
    },
    policySettings: { networkEnabled: true, paused: false },
    principals: [],
    gbrainEligibility: null,
    isSelfHosted: false,
    existingAgents: [],
    externalClients: [],
    ...overrides,
  };
}

describe("AgentSharedMemoryCard", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("renders nothing when Shared Memory feature is disabled", async () => {
    global.fetch = jest.fn(async () =>
      jsonResponse({ success: true, data: makeState({ enabled: false, optedIn: false }) }),
    ) as unknown as typeof fetch;

    const { container } = render(<AgentSharedMemoryCard agentId="agent_1" agentName="Codex 1" agentType="codex" />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it("shows not-enabled state with Settings link when optedIn is false", async () => {
    global.fetch = jest.fn(async () =>
      jsonResponse({ success: true, data: makeState({ enabled: true, optedIn: false }) }),
    ) as unknown as typeof fetch;

    render(<AgentSharedMemoryCard agentId="agent_1" agentName="Codex 1" agentType="codex" />);

    expect(await screen.findByText("Shared Memory not enabled yet")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Enable in Settings" })).toHaveAttribute(
      "href",
      "/dashboard/settings/memory",
    );
  });

  it("connects an unconnected agent via POST /api/account/shared-memory/backfill", async () => {
    let connected = false;
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/account/shared-memory") {
        return jsonResponse({
          success: true,
          data: makeState({
            existingAgents: [
              {
                id: "agent_1",
                name: "Codex 1",
                type: "codex",
                status: "running",
                connected,
                principalId: connected ? "prin_1" : null,
                principalState: connected ? "joined" : null,
              },
            ],
          }),
        });
      }
      if (url === "/api/account/shared-memory/backfill" && init?.method === "POST") {
        connected = true;
        return jsonResponse({ success: true, data: { connected: 1 } });
      }
      return jsonResponse({ success: false }, 404);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<AgentSharedMemoryCard agentId="agent_1" agentName="Codex 1" agentType="codex" />);

    expect(await screen.findByRole("heading", { name: "Not connected" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Connect Agent" }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([u, init]) => u === "/api/account/shared-memory/backfill" && init?.method === "POST",
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        action: "connect_agents",
        agentId: "agent_1",
      });
    });

    expect(await screen.findByRole("heading", { name: "Connected" })).toBeInTheDocument();
  });

  it("suspends and revokes a connected agent principal and copies self-port prompt", async () => {
    const writeTextMock = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    let principalState: "joined" | "suspended" | "left" = "joined";
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/account/shared-memory") {
        return jsonResponse({
          success: true,
          data: makeState({
            existingAgents: [
              {
                id: "agent_1",
                name: "Codex 1",
                type: "codex",
                status: "running",
                connected: principalState === "joined",
                principalId: "prin_1",
                principalState,
              },
            ],
          }),
        });
      }
      if (url === "/api/account/shared-memory/principals/prin_1" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        principalState = body.state;
        return jsonResponse({ success: true, data: { state: principalState } });
      }
      if (url === "/api/account/shared-memory/port-prompt" && init?.method === "POST") {
        return jsonResponse({
          success: true,
          data: {
            prompt: "Audit local memory and sync durable notes to Shared Memory.",
            mode: "port_memory_only",
          },
        });
      }
      return jsonResponse({ success: false }, 404);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<AgentSharedMemoryCard agentId="agent_1" agentName="Codex 1" agentType="codex" />);

    expect(await screen.findByRole("heading", { name: "Connected" })).toBeInTheDocument();

    // Copy Self-Port Prompt
    fireEvent.click(screen.getByRole("button", { name: "Copy Self-Port Prompt" }));
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith(
        "Audit local memory and sync durable notes to Shared Memory.",
      );
    });
    expect(await screen.findByTestId("agent-port-prompt-preview")).toBeInTheDocument();

    // Suspend
    fireEvent.click(screen.getByRole("button", { name: "Suspend" }));
    expect(await screen.findByRole("heading", { name: "Suspended" })).toBeInTheDocument();

    // Revoke
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    expect(await screen.findByRole("heading", { name: "Not connected" })).toBeInTheDocument();
  });
});
