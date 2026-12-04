/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import {
  clearAllAttentionForTests,
  getAttentionInboxSnapshot,
  publishBlockAttention,
} from "@/lib/attention-inbox-store";
import type { TabProgramStatusSummary } from "@/lib/program-status";
import { CommandPalettePrompt } from "@/components/hivra/CommandPalettePrompt";
import { getTerminalWorkspaceStorageKey } from "@/lib/terminal-workspace-state";

type MockTerminalPanelProps = {
  instanceId: string;
  isActive: boolean;
  surfaceKey?: string;
  onProgramStatusChange?: (summary: TabProgramStatusSummary | null) => void;
  onRemoteFileLink?: (uri: string, potentiallyExecutable: boolean) => void;
};

const capturedProps = new Map<string, MockTerminalPanelProps>();

jest.mock("@/components/TerminalPanel", () => ({
  TerminalPanel: (props: MockTerminalPanelProps) => {
    if (props.surfaceKey) {
      capturedProps.set(props.surfaceKey, props);
    }
    return <div data-testid={`mock-term-${props.surfaceKey}`}>{props.surfaceKey}</div>;
  },
}));

const { ShellTerminalWorkspace } = jest.requireActual(
  "../ShellTerminalWorkspace"
) as typeof import("../ShellTerminalWorkspace");

describe("ShellTerminalWorkspace Rex-class UX (OSC 7501, Inbox, Palette, Nav, File Gate)", () => {
  beforeEach(() => {
    capturedProps.clear();
    clearAllAttentionForTests();
    window.localStorage.clear();
  });

  it("shows live OSC 7501 blocked status in Needs Attention inbox and jumps to that tab", async () => {
    window.localStorage.setItem(
      getTerminalWorkspaceStorageKey("inst_rex"),
      JSON.stringify({
        panelHeight: 280,
        terminalCounter: 2,
        activeTabId: "tab_1",
        tabs: [
          { id: "tab_1", title: "Agent", status: "active" },
          { id: "tab_2", title: "Tests", status: "idle" },
        ],
      })
    );

    render(<ShellTerminalWorkspace instanceId="inst_rex" isActive />);

    // Activate tab_2 once so it mounts, then return to tab_1
    fireEvent.click(screen.getByRole("button", { name: /^tests$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^agent$/i }));

    // tab_2 emits OSC 7501 blocked permission status while unfocused
    act(() => {
      capturedProps.get("tab_2")?.onProgramStatusChange?.({
        state: "blocked",
        kind: "permission",
        app: "claude",
        msg: "Approve database migration?",
        recordId: "",
        updatedAt: "2026-12-03T21:10:00.000Z",
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("shell-terminal-tab-tab_2")).toHaveAttribute("data-program-status", "blocked");
      expect(screen.getByTestId("needs-attention-pill")).toHaveTextContent("1 waiting");
    });

    // Open Needs Attention popover and click the waiting item to jump directly to tab_2
    fireEvent.click(screen.getByTestId("needs-attention-pill"));
    expect(screen.getByText("Needs your attention")).toBeInTheDocument();
    expect(screen.queryByText(/OSC 7501/i)).not.toBeInTheDocument();
    expect(screen.getByText("Approve database migration?")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("attention-item-tab_2"));

    await waitFor(() => {
      expect(screen.getByTestId("shell-terminal-tab-tab_2")).toHaveAttribute("data-active", "true");
    });

    // Navigate Back returns to tab_1
    fireEvent.click(screen.getByRole("button", { name: /navigate back to previous pane/i }));
    await waitFor(() => {
      expect(screen.getByTestId("shell-terminal-tab-tab_1")).toHaveAttribute("data-active", "true");
    });
  });

  it("opens command palette, renames active tab via ui.input prompt, and gates executable file:// links (T7)", async () => {
    render(<ShellTerminalWorkspace instanceId="inst_pal" isActive />);

    // Open command palette and confirm plain-English labels (no protocol jargon)
    fireEvent.click(screen.getByRole("button", { name: /open terminal command palette/i }));
    expect(screen.getByTestId("terminal-command-palette")).toBeInTheDocument();
    expect(screen.getByText("Connect your AI coding agents")).toBeInTheDocument();
    expect(screen.getByText("Open in your own terminal")).toBeInTheDocument();
    expect(screen.queryByText(/BYOT/i)).not.toBeInTheDocument();

    // Pick Rename Active Tab -> triggers ui.input prompt
    fireEvent.click(screen.getByTestId("palette-action-rename_tab"));
    const input = screen.getByRole("textbox", { name: /rename active tab/i });
    fireEvent.change(input, { target: { value: "deploy-logs" } });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^deploy-logs$/i })).toBeInTheDocument();
    });

    // Executable file:// link triggers explicit confirmation prompt (T7)
    const firstSurface = [...capturedProps.values()][0];
    act(() => {
      firstSurface?.onRemoteFileLink?.("file:///workspace/install.sh", true);
    });
    await waitFor(() => {
      expect(screen.getByText(/executable file link detected/i)).toBeInTheDocument();
    });
  });

  it("jumps directly to a waiting tab on Cmd+Shift+A and shows instant copy confirmation", async () => {
    window.localStorage.setItem(
      getTerminalWorkspaceStorageKey("inst_fast"),
      JSON.stringify({
        panelHeight: 280,
        terminalCounter: 2,
        activeTabId: "tab_1",
        tabs: [
          { id: "tab_1", title: "Main", status: "active" },
          { id: "tab_2", title: "Worker", status: "idle" },
        ],
      })
    );

    render(<ShellTerminalWorkspace instanceId="inst_fast" isActive />);
    fireEvent.click(screen.getByRole("button", { name: /^worker$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^main$/i }));

    act(() => {
      capturedProps.get("tab_2")?.onProgramStatusChange?.({
        state: "blocked",
        kind: "permission",
        app: "codex",
        msg: "Allow deploy?",
        recordId: "",
        updatedAt: "2026-12-04T08:00:00.000Z",
      });
    });

    fireEvent.keyDown(screen.getByTestId("shell-terminal-workspace"), {
      key: "a",
      metaKey: true,
      shiftKey: true,
    });

    await waitFor(() => {
      expect(screen.getByTestId("shell-terminal-tab-tab_2")).toHaveAttribute("data-active", "true");
    });

    fireEvent.click(screen.getByRole("button", { name: /open terminal command palette/i }));
    fireEvent.click(screen.getByTestId("palette-action-copy_agent_setup"));
    expect(screen.getByTestId("terminal-action-notice")).toHaveTextContent("Copied setup command");
  });

  it("navigates and triggers command palette actions using only keyboard arrows and Enter", async () => {
    render(<ShellTerminalWorkspace instanceId="inst_kbd" isActive />);

    fireEvent.keyDown(screen.getByTestId("shell-terminal-workspace"), {
      key: "p",
      metaKey: true,
      shiftKey: true,
    });
    const filterInput = screen.getByRole("textbox", { name: /filter commands/i });
    fireEvent.change(filterInput, { target: { value: "rename" } });
    fireEvent.keyDown(filterInput, { key: "ArrowDown" });
    fireEvent.keyDown(filterInput, { key: "Enter" });

    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: /rename active tab/i })).toBeInTheDocument();
    });
  });

  it("clears completed items with 1 click while keeping waiting tabs visible", async () => {
    window.localStorage.setItem(
      getTerminalWorkspaceStorageKey("inst_clear"),
      JSON.stringify({
        panelHeight: 280,
        terminalCounter: 2,
        activeTabId: "tab_1",
        tabs: [
          { id: "tab_1", title: "Build", status: "active" },
          { id: "tab_2", title: "Agent", status: "idle" },
        ],
      })
    );

    render(<ShellTerminalWorkspace instanceId="inst_clear" isActive />);
    fireEvent.click(screen.getByRole("button", { name: /^agent$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^build$/i }));

    act(() => {
      capturedProps.get("tab_1")?.onProgramStatusChange?.({
        state: "done",
        app: "npm",
        msg: "Build succeeded",
        recordId: "",
        updatedAt: "2026-12-04T14:00:00.000Z",
      });
      capturedProps.get("tab_2")?.onProgramStatusChange?.({
        state: "blocked",
        kind: "permission",
        app: "claude",
        msg: "Run migration?",
        recordId: "",
        updatedAt: "2026-12-04T14:01:00.000Z",
      });
    });

    fireEvent.click(screen.getByTestId("needs-attention-pill"));
    expect(screen.getByTestId("attention-clear-done")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("attention-clear-done"));

    await waitFor(() => {
      expect(screen.queryByText("Build succeeded")).not.toBeInTheDocument();
      expect(screen.getByText("Run migration?")).toBeInTheDocument();
    });
  });

  it("keeps CommandPalettePrompt ArrowUp/ArrowDown relative to clampedIndex when list shrinks", () => {
    const onSelectAction = jest.fn();
    const actions = [
      { name: "a1", title: "Alpha" },
      { name: "a2", title: "Beta" },
      { name: "a3", title: "Gamma" },
      { name: "a4", title: "Delta" },
      { name: "a5", title: "Epsilon" },
    ];
    const { rerender } = render(
      <CommandPalettePrompt
        open
        actions={actions}
        activePrompt={null}
        onClose={jest.fn()}
        onSelectAction={onSelectAction}
        onResolvePrompt={jest.fn()}
      />
    );
    fireEvent.mouseEnter(screen.getByTestId("palette-action-a5"));
    rerender(
      <CommandPalettePrompt
        open
        actions={actions.slice(0, 3)}
        activePrompt={null}
        onClose={jest.fn()}
        onSelectAction={onSelectAction}
        onResolvePrompt={jest.fn()}
      />
    );
    const input = screen.getByRole("textbox", { name: /filter commands/i });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelectAction).toHaveBeenCalledWith(expect.objectContaining({ name: "a2" }));
  });

  it("cycles between terminal tabs using Cmd+Shift+] and Cmd+Shift+[", async () => {
    window.localStorage.setItem(
      getTerminalWorkspaceStorageKey("inst_cycle"),
      JSON.stringify({
        panelHeight: 280,
        terminalCounter: 2,
        activeTabId: "tab_1",
        tabs: [
          { id: "tab_1", title: "One", status: "active" },
          { id: "tab_2", title: "Two", status: "idle" },
        ],
      })
    );

    render(<ShellTerminalWorkspace instanceId="inst_cycle" isActive />);
    const ws = screen.getByTestId("shell-terminal-workspace");

    fireEvent.keyDown(ws, { key: "}", metaKey: true, shiftKey: true });
    await waitFor(() => {
      expect(screen.getByTestId("shell-terminal-tab-tab_2")).toHaveAttribute("data-active", "true");
    });

    fireEvent.keyDown(ws, { key: "{", metaKey: true, shiftKey: true });
    await waitFor(() => {
      expect(screen.getByTestId("shell-terminal-tab-tab_1")).toHaveAttribute("data-active", "true");
    });
  });

  it("supports double-click tab rename and Alt+2 instant tab jump", async () => {
    window.localStorage.setItem(
      getTerminalWorkspaceStorageKey("inst_dbl"),
      JSON.stringify({
        panelHeight: 280,
        terminalCounter: 2,
        activeTabId: "tab_1",
        tabs: [
          { id: "tab_1", title: "Alpha", status: "active" },
          { id: "tab_2", title: "Beta", status: "idle" },
        ],
      })
    );

    render(<ShellTerminalWorkspace instanceId="inst_dbl" isActive />);
    const ws = screen.getByTestId("shell-terminal-workspace");

    fireEvent.keyDown(ws, { code: "Digit2", altKey: true });
    await waitFor(() => {
      expect(screen.getByTestId("shell-terminal-tab-tab_2")).toHaveAttribute("data-active", "true");
    });

    fireEvent.doubleClick(screen.getByRole("button", { name: /^beta$/i }));
    const renameInput = screen.getByRole("textbox", { name: /rename active tab/i });
    fireEvent.change(renameInput, { target: { value: "api-server" } });
    fireEvent.submit(renameInput.closest("form")!);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^api-server$/i })).toBeInTheDocument();
    });
  });

  it("opens a new tab with Alt+N and clears finished notifications via the command palette", async () => {
    publishBlockAttention("inst_w7", "tab_done", "Build", {
      recordId: "build-done",
      state: "done",
      app: "vite",
      msg: "Build succeeded",
      updatedAt: new Date(Date.now() - 1000).toISOString(),
    });
    publishBlockAttention("inst_w7", "tab_wait", "Claude", {
      recordId: "claude-wait",
      state: "blocked",
      kind: "permission",
      app: "claude",
      msg: "Approve deploy",
      updatedAt: new Date().toISOString(),
    });

    render(<ShellTerminalWorkspace instanceId="inst_w7" isActive />);
    const ws = screen.getByTestId("shell-terminal-workspace");

    expect(screen.getAllByTestId(/^shell-terminal-tab-/)).toHaveLength(1);
    fireEvent.keyDown(ws, { code: "KeyN", key: "n", altKey: true });
    await waitFor(() => {
      expect(screen.getAllByTestId(/^shell-terminal-tab-/)).toHaveLength(2);
    });

    fireEvent.keyDown(ws, { key: "p", metaKey: true, shiftKey: true });
    const clearAction = await screen.findByText(/clear finished notifications/i);
    fireEvent.click(clearAction);

    await waitFor(() => {
      expect(screen.getByText(/cleared finished notifications/i)).toBeInTheDocument();
    });
    const remaining = getAttentionInboxSnapshot().filter((i) => i.instanceId === "inst_w7");
    expect(remaining).toHaveLength(1);
    expect(remaining[0].summary.state).toBe("blocked");
  });

  it("renders shortcut kbd badges and supports multi-word token search in the command palette", async () => {
    publishBlockAttention("inst_w8", "tab_done", "Tests", {
      recordId: "tests-done",
      state: "done",
      app: "jest",
      msg: "All tests passed",
      updatedAt: new Date().toISOString(),
    });

    render(<ShellTerminalWorkspace instanceId="inst_w8" isActive />);
    const ws = screen.getByTestId("shell-terminal-workspace");

    fireEvent.keyDown(ws, { key: "p", metaKey: true, shiftKey: true });
    expect(screen.getByTestId("palette-shortcut-new_tab")).toHaveTextContent("Alt+N");
    expect(screen.getByTestId("palette-shortcut-jump_next_attention")).toHaveTextContent("⌘⇧A");

    const filterInput = screen.getByRole("textbox", { name: /filter commands/i });
    fireEvent.change(filterInput, { target: { value: "clear done" } });
    expect(screen.getByTestId("palette-action-clear_done_attention")).toBeInTheDocument();
    expect(screen.queryByTestId("palette-action-new_tab")).not.toBeInTheDocument();

    fireEvent.keyDown(filterInput, { key: "Enter" });
    await waitFor(() => {
      expect(screen.getByText(/cleared finished notifications/i)).toBeInTheDocument();
    });
    expect(getAttentionInboxSnapshot().filter((i) => i.instanceId === "inst_w8")).toHaveLength(0);
  });
});
