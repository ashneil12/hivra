/** @jest-environment jsdom */

import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { LaunchJourney } from "../LaunchJourney";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const routerPushMock = jest.fn();
const fetchPlanStrictMock = jest.fn();
const createAgentMock = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPushMock }),
  useSearchParams: () => ({
    get: (key: string) => (key === "fromLite" ? AGENT_ID : null),
    getAll: () => [],
  }),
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
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

describe("LaunchJourney Give it a computer handoff", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.history.replaceState(null, "", `/dashboard/launch?fromLite=${AGENT_ID}`);
    fetchPlanStrictMock.mockResolvedValue(PAID_PLAN);
    createAgentMock.mockResolvedValue({ id: "agent_999", name: "Pip", status: "provisioning" });
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `/api/lite-agents/agents/${AGENT_ID}`) {
        return jsonResponse({
          agent: {
            id: AGENT_ID,
            name: "Pip",
            persona: "Direct founder copilot.",
            notes: [{ id: 1, text: "Ships weekly releases" }],
            sharedMemoryConnected: true,
          },
        });
      }
      if (url === "/api/account/shared-memory") {
        return jsonResponse({ success: true, data: { enabled: true, optedIn: true, config: { autoJoinPersonalDefault: true } } });
      }
      if (url.startsWith("/api/vault")) return jsonResponse({ success: true, data: [] });
      if (url.startsWith("/api/instances")) return jsonResponse({ success: true, data: [] });
      if (url.startsWith("/api/hivra/agents")) return jsonResponse({ success: true, data: { agents: [] } });
      return jsonResponse({ success: true, data: { targets: [] } });
    }) as unknown as typeof fetch;
  });

  it("carries the personal agent name, persona, and notes from ?fromLite into the launched computer", async () => {
    render(<LaunchJourney />);

    const notice = await screen.findByTestId("lite-handoff-notice");
    expect(notice).toHaveTextContent(/Upgrading personal agent "Pip"/i);
    expect(notice).toHaveTextContent(/1 saved note/i);

    fireEvent.click(screen.getByRole("button", { name: /^Codex/ }));
    await screen.findByRole("heading", { name: "Settings" });

    const nameInput = screen.getByLabelText("Agent name") as HTMLInputElement;
    expect(nameInput.value).toBe("Pip");
    expect(screen.getByTestId("lite-handoff-review-notice")).toHaveTextContent(/Pip/);

    await waitFor(() => expect(screen.getByTestId("launch-primary-action")).toBeEnabled());
    fireEvent.click(screen.getByTestId("launch-primary-action"));

    await waitFor(() => expect(createAgentMock).toHaveBeenCalledTimes(1));
    const submitted = createAgentMock.mock.calls[0][0] as { name: string; context?: string };
    expect(submitted.name).toBe("Pip");
    expect(submitted.context).toContain("Direct founder copilot.");
    expect(submitted.context).toContain("Ships weekly releases");
  });

  it("keeps ?fromLite across a transient lookup failure so Try again recovers the handoff", async () => {
    let attempts = 0;
    const prevFetch = global.fetch;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input) === `/api/lite-agents/agents/${AGENT_ID}`) {
        attempts += 1;
        if (attempts === 1) return jsonResponse({ error: "worker_unreachable" }, 502);
      }
      return prevFetch(input);
    }) as unknown as typeof fetch;

    render(<LaunchJourney />);

    const retry = await screen.findByRole("button", { name: /Try again/i });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(window.location.search).toContain(`fromLite=${AGENT_ID}`);

    fireEvent.click(retry);
    const notice = await screen.findByTestId("lite-handoff-notice");
    expect(notice).toHaveTextContent(/Upgrading personal agent "Pip"/i);
    expect(attempts).toBe(2);
  });

  it("shows honest name-and-Shared-Memory copy on dashboard-surface runtimes like OpenClaw", async () => {
    render(<LaunchJourney />);
    await screen.findByTestId("lite-handoff-notice");

    fireEvent.click(screen.getByRole("button", { name: /^OpenClaw/ }));
    await screen.findByRole("heading", { name: "Settings" });

    const reviewNotice = screen.getByTestId("lite-handoff-review-notice");
    expect(reviewNotice).toHaveTextContent(/Its name and Shared Memory carry over/i);
    expect(reviewNotice).not.toHaveTextContent(/instructions/i);
  });

  it("preserves liteHandoff when previewing a computer profile and going back to an agent profile", async () => {
    render(<LaunchJourney />);
    await screen.findByTestId("lite-handoff-notice");

    fireEvent.click(screen.getByRole("button", { name: /^Ubuntu Desktop/ }));
    await screen.findByRole("heading", { name: "Settings" });
    expect(screen.queryByTestId("lite-handoff-review-notice")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByTestId("lite-handoff-notice");
    fireEvent.click(screen.getByRole("button", { name: /^Codex/ }));
    await screen.findByRole("heading", { name: "Settings" });
    expect((screen.getByLabelText("Agent name") as HTMLInputElement).value).toBe("Pip");
    expect(screen.getByTestId("lite-handoff-review-notice")).toHaveTextContent(/Pip/);
  });
});
