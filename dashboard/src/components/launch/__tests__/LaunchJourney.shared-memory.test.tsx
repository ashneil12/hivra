/** @jest-environment jsdom */

import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { LaunchJourney } from "../LaunchJourney";

const routerPushMock = jest.fn();
const fetchPlanStrictMock = jest.fn();
const createAgentMock = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPushMock }),
  useSearchParams: () => ({ get: () => null, getAll: () => [] }),
}));

jest.mock("@/lib/hivra/agent-api", () => ({
  ...jest.requireActual("@/lib/hivra/agent-api"),
  fetchPlanStrict: () => fetchPlanStrictMock(),
  createAgent: (input: unknown) => createAgentMock(input),
}));

const PAID_PLAN = {
  subscribed: true,
  name: "Operator",
  key: "operator",
  maxAgents: 4,
  maxCpuPerAgent: 8,
  maxRamPerAgent: 16,
  poolCpu: 16,
  poolRam: 32,
  usage: { agentCount: 0, usedCpu: 0, usedRam: 0 },
};

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function setupFetch(sharedMemoryPayload: unknown) {
  global.fetch = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/account/shared-memory") {
      return jsonResponse(sharedMemoryPayload);
    }
    if (url.startsWith("/api/vault")) {
      return jsonResponse({ success: true, data: [] });
    }
    if (url.startsWith("/api/instances")) {
      return jsonResponse({ success: true, data: [] });
    }
    if (url.startsWith("/api/hivra/agents")) {
      return jsonResponse({ success: true, data: { agents: [] } });
    }
    return jsonResponse({ success: true, data: { targets: [] } });
  }) as unknown as typeof fetch;
}

async function advanceToCodexReview() {
  render(<LaunchJourney />);
  await screen.findByRole("heading", { name: "What do you want to launch?" });
  fireEvent.click(screen.getByRole("button", { name: /^Codex/ }));
  await screen.findByRole("heading", { name: "Settings" });
  await waitFor(() => expect(screen.getByTestId("launch-primary-action")).toBeEnabled());
}

describe("LaunchJourney Shared Memory toggle", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.history.replaceState(null, "", "/dashboard/launch");
    fetchPlanStrictMock.mockResolvedValue(PAID_PLAN);
    createAgentMock.mockResolvedValue({
      id: "agent_123",
      name: "Codex 1",
      status: "provisioning",
    });
  });

  it("shows default-ON Shared Memory toggle when opted in and sends sharedMemoryOptOut: true when unchecked", async () => {
    setupFetch({
      success: true,
      data: {
        enabled: true,
        optedIn: true,
        config: { autoJoinPersonalDefault: true },
      },
    });

    await advanceToCodexReview();

    const checkbox = await screen.findByRole("checkbox", {
      name: /Connect to Shared Memory \(uncheck to keep this agent isolated\)/i,
    });
    expect(checkbox).toBeChecked();

    fireEvent.click(checkbox);
    expect(checkbox).not.toBeChecked();

    fireEvent.click(screen.getByTestId("launch-primary-action"));

    await waitFor(() => expect(createAgentMock).toHaveBeenCalledTimes(1));
    expect(createAgentMock.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        type: "codex",
        name: "Codex 1",
        sharedMemoryOptOut: true,
      }),
    );
  });

  it("omits sharedMemoryOptOut when Shared Memory is opted in and left checked", async () => {
    setupFetch({
      success: true,
      data: {
        enabled: true,
        optedIn: true,
        config: { autoJoinPersonalDefault: true },
      },
    });

    await advanceToCodexReview();

    const checkbox = await screen.findByRole("checkbox", {
      name: /Connect to Shared Memory \(uncheck to keep this agent isolated\)/i,
    });
    expect(checkbox).toBeChecked();

    fireEvent.click(screen.getByTestId("launch-primary-action"));

    await waitFor(() => expect(createAgentMock).toHaveBeenCalledTimes(1));
    expect(createAgentMock.mock.calls[0][0]).not.toHaveProperty("sharedMemoryOptOut");
  });

  it("hides the toggle and leaves launch payload unchanged when Shared Memory is NOT opted in", async () => {
    setupFetch({
      success: true,
      data: {
        enabled: true,
        optedIn: false,
        config: null,
      },
    });

    await advanceToCodexReview();

    expect(
      screen.queryByRole("checkbox", { name: /Connect to Shared Memory/i }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("launch-primary-action"));

    await waitFor(() => expect(createAgentMock).toHaveBeenCalledTimes(1));
    expect(createAgentMock.mock.calls[0][0]).not.toHaveProperty("sharedMemoryOptOut");
  });

  it("renders inline opt-in card when enabled and not opted in, and flips to connected checkbox on click", async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/account/shared-memory" && init?.method === "POST") {
        return jsonResponse({ success: true, data: { optedIn: true } });
      }
      if (url === "/api/account/shared-memory") {
        return jsonResponse({
          success: true,
          data: {
            enabled: true,
            optedIn: false,
            config: null,
          },
        });
      }
      if (url.startsWith("/api/vault")) {
        return jsonResponse({ success: true, data: [] });
      }
      if (url.startsWith("/api/instances")) {
        return jsonResponse({ success: true, data: [] });
      }
      if (url.startsWith("/api/hivra/agents")) {
        return jsonResponse({ success: true, data: { agents: [] } });
      }
      return jsonResponse({ success: true, data: { targets: [] } });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await advanceToCodexReview();

    expect(
      await screen.findByText(/Enable Shared Memory across all your agents/i),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Enable Shared Memory" }));

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(
        ([u, init]) => u === "/api/account/shared-memory" && init?.method === "POST",
      );
      expect(postCall).toBeDefined();
      expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({
        action: "opt_in",
        autoJoinPersonalDefault: true,
      });
    });

    const checkbox = await screen.findByRole("checkbox", {
      name: /Connect to Shared Memory \(uncheck to keep this agent isolated\)/i,
    });
    expect(checkbox).toBeChecked();
  });

  it("renders nothing for Shared Memory when feature flag is disabled", async () => {
    setupFetch({
      success: true,
      data: {
        enabled: false,
        optedIn: false,
        config: null,
      },
    });

    await advanceToCodexReview();

    expect(
      screen.queryByRole("checkbox", { name: /Connect to Shared Memory/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Enable Shared Memory" }),
    ).not.toBeInTheDocument();
  });
});
