/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockGetSettings = jest.fn();
const mockContinueLaunch = jest.fn();
const mockCancelLaunch = jest.fn();
const mockResumeSettings = jest.fn();

class MockAgentModelSettingsError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

jest.mock("@/lib/hivra/agent-model-settings-api", () => ({
  AgentModelSettingsError: MockAgentModelSettingsError,
  getAgentModelSettings: (...args: unknown[]) => mockGetSettings(...args),
  continueAgentLaunchModel: (...args: unknown[]) => mockContinueLaunch(...args),
  cancelAgentLaunchModel: (...args: unknown[]) => mockCancelLaunch(...args),
  resumeAgentModelSettings: (...args: unknown[]) => mockResumeSettings(...args),
}));

jest.mock("../HivraLogin", () => ({
  HivraLogin: ({ displayName }: { displayName?: string }) => (
    <div data-testid="hivra-login">Sign in with ChatGPT ({displayName || "agent"})</div>
  ),
}));

import { CodexChatAccessGate, resetCodexChatAccessGateStateForTests } from "../CodexChatAccessGate";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const REQUEST_ID = "22222222-2222-4222-8222-222222222222";
const OPERATION_ID = "33333333-3333-4333-8333-333333333333";

const SAVED_MANAGED_LLM = {
  provider: "venice" as const,
  mode: "managed" as const,
  model: "deepseek-v4-1-flash",
  keyPrefix: "hven_123",
  walletType: "card" as const,
  enabledAt: "2027-01-02T09:01:00Z",
};

function makeLaunch(state: "waiting_for_computer" | "ready_to_apply" | "setup_requested" | "needs_attention") {
  return {
    requestId: REQUEST_ID,
    operationId: OPERATION_ID,
    createdAt: "2027-01-02T09:00:00Z",
    state,
    requested: { provider: "venice" as const, mode: "managed" as const, model: "deepseek-v4-1-flash", walletType: "card" as const },
  };
}

function baseProps(overrides: Partial<React.ComponentProps<typeof CodexChatAccessGate>> = {}) {
  return {
    agentId: AGENT_ID,
    ready: true,
    onManageModel: jest.fn(),
    boxUrl: "https://box.example.com",
    onDone: jest.fn(),
    agentKind: "codex" as const,
    productName: "Codex",
    displayName: "daily-codex-test",
    emoji: null,
    token: "box-token",
    ...overrides,
  };
}

describe("CodexChatAccessGate", () => {
  beforeEach(() => {
    mockGetSettings.mockReset();
    mockContinueLaunch.mockReset();
    mockCancelLaunch.mockReset();
    mockResumeSettings.mockReset();
    resetCodexChatAccessGateStateForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("delegates non-codex runtimes straight to HivraLogin without querying model settings", () => {
    render(<CodexChatAccessGate {...baseProps({ agentKind: "claude", productName: "Claude Code" })} />);
    expect(screen.getByTestId("hivra-login")).toBeInTheDocument();
    expect(mockGetSettings).not.toHaveBeenCalled();
  });

  it("renders HivraLogin for a native Codex launch with no saved launch or Venice config", async () => {
    mockGetSettings.mockResolvedValue({ llm: null, pending: null, launch: null });
    render(<CodexChatAccessGate {...baseProps()} />);
    expect(await screen.findByTestId("hivra-login")).toBeInTheDocument();
    expect(mockContinueLaunch).not.toHaveBeenCalled();
  });

  it("auto-continues a ready_to_apply Hivra credits launch and calls onDone exactly once without showing ChatGPT login", async () => {
    const onDone = jest.fn();
    mockGetSettings
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("ready_to_apply") })
      .mockResolvedValueOnce({ llm: SAVED_MANAGED_LLM, pending: null, launch: null });
    mockContinueLaunch.mockResolvedValue({ requestId: REQUEST_ID, operationId: OPERATION_ID, status: "applied" });

    render(<CodexChatAccessGate {...baseProps({ onDone })} />);

    await waitFor(() => {
      expect(mockContinueLaunch).toHaveBeenCalledWith(AGENT_ID, REQUEST_ID, OPERATION_ID, true);
    });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("hivra-login")).not.toBeInTheDocument();
  });

  it("does not infinite-loop across page reloadKey unmount/remount on genuine guest drift (saved llm present)", async () => {
    const onDone = jest.fn();
    mockGetSettings.mockResolvedValue({ llm: SAVED_MANAGED_LLM, pending: null, launch: null });

    const first = render(<CodexChatAccessGate {...baseProps({ onDone })} />);
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    first.unmount();

    // Simulate page.tsx unmounting on loggedIn=null and remounting after guest still reports sign_in_required.
    render(<CodexChatAccessGate {...baseProps({ onDone })} />);
    expect(await screen.findByText(/Hivra credits connection isn’t active yet/)).toBeInTheDocument();
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Open Model settings" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in with ChatGPT" })).toBeInTheDocument();
  });

  it("reveals Continue setup instead of deadlocking when automatic ready_to_apply fails before claim", async () => {
    const onDone = jest.fn();
    mockGetSettings
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("ready_to_apply") })
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("ready_to_apply") })
      .mockResolvedValueOnce({ llm: SAVED_MANAGED_LLM, pending: null, launch: null });
    mockContinueLaunch
      .mockRejectedValueOnce(new Error("Connection interrupted."))
      .mockResolvedValueOnce({ requestId: REQUEST_ID, operationId: OPERATION_ID, status: "applied" });

    render(<CodexChatAccessGate {...baseProps({ onDone })} />);

    const retryButton = await screen.findByRole("button", { name: "Continue setup" });
    expect(screen.getByRole("alert")).toHaveTextContent("Connection interrupted.");
    expect(screen.queryByTestId("hivra-login")).not.toBeInTheDocument();

    fireEvent.click(retryButton);
    await waitFor(() => {
      expect(mockContinueLaunch).toHaveBeenNthCalledWith(2, AGENT_ID, REQUEST_ID, OPERATION_ID, false);
    });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });

  it("re-fetches and auto-continues when ready transitions false -> true from waiting_for_computer", async () => {
    const onDone = jest.fn();
    mockGetSettings
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("waiting_for_computer") })
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("ready_to_apply") })
      .mockResolvedValueOnce({ llm: SAVED_MANAGED_LLM, pending: null, launch: null });
    mockContinueLaunch.mockResolvedValue({ requestId: REQUEST_ID, operationId: OPERATION_ID, status: "applied" });

    const view = render(<CodexChatAccessGate {...baseProps({ ready: false, onDone })} />);
    expect(await screen.findByText(/waiting for this computer to finish starting/)).toBeInTheDocument();
    expect(mockContinueLaunch).not.toHaveBeenCalled();

    view.rerender(<CodexChatAccessGate {...baseProps({ ready: true, onDone })} />);
    await waitFor(() => {
      expect(mockContinueLaunch).toHaveBeenCalledWith(AGENT_ID, REQUEST_ID, OPERATION_ID, true);
    });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });

  it("polls while pending.applying is true and opens Chat once server delivery settles", async () => {
    jest.useFakeTimers();
    const onDone = jest.fn();
    mockGetSettings
      .mockResolvedValueOnce({
        llm: null,
        launch: null,
        pending: {
          operationId: OPERATION_ID,
          requested: SAVED_MANAGED_LLM,
          createdAt: "2027-01-02T09:00:00Z",
          applying: true,
        },
      })
      .mockResolvedValueOnce({ llm: SAVED_MANAGED_LLM, pending: null, launch: null });

    render(<CodexChatAccessGate {...baseProps({ onDone })} />);

    expect(await screen.findByText(/Connecting daily-codex-test with Hivra credits/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resume setup" })).not.toBeInTheDocument();

    await act(async () => {
      jest.advanceTimersByTime(2_600);
    });

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });

  it("stops spinning with honest recovery copy after polling budget exhausts on setup_requested", async () => {
    jest.useFakeTimers();
    mockGetSettings.mockResolvedValue({ llm: null, pending: null, launch: makeLaunch("setup_requested") });

    render(<CodexChatAccessGate {...baseProps()} />);
    expect(await screen.findByText(/Connecting daily-codex-test with Hivra credits/)).toBeInTheDocument();

    for (let i = 0; i < 18; i += 1) {
      await act(async () => {
        jest.advanceTimersByTime(2_600);
      });
    }

    expect(await screen.findByText(/taking longer than expected/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check again" })).toBeInTheDocument();
  });

  it("keeps Continue setup reachable after Check again following a pre-claim network drop", async () => {
    mockGetSettings
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("ready_to_apply") })
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("ready_to_apply") });
    mockContinueLaunch.mockRejectedValueOnce(new Error("Offline"));

    render(<CodexChatAccessGate {...baseProps()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Check again" }));

    expect(await screen.findByRole("button", { name: "Continue setup" })).toBeInTheDocument();
    expect(screen.queryByText(/Connecting daily-codex-test/)).not.toBeInTheDocument();
  });

  it("surfaces typed server errors immediately instead of spinning on a dead setup_requested lease", async () => {
    mockGetSettings
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("ready_to_apply") })
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("setup_requested") });
    mockContinueLaunch.mockRejectedValueOnce(
      new MockAgentModelSettingsError("This computer needs the model-settings guest update.", "guest_upgrade_required"),
    );

    render(<CodexChatAccessGate {...baseProps()} />);
    expect(await screen.findByText(/needs a guest update/)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/needs the model-settings guest update/);
    expect(screen.queryByText(/Connecting daily-codex-test/)).not.toBeInTheDocument();
  });

  it("prioritizes pending switch copy and suppresses auto-onDone when both llm and pending exist", async () => {
    const onDone = jest.fn();
    mockGetSettings.mockResolvedValue({
      llm: SAVED_MANAGED_LLM,
      launch: null,
      pending: {
        operationId: OPERATION_ID,
        requested: null,
        createdAt: "2027-01-02T09:00:00Z",
        applying: false,
      },
    });

    render(<CodexChatAccessGate {...baseProps({ onDone })} />);
    expect(await screen.findByText(/Finish connecting daily-codex-test with native ChatGPT sign-in/)).toBeInTheDocument();
    expect(screen.getByText(/still pending confirmation/)).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("suppresses spurious alert when automatic continue races an already active setup_requested lease", async () => {
    mockGetSettings
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("ready_to_apply") })
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("setup_requested") });
    mockContinueLaunch.mockResolvedValue({
      requestId: REQUEST_ID,
      operationId: OPERATION_ID,
      status: "waiting",
      reason: "resume_required",
    });

    render(<CodexChatAccessGate {...baseProps()} />);
    expect(await screen.findByText(/Connecting daily-codex-test with Hivra credits/)).toBeInTheDocument();
    await waitFor(() => expect(mockGetSettings).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("renders inline Continue setup recovery instead of ChatGPT login when launch is needs_attention", async () => {
    const onDone = jest.fn();
    const onManageModel = jest.fn();
    mockGetSettings
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("needs_attention") })
      .mockResolvedValueOnce({ llm: SAVED_MANAGED_LLM, pending: null, launch: null });
    mockContinueLaunch.mockResolvedValue({ requestId: REQUEST_ID, operationId: OPERATION_ID, status: "applied" });

    render(<CodexChatAccessGate {...baseProps({ onDone, onManageModel })} />);

    expect(await screen.findByText(/Finish connecting daily-codex-test with Hivra credits/)).toBeInTheDocument();
    expect(screen.queryByTestId("hivra-login")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open Model settings" }));
    expect(onManageModel).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Continue setup" }));
    await waitFor(() => {
      expect(mockContinueLaunch).toHaveBeenCalledWith(AGENT_ID, REQUEST_ID, OPERATION_ID, false);
    });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });

  it("allows cancelling a pending launch connection to fall back to native ChatGPT sign-in", async () => {
    mockGetSettings
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("needs_attention") })
      .mockResolvedValueOnce({ llm: null, pending: null, launch: null });
    mockCancelLaunch.mockResolvedValue({ requestId: REQUEST_ID, status: "cancelled" });

    render(<CodexChatAccessGate {...baseProps()} />);

    fireEvent.click(await screen.findByRole("button", { name: "Use ChatGPT sign-in instead" }));
    await waitFor(() => expect(mockCancelLaunch).toHaveBeenCalledWith(AGENT_ID, REQUEST_ID));
    expect(await screen.findByTestId("hivra-login")).toBeInTheDocument();
  });

  it("shows native sign-in copy and fallback when a pending switch clears Venice (requested: null)", async () => {
    mockGetSettings.mockResolvedValue({
      llm: null,
      launch: null,
      pending: {
        operationId: OPERATION_ID,
        requested: null,
        createdAt: "2027-01-02T09:00:00Z",
        applying: false,
      },
    });

    render(<CodexChatAccessGate {...baseProps()} />);
    expect(await screen.findByText(/Finish connecting daily-codex-test with native ChatGPT sign-in/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Resume setup" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in with ChatGPT" })).toBeInTheDocument();
  });

  it("shows a retry panel rather than falsely demanding ChatGPT sign-in when /llm read fails", async () => {
    mockGetSettings.mockRejectedValueOnce(new Error("Connection interrupted."));
    render(<CodexChatAccessGate {...baseProps()} />);

    expect(await screen.findByText("Couldn’t check your model connection")).toBeInTheDocument();
    expect(screen.queryByTestId("hivra-login")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Sign in with ChatGPT" }));
    expect(screen.getByTestId("hivra-login")).toBeInTheDocument();
  });

  it("shows waiting copy instead of contradictory failed-attempt copy when ready_to_apply arrives before ready=true", async () => {
    const onDone = jest.fn();
    mockGetSettings
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("ready_to_apply") })
      .mockResolvedValueOnce({ llm: SAVED_MANAGED_LLM, pending: null, launch: null });
    mockContinueLaunch.mockResolvedValueOnce({ requestId: REQUEST_ID, operationId: OPERATION_ID, status: "applied" });

    const view = render(<CodexChatAccessGate {...baseProps({ ready: false, onDone })} />);
    expect(await screen.findByText(/Connecting daily-codex-test with Hivra credits/)).toBeInTheDocument();
    expect(screen.getByText(/waiting for this computer to finish starting/)).toBeInTheDocument();
    expect(screen.queryByText(/first connection attempt/)).not.toBeInTheDocument();
    expect(mockContinueLaunch).not.toHaveBeenCalled();

    view.rerender(<CodexChatAccessGate {...baseProps({ ready: true, onDone })} />);
    await waitFor(() => {
      expect(mockContinueLaunch).toHaveBeenCalledWith(AGENT_ID, REQUEST_ID, OPERATION_ID, true);
    });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });

  it("keeps polling pending.applying when cancel loses a race to server promotion (pending_change)", async () => {
    jest.useFakeTimers();
    const onDone = jest.fn();
    mockGetSettings
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("setup_requested") })
      .mockResolvedValueOnce({
        llm: null,
        launch: null,
        pending: {
          operationId: OPERATION_ID,
          requested: SAVED_MANAGED_LLM,
          createdAt: "2027-01-02T09:00:00Z",
          applying: true,
        },
      })
      .mockResolvedValueOnce({ llm: SAVED_MANAGED_LLM, pending: null, launch: null });
    mockCancelLaunch.mockRejectedValueOnce(
      new MockAgentModelSettingsError("A model change is already pending.", "pending_change"),
    );

    render(<CodexChatAccessGate {...baseProps({ onDone })} />);
    fireEvent.click(await screen.findByRole("button", { name: "Use ChatGPT sign-in instead" }));

    await waitFor(() => expect(mockCancelLaunch).toHaveBeenCalledWith(AGENT_ID, REQUEST_ID));
    expect(await screen.findByRole("alert")).toHaveTextContent("A model change is already pending.");
    await waitFor(() => expect(mockGetSettings).toHaveBeenCalledTimes(2));
    expect(screen.getByText(/Connecting daily-codex-test with Hivra credits/)).toBeInTheDocument();

    await act(async () => {
      jest.advanceTimersByTime(2_600);
    });

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });

  it("stops spinning immediately on guest_unavailable without requiring guest_upgrade_required", async () => {
    mockGetSettings
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("ready_to_apply") })
      .mockResolvedValueOnce({ llm: null, pending: null, launch: makeLaunch("setup_requested") });
    mockContinueLaunch.mockRejectedValueOnce(
      new MockAgentModelSettingsError("Guest endpoint unavailable.", "guest_unavailable"),
    );

    render(<CodexChatAccessGate {...baseProps()} />);
    expect(await screen.findByText(/could not be confirmed on this computer yet/)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Guest endpoint unavailable.");
    expect(screen.getByRole("button", { name: "Check again" })).toBeInTheDocument();
    expect(screen.queryByText(/Connecting daily-codex-test/)).not.toBeInTheDocument();
  });

  it("resumes a non-applying pending model change and opens Chat on applied", async () => {
    const onDone = jest.fn();
    mockGetSettings
      .mockResolvedValueOnce({
        llm: null,
        launch: null,
        pending: {
          operationId: OPERATION_ID,
          requested: SAVED_MANAGED_LLM,
          createdAt: "2027-01-02T09:00:00Z",
          applying: false,
        },
      })
      .mockResolvedValueOnce({ llm: SAVED_MANAGED_LLM, pending: null, launch: null });
    mockResumeSettings.mockResolvedValueOnce({ operationId: OPERATION_ID, status: "applied" });

    render(<CodexChatAccessGate {...baseProps({ onDone })} />);
    fireEvent.click(await screen.findByRole("button", { name: "Resume setup" }));

    await waitFor(() => expect(mockResumeSettings).toHaveBeenCalledWith(AGENT_ID, OPERATION_ID));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });
});
