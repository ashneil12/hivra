/** @jest-environment jsdom */
import {
  avatarInitial,
  computeMessageRunMeta,
  isStructuredBubble,
  loadAgentVisualPrefs,
  resolveBubbleAccent,
  saveAgentVisualPrefs,
} from "../bubble-theme";

describe("bubble-theme & timeline helpers", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("persists accent color and instant-replies preference per agent", () => {
    expect(loadAgentVisualPrefs("a1")).toEqual({ accent: "blue", instantReplies: false });
    saveAgentVisualPrefs("a1", { accent: "purple", instantReplies: true });
    expect(loadAgentVisualPrefs("a1")).toEqual({ accent: "purple", instantReplies: true });
    expect(loadAgentVisualPrefs("a2")).toEqual({ accent: "blue", instantReplies: false });
    expect(resolveBubbleAccent("purple").bg).toBe("#7c5cff");
    expect(resolveBubbleAccent("mono").bg).toBe("var(--hg-accent)");
  });

  it("groups contiguous messages, assigns tails only to the last message in a run, and inserts 30-min timestamps", () => {
    const t0 = Date.parse("2026-12-02T10:00:00Z");
    const t1 = Date.parse("2026-12-02T10:01:00Z");
    const t2 = Date.parse("2026-12-02T10:02:00Z");
    const t3 = Date.parse("2026-12-02T10:45:00Z");

    const meta = computeMessageRunMeta(
      [
        { role: "user", createdAt: new Date(t0).toISOString() },
        { role: "assistant", createdAt: new Date(t1).toISOString() },
        { role: "assistant", createdAt: new Date(t2).toISOString() },
        { role: "assistant", createdAt: new Date(t3).toISOString() },
      ],
      false,
      t3,
    );

    expect(meta[0].stamp?.day).toBe("Today");
    expect(meta[0].followedBySameRole).toBe(false);

    expect(meta[1].stamp).toBeNull();
    expect(meta[1].followsSameRole).toBe(false);
    expect(meta[1].followedBySameRole).toBe(true);

    expect(meta[2].stamp).toBeNull();
    expect(meta[2].followsSameRole).toBe(true);
    expect(meta[2].followedBySameRole).toBe(false);

    expect(meta[3].stamp?.day).toBe("Today");
    expect(meta[3].followsSameRole).toBe(false);
    expect(meta[3].showSender).toBe(true);
    expect(meta[3].followedBySameRole).toBe(false);
  });

  it("suppresses the last assistant tail while a new reply is typing", () => {
    const meta = computeMessageRunMeta(
      [{ role: "assistant", createdAt: "2026-12-02T10:00:00Z" }],
      true,
      Date.parse("2026-12-02T10:00:05Z"),
    );
    expect(meta[0].followedBySameRole).toBe(true);
  });

  it("detects structured markdown bubbles that deserve wider reading width", () => {
    expect(isStructuredBubble("Short casual reply.")).toBe(false);
    expect(isStructuredBubble("Here is **bold** text.")).toBe(false);
    expect(isStructuredBubble("```bash\nuname -a\n```")).toBe(true);
    expect(isStructuredBubble("- item one\n- item two")).toBe(true);
    expect(isStructuredBubble("# Heading\nBody")).toBe(true);
    expect(isStructuredBubble("~~~ts\nconst x = 1;\n~~~")).toBe(true);
    expect(avatarInitial("Pip")).toBe("P");
    expect(avatarInitial("🦊 Fox")).toBe("🦊");
    expect(avatarInitial("   ")).toBe("P");
  });
});
