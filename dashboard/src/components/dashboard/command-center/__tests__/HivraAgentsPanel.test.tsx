/** @jest-environment jsdom */
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import "@testing-library/jest-dom";
import { HivraAgentsPanel } from "../HivraAgentsPanel";

const pushMock = jest.fn();
const prefetchMock = jest.fn();
const listAgentsResultMock = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: pushMock, prefetch: prefetchMock }) }));
jest.mock("@/lib/hivra/agent-api", () => ({
  listAgentsResult: () => listAgentsResultMock(),
}));
const codeAgent = {
  id: "agent-1",
  name: "Code Agent",
  type: "codex",
  status: "running",
  cpu: 2,
  ram: 4,
};

describe("HivraAgentsPanel", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    listAgentsResultMock.mockResolvedValue({ agents: [], error: null });
    global.fetch = jest.fn().mockResolvedValue({ ok: false });
  });

  it("shows a true empty state without another deployment action", async () => {
    render(<HivraAgentsPanel />);
    expect(
      await screen.findByRole("heading", { name: "No agents yet" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /deploy|launch/i }),
    ).not.toBeInTheDocument();
  });

  it("names each agent's own computer from its stored binding (ATT-11)", async () => {
    listAgentsResultMock.mockResolvedValue({
      agents: [
        { ...codeAgent, cpu: 1.5, ram: 3, computer_substrate: "proxmox-kvm", deployment_mode: "hivra-managed" },
        { ...codeAgent, id: "agent-2", name: "Cloud Agent", computer_substrate: "provider-vm", deployment_mode: "self-managed" },
      ],
      error: null,
    });
    render(<HivraAgentsPanel />);
    const managed = (await screen.findByText("Code Agent")).closest("button")!;
    expect(within(managed).getByTestId("agent-computer-pair")).toHaveTextContent("· On its own computer · Hivra Cloud");
    expect(managed).toHaveTextContent("1.5 CPU / 3 GB");
    expect(managed).toHaveAccessibleName("Open Code Agent, Codex, on its own computer, Hivra Cloud, 1.5 CPU / 3 GB, Running");
    const provider = screen.getByText("Cloud Agent").closest("button")!;
    expect(within(provider).getByTestId("agent-computer-pair")).toHaveTextContent("· On its own computer · My cloud");
  });

  it("tags an agent with an update waiting, from the list alone", async () => {
    listAgentsResultMock.mockResolvedValue({
      agents: [
        { ...codeAgent, agent_software: { badge: "update_available", cli: "codex", installed: "0.140.0" } },
        { ...codeAgent, id: "agent-2", name: "Fresh Agent", agent_software: { badge: null, cli: "codex", installed: "0.149.1" } },
        { ...codeAgent, id: "agent-3", name: "Busy Agent", agent_software: { badge: "updating", cli: "codex", installed: "0.140.0" } },
        { ...codeAgent, id: "agent-4", name: "Stuck Agent", agent_software: { badge: "update_failed", cli: "codex", installed: "0.140.0" } },
      ],
      error: null,
    });
    render(<HivraAgentsPanel />);
    const behind = (await screen.findByText("Code Agent")).closest("button")!;
    const tag = within(behind).getByTestId("agent-software-tag");
    expect(tag).toHaveTextContent("Update available");
    expect(tag).toHaveAttribute("title", "An update is waiting for this agent. Open the agent, then Updates.");
    expect(behind).toHaveAccessibleName("Open Code Agent, Codex, on its own computer, 2 CPU / 4 GB, Running, Update available");
    expect(within(screen.getByText("Fresh Agent").closest("button")!).queryByTestId("agent-software-tag")).not.toBeInTheDocument();
    expect(within(screen.getByText("Busy Agent").closest("button")!).getByTestId("agent-software-tag")).toHaveTextContent("Updating");
    expect(within(screen.getByText("Stuck Agent").closest("button")!).getByTestId("agent-software-tag")).toHaveTextContent("Update didn't finish");
    // The list never reads a computer for this.
    expect(global.fetch).not.toHaveBeenCalledWith(expect.stringContaining("agent-software"), expect.anything());
  });

  it("keeps computers and deleted resources out of the agent inventory", async () => {
    listAgentsResultMock.mockResolvedValue({
      agents: [
        codeAgent,
        {
          id: "computer-1",
          name: "Ubuntu Workstation",
          type: "linux-desktop",
          status: "running",
          cpu: 2,
          ram: 4,
        },
        {
          ...codeAgent,
          id: "deleted",
          name: "Deleted agent",
          status: "deleted",
        },
      ],
      error: null,
    });
    render(<HivraAgentsPanel />);
    expect(await screen.findByText("Code Agent")).toBeInTheDocument();
    expect(screen.queryByText("Ubuntu Workstation")).not.toBeInTheDocument();
    expect(screen.queryByText("Deleted agent")).not.toBeInTheDocument();
  });

  it("searches owned names and runtime labels and clears a no-results state", async () => {
    listAgentsResultMock.mockResolvedValue({
      agents: [
        codeAgent,
        {
          ...codeAgent,
          id: "writer",
          name: "Writer",
          type: "claude-code",
          status: "stopped",
        },
      ],
      error: null,
    });
    render(<HivraAgentsPanel />);
    await screen.findByText("Code Agent");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search agents" }), {
      target: { value: "CLAUDE" },
    });
    expect(screen.getByText("Writer")).toBeInTheDocument();
    expect(screen.queryByText("Code Agent")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search agents" }), {
      target: { value: "missing" },
    });
    expect(
      screen.getByRole("heading", { name: "No matching agents" }),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Clear search and filters" }),
    );
    expect(screen.getByText("Code Agent")).toBeInTheDocument();
  });

  it("filters normalized running, attention, and stopped states across both projections", async () => {
    listAgentsResultMock.mockResolvedValue({
      agents: [
        codeAgent,
        { ...codeAgent, id: "bad", name: "Needs repair", status: "error" },
      ],
      error: null,
    });
    render(
      <HivraAgentsPanel
        hermesInstances={[
          { id: "paused", name: "Paused Hermes", status: "paused" },
        ]}
      />,
    );
    await screen.findByText("Code Agent");
    fireEvent.click(screen.getByRole("button", { name: "Stopped" }));
    expect(screen.getByText("Paused Hermes")).toBeInTheDocument();
    expect(screen.queryByText("Code Agent")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Needs attention" }));
    expect(screen.getByText("Needs repair")).toBeInTheDocument();
    expect(screen.queryByText("Paused Hermes")).not.toBeInTheDocument();
  });

  it("shows the shared status words and filters starting agents", async () => {
    listAgentsResultMock.mockResolvedValue({
      agents: [
        codeAgent,
        { ...codeAgent, id: "new", name: "Fresh agent", status: "provisioning" },
        { ...codeAgent, id: "bad", name: "Needs repair", status: "error" },
      ],
      error: null,
    });
    render(<HivraAgentsPanel />);
    const fresh = await screen.findByRole("button", { name: /Open Fresh agent/ });
    expect(fresh).toHaveTextContent("Starting");
    expect(fresh).not.toHaveTextContent(/provisioning/i);
    expect(
      screen.getByRole("button", { name: /Open Needs repair/ }),
    ).toHaveTextContent("Needs attention");
    expect(
      // The name also carries the agent's own computer (ATT-11).
      screen.getByRole("button", { name: "Open Code Agent, Codex, on its own computer, 2 CPU / 4 GB, Running" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Starting" }));
    expect(screen.getByText("Fresh agent")).toBeInTheDocument();
    expect(screen.queryByText("Code Agent")).not.toBeInTheDocument();
    expect(screen.queryByText("Needs repair")).not.toBeInTheDocument();
  });

  it("lists an agent that is asleep or waking up with the running ones, under its own status word", async () => {
    const previous = process.env.NEXT_PUBLIC_HIVRA_AGENT_SLEEP;
    process.env.NEXT_PUBLIC_HIVRA_AGENT_SLEEP = "1";
    try {
      listAgentsResultMock.mockResolvedValue({
        agents: [
          codeAgent,
          { ...codeAgent, id: "nap", name: "Napping agent", sleep_state: "hibernated" },
          { ...codeAgent, id: "wake", name: "Waking agent", sleep_state: "waking" },
          { ...codeAgent, id: "off", name: "Stopped agent", status: "stopped" },
        ],
        error: null,
      });
      render(<HivraAgentsPanel />);
      expect(await screen.findByRole("button", { name: /Open Napping agent/ })).toHaveTextContent("Asleep");
      expect(screen.getByRole("button", { name: /Open Waking agent/ })).toHaveTextContent("Waking up");
      fireEvent.click(screen.getByRole("button", { name: "Running" }));
      expect(screen.getByText("Code Agent")).toBeInTheDocument();
      expect(screen.getByText("Napping agent")).toBeInTheDocument();
      expect(screen.getByText("Waking agent")).toBeInTheDocument();
      expect(screen.queryByText("Stopped agent")).not.toBeInTheDocument();
    } finally {
      if (previous === undefined) delete process.env.NEXT_PUBLIC_HIVRA_AGENT_SLEEP;
      else process.env.NEXT_PUBLIC_HIVRA_AGENT_SLEEP = previous;
    }
  });

  it("keeps one actions menu open and closes it on outside tap, Escape, or an action", async () => {
    listAgentsResultMock.mockResolvedValue({
      agents: [codeAgent, { ...codeAgent, id: "agent-2", name: "Second Agent" }],
      error: null,
    });
    render(<HivraAgentsPanel />);
    await screen.findByText("Second Agent");
    const [first, second] = screen.getAllByText("Actions");
    const firstMenu = first.closest("details") as HTMLDetailsElement;
    const secondMenu = second.closest("details") as HTMLDetailsElement;

    fireEvent.click(first);
    expect(firstMenu).toHaveAttribute("open");
    fireEvent.click(second);
    expect(secondMenu).toHaveAttribute("open");
    expect(firstMenu).not.toHaveAttribute("open");

    // A touch scroll starts with pointerdown outside the menu; it stays open.
    fireEvent.pointerDown(document.body);
    expect(secondMenu).toHaveAttribute("open");
    fireEvent.click(document.body);
    expect(secondMenu).not.toHaveAttribute("open");

    fireEvent.click(first);
    const tools = within(firstMenu).getByRole("button", { name: "Tools" });
    fireEvent.click(tools.parentElement as HTMLElement);
    expect(firstMenu).toHaveAttribute("open");
    tools.focus();
    fireEvent.keyDown(tools, { key: "Escape" });
    expect(firstMenu).not.toHaveAttribute("open");
    expect(first).toHaveFocus();

    fireEvent.click(first);
    fireEvent.click(within(firstMenu).getByRole("button", { name: "Tools" }));
    expect(firstMenu).not.toHaveAttribute("open");
    expect(pushMock).toHaveBeenCalledWith(
      "/dashboard/agent/agent-1?tab=manage&section=model&tools=1",
    );
  });

  it("scrolls an opened menu into view so it does not sit under the bottom navigation", async () => {
    const scroll = jest.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      listAgentsResultMock.mockResolvedValue({ agents: [codeAgent], error: null });
      render(<HivraAgentsPanel />);
      await screen.findByText("Code Agent");
      const summary = screen.getByText("Actions");
      expect(scroll).not.toHaveBeenCalled();
      fireEvent.click(summary);
      const menu = summary.closest("details") as HTMLDetailsElement;
      expect(scroll).toHaveBeenCalledTimes(1);
      expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
      expect(scroll.mock.instances[0]).toBe(
        within(menu).getByRole("button", { name: "Tools" }).parentElement,
      );
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it("closes an open menu on Escape from the search field without taking focus", async () => {
    listAgentsResultMock.mockResolvedValue({ agents: [codeAgent], error: null });
    render(<HivraAgentsPanel />);
    await screen.findByText("Code Agent");
    const summary = screen.getByText("Actions");
    const menu = summary.closest("details") as HTMLDetailsElement;
    fireEvent.click(summary);
    expect(menu).toHaveAttribute("open");

    const search = screen.getByRole("searchbox", { name: "Search agents" });
    search.focus();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(menu).not.toHaveAttribute("open");
    expect(search).toHaveFocus();

    // An Escape another surface already handled leaves the menu alone.
    fireEvent.click(summary);
    const handled = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    handled.preventDefault();
    search.dispatchEvent(handled);
    expect(menu).toHaveAttribute("open");
  });

  it("preserves resource identity, native tools routes, and the Hivra query", async () => {
    listAgentsResultMock.mockResolvedValue({
      agents: [codeAgent],
      error: null,
    });
    render(<HivraAgentsPanel hivraQuery="?hivra=1" />);
    fireEvent.click(
      await screen.findByRole("button", { name: /Open Code Agent/ }),
    );
    expect(pushMock).toHaveBeenCalledWith("/dashboard/agent/agent-1?hivra=1");
    fireEvent.click(screen.getByText("Actions"));
    fireEvent.click(screen.getByRole("button", { name: "Tools" }));
    expect(pushMock).toHaveBeenCalledWith(
      "/dashboard/agent/agent-1?tab=manage&section=model&tools=1&hivra=1",
    );
  });

  it("preserves the Hermes detail, console, and verified browser entry points", async () => {
    const onOpen = jest.fn();
    const onConsole = jest.fn();
    const open = jest.spyOn(window, "open").mockImplementation(() => null);
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true });
    render(
      <HivraAgentsPanel
        hermesInstances={[
          { id: "hermes-1", name: "Research", status: "running" },
        ]}
        onOpenInstance={onOpen}
        onOpenConsole={onConsole}
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /Open Research/ }),
    );
    expect(onOpen).toHaveBeenCalledWith("hermes-1");
    fireEvent.click(screen.getByText("Actions"));
    fireEvent.click(screen.getByRole("button", { name: "Console" }));
    expect(onConsole).toHaveBeenCalledWith("hermes-1");
    fireEvent.click(await screen.findByRole("button", { name: "Browser" }));
    expect(open).toHaveBeenCalledWith(
      "/api/instances/hermes-1/browser-stream",
      "_blank",
      "noopener,noreferrer",
    );
    open.mockRestore();
  });

  it("retains last successful rows after refresh failure and never turns an error into empty state", async () => {
    listAgentsResultMock
      .mockResolvedValueOnce({ agents: [codeAgent], error: null })
      .mockResolvedValue({ agents: [], error: "Inventory offline" });
    render(<HivraAgentsPanel />);
    await screen.findByText("Code Agent");
    fireEvent.click(screen.getByRole("button", { name: "Refresh agents" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Inventory offline",
    );
    expect(screen.getByText("Code Agent")).toBeInTheDocument();
    expect(screen.queryByText("No agents yet")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(listAgentsResultMock).toHaveBeenCalledTimes(3));
  });

  it("waits for both inventories before declaring the workspace empty", async () => {
    const { rerender } = render(<HivraAgentsPanel hermesLoading />);
    await waitFor(() => expect(listAgentsResultMock).toHaveBeenCalled());
    expect(screen.getByRole("status")).toHaveTextContent("Loading agents");
    expect(screen.queryByText("No agents yet")).not.toBeInTheDocument();
    rerender(<HivraAgentsPanel hermesError="Hermes inventory unavailable" />);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Hermes inventory unavailable",
    );
    expect(screen.queryByText("No agents yet")).not.toBeInTheDocument();
  });

  it("prefetches row destinations once on hover or focus and shows destination scent", async () => {
    listAgentsResultMock.mockResolvedValue({
      agents: [codeAgent],
      error: null,
    });
    render(<HivraAgentsPanel hivraQuery="?hivra=1" />);
    const rowButton = await screen.findByRole("button", { name: /Open Code Agent/ });
    expect(rowButton).toHaveAttribute("title", "Open chat");
    expect(rowButton).toHaveTextContent("Open chat");

    fireEvent.mouseEnter(rowButton);
    fireEvent.focus(rowButton);
    fireEvent.mouseEnter(rowButton);
    expect(prefetchMock).toHaveBeenCalledTimes(1);
    expect(prefetchMock).toHaveBeenCalledWith("/dashboard/agent/agent-1?hivra=1");
  });
});
