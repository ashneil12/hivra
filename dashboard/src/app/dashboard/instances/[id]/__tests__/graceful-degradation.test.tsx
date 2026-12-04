/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, within } from "@testing-library/react";

const mockRouter = { push: jest.fn(), replace: jest.fn() };
const mockSearch = { get: () => null };
jest.mock("next/navigation", () => ({ useParams: () => ({ id: "live-fixture" }), useRouter: () => mockRouter, useSearchParams: () => mockSearch }));
jest.mock("posthog-js", () => ({ capture: jest.fn() }));
jest.mock("@/lib/telemetry/posthog-client", () => ({ captureClient: jest.fn() }));
jest.mock("@/lib/client/logger", () => ({ clientLog: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/components/ShellTerminalWorkspace", () => ({ ShellTerminalWorkspace: () => null }));
jest.mock("@/components/TerminalPanel", () => ({ TerminalPanel: () => null }));
jest.mock("@/components/console/CodexOAuthModal", () => ({ CodexOAuthModal: () => null }));
jest.mock("@/components/explorer/FileExplorer", () => ({ FileExplorer: () => null }));
jest.mock("@/components/instances/AgentSwitcher", () => ({ AgentSwitcher: () => null }));
jest.mock("@/components/ui/SafePortal", () => ({ SafePortal: () => null }));
jest.mock("@/components/support/ReportProblemLink", () => ({ ReportProblemLink: () => null }));
jest.mock("@/components/webui/WebuiIframe", () => ({ WebuiIframe: () => <div data-testid="live-chat-frame">Native interface</div> }));
jest.mock("@/components/instances/InstanceTelegramConnect", () => ({ InstanceTelegramConnect: () => null }));
jest.mock("@/components/instances/InstanceChannelsPanel", () => ({ InstanceChannelsPanel: () => null }));
jest.mock("@/components/instances/CommandPanel", () => ({ CommandPanel: () => <div data-testid="live-command-panel" /> }));
jest.mock("@/components/storage/StorageUsageBanner", () => ({ StorageUsageBanner: () => null }));
jest.mock("@/lib/hivra/agent-api", () => ({ fetchPlanStrict: jest.fn().mockResolvedValue(null), isFreePlanInfo: () => false }));

import InstancePage from "../page";

const baseInstance = {
  id: "live-fixture",
  name: "Live Agent",
  status: "provisioning",
  lifecycle_state: "active",
  paused_reason: null,
  ram_limit: 2048,
  backend: "gateway",
  gateway_url: "https://fixture.invalid",
  provider: "hermes",
  api_key_preview: null,
  config: {},
  created_at: "2026-08-28T00:00:00Z",
  updated_at: "2026-08-28T00:00:00Z",
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

it("renders an accessible loading status while the agent opens", async () => {
  let resolveFetch!: (value: unknown) => void;
  global.fetch = jest.fn(() => new Promise((resolve) => { resolveFetch = resolve; })) as jest.Mock;

  render(<InstancePage />);
  expect(screen.getByRole("status")).toHaveTextContent("Opening your agent…");

  await act(async () => {
    resolveFetch({ ok: true, json: async () => ({ success: true, data: { ...baseInstance, status: "running" } }) });
  });
  expect(screen.getByTestId("live-chat-frame")).toBeInTheDocument();
});

it("keeps the workspace mounted with a Retry banner when a subsequent poll fails and recovers on Retry", async () => {
  let pollAttempt = 0;
  global.fetch = jest.fn(async (url: string) => {
    if (url === "/api/instances/live-fixture" || url === "/api/instances/live-fixture?no_sync=true") {
      pollAttempt += 1;
      if (pollAttempt === 1) {
        return { ok: true, json: async () => ({ success: true, data: { ...baseInstance } }) };
      }
      if (pollAttempt === 2) {
        return { ok: false, json: async () => ({ success: false, error: "Temporary gateway timeout" }) };
      }
      return { ok: true, json: async () => ({ success: true, data: { ...baseInstance, status: "running" } }) };
    }
    return { ok: true, json: async () => ({ success: true, data: {} }) };
  }) as jest.Mock;

  await act(async () => { render(<InstancePage />); });
  expect(screen.getByTestId("live-command-panel")).toBeInTheDocument();
  expect(screen.queryByTestId("instance-stale-status-banner")).not.toBeInTheDocument();

  await act(async () => { jest.advanceTimersByTime(8000); });

  expect(screen.queryByTestId("instance-load-error")).not.toBeInTheDocument();
  expect(screen.getByTestId("live-command-panel")).toBeInTheDocument();
  const banner = screen.getByTestId("instance-stale-status-banner");
  expect(banner).toHaveAttribute("role", "status");
  expect(banner).toHaveTextContent("Temporary gateway timeout");

  await act(async () => {
    fireEvent.click(within(banner).getByRole("button", { name: "Retry" }));
  });

  expect(screen.queryByTestId("instance-stale-status-banner")).not.toBeInTheDocument();
  expect(screen.getByTestId("live-chat-frame")).toBeInTheDocument();
  const statusCalls = (global.fetch as jest.Mock).mock.calls
    .map(([url]) => String(url))
    .filter((url) => url === "/api/instances/live-fixture" || url === "/api/instances/live-fixture?no_sync=true");
  expect(statusCalls.at(-1)).toBe("/api/instances/live-fixture");
});

it("still redirects to /dashboard/chat when a poll reports the instance is missing", async () => {
  let pollAttempt = 0;
  global.fetch = jest.fn(async (url: string) => {
    if (url === "/api/instances/live-fixture" || url === "/api/instances/live-fixture?no_sync=true") {
      pollAttempt += 1;
      if (pollAttempt === 1) {
        return { ok: true, json: async () => ({ success: true, data: { ...baseInstance } }) };
      }
      return { ok: false, json: async () => ({ success: false, error: "Instance not found" }) };
    }
    return { ok: true, json: async () => ({ success: true, data: {} }) };
  }) as jest.Mock;

  await act(async () => { render(<InstancePage />); });
  await act(async () => { jest.advanceTimersByTime(8000); });
  expect(mockRouter.replace).toHaveBeenCalledWith("/dashboard/chat");
});
