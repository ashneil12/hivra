import {
  TerminalNavigationHistory,
  clearAllAttentionForTests,
  clearBlockAttention,
  clearCompletedAttention,
  getAttentionInboxSnapshot,
  publishBlockAttention,
} from "@/lib/attention-inbox-store";
import { renderActionCommand, validateActionArgs } from "@/lib/terminal-actions";

describe("AttentionInboxStore, TerminalNavigationHistory, and declarative actions", () => {
  beforeEach(() => {
    clearAllAttentionForTests();
  });

  it("ranks blocked > error > done in Needs Attention inbox and clears idle/working", () => {
    publishBlockAttention("inst_1", "tab_done", "Tests", {
      state: "done",
      recordId: "",
      updatedAt: "2026-12-03T21:00:01Z",
    });
    publishBlockAttention("inst_2", "tab_blk", "Claude", {
      state: "blocked",
      kind: "permission",
      msg: "Run migration?",
      recordId: "",
      updatedAt: "2026-12-03T21:00:00Z",
    });
    publishBlockAttention("inst_3", "tab_work", "Build", {
      state: "working",
      recordId: "",
      updatedAt: "2026-12-03T21:00:02Z",
    });

    const snap = getAttentionInboxSnapshot();
    expect(snap.map((i) => i.tabId)).toEqual(["tab_blk", "tab_done"]);

    clearBlockAttention("inst_2", "tab_blk");
    expect(getAttentionInboxSnapshot().map((i) => i.tabId)).toEqual(["tab_done"]);
  });

  it("supports browser-style back and forward navigation across panes", () => {
    const nav = new TerminalNavigationHistory();
    nav.visit({ instanceId: "a", tabId: "1" });
    nav.visit({ instanceId: "a", tabId: "2" });
    nav.visit({ instanceId: "b", tabId: "3" });

    expect(nav.canGoBack()).toBe(true);
    expect(nav.back()).toEqual({ instanceId: "a", tabId: "2" });
    expect(nav.back()).toEqual({ instanceId: "a", tabId: "1" });
    expect(nav.canGoBack()).toBe(false);
    expect(nav.forward()).toEqual({ instanceId: "a", tabId: "2" });
  });

  it("removes closed tabs from navigation history without leaving dead entries", () => {
    const nav = new TerminalNavigationHistory();
    nav.visit({ instanceId: "a", tabId: "1" });
    nav.visit({ instanceId: "a", tabId: "2" });
    nav.visit({ instanceId: "a", tabId: "3" });

    nav.remove({ instanceId: "a", tabId: "2" });
    expect(nav.back()).toEqual({ instanceId: "a", tabId: "1" });
    expect(nav.forward()).toEqual({ instanceId: "a", tabId: "3" });
  });

  it("validates declarative custom action args strictly and renders templates", () => {
    const action = {
      name: "new_branch",
      title: "Git: New Branch",
      args: { name: "string" as const, depth: "number?" as const },
      commandTemplate: "git switch -c {{name}}",
    };

    expect(validateActionArgs(action, { bogus: "x" })).toEqual({
      ok: false,
      error: 'Unknown argument "bogus" for action "new_branch"',
    });
    expect(validateActionArgs(action, {})).toEqual({
      ok: false,
      error: 'Missing required argument "name" for action "new_branch"',
    });

    const ok = validateActionArgs(action, { name: "feat/rex", depth: "2" });
    expect(ok).toEqual({ ok: true, coerced: { name: "feat/rex", depth: "2" } });
    if (ok.ok) {
      expect(renderActionCommand(action.commandTemplate, ok.coerced)).toBe("git switch -c feat/rex");
    }
  });
});

describe("clearCompletedAttention", () => {
  it("clears done and error items while preserving blocked items needing approval", () => {
    clearAllAttentionForTests();
    publishBlockAttention("inst_c", "tab_wait", "Agent", {
      state: "blocked",
      kind: "permission",
      recordId: "",
      updatedAt: "2026-12-04T14:00:00.000Z",
    });
    publishBlockAttention("inst_c", "tab_done", "Build", {
      state: "done",
      recordId: "",
      updatedAt: "2026-12-04T14:01:00.000Z",
    });
    publishBlockAttention("inst_c", "tab_err", "Tests", {
      state: "error",
      recordId: "",
      updatedAt: "2026-12-04T14:02:00.000Z",
    });

    const cleared = clearCompletedAttention("inst_c");
    expect(cleared.sort()).toEqual(["tab_done", "tab_err"]);
    const remaining = getAttentionInboxSnapshot();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].tabId).toBe("tab_wait");
  });
});
