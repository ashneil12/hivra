import {
  BUBBLE_BREAK,
  bubbleDelayMs,
  parseStreamingBubbles,
  selectStreamingDisplayBubbles,
  splitIntoBubbles,
} from "../bubbles";

describe("splitIntoBubbles", () => {
  it("returns single bubble when no marker is present", () => {
    expect(splitIntoBubbles("Hello there")).toEqual(["Hello there"]);
    expect(splitIntoBubbles("   ")).toEqual([]);
  });

  it("splits natural conversational beats and caps at maxBubbles", () => {
    const raw = `On it!${BUBBLE_BREAK}Checked the docs.${BUBBLE_BREAK}Looks clean.${BUBBLE_BREAK}Want me to deploy?${BUBBLE_BREAK}Or wait until tomorrow?`;
    const bubbles = splitIntoBubbles(raw, 4);
    expect(bubbles).toHaveLength(4);
    expect(bubbles[0]).toBe("On it!");
    expect(bubbles[3]).toContain("Want me to deploy?");
    expect(bubbles[3]).toContain("Or wait until tomorrow?");
  });

  it("never splits markers inside fenced code blocks", () => {
    const raw = [
      "Here is the snippet:",
      BUBBLE_BREAK,
      "```ts",
      `const marker = "${BUBBLE_BREAK}";`,
      "console.log(marker);",
      "```",
    ].join("\n");
    const bubbles = splitIntoBubbles(raw, 4);
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0]).toBe("Here is the snippet:");
    expect(bubbles[1]).toContain(`const marker = "${BUBBLE_BREAK}";`);
  });

  it("computes bounded typing cadence delays", () => {
    expect(bubbleDelayMs("Hi")).toBeGreaterThanOrEqual(320);
    expect(bubbleDelayMs("x".repeat(500))).toBeLessThanOrEqual(700);
  });
});

describe("parseStreamingBubbles & selectStreamingDisplayBubbles", () => {
  it("hides partial <<<BUBBLE>>> and DSML marker prefixes while streaming", () => {
    expect(parseStreamingBubbles("On it!<<<BUB")).toEqual({
      completedBubbles: [],
      activeBubble: "On it!",
      activeIsStructured: false,
    });
    expect(parseStreamingBubbles("Got it.<｜DSML")).toEqual({
      completedBubbles: [],
      activeBubble: "Got it.",
      activeIsStructured: false,
    });
  });

  it("never splits <<<BUBBLE>>> inside a streaming fenced code block", () => {
    const raw = ["Snippet:", BUBBLE_BREAK, "```ts", "const x = '" + BUBBLE_BREAK + "';"].join("\n");
    const parsed = parseStreamingBubbles(raw);
    expect(parsed.completedBubbles).toEqual(["Snippet:"]);
    expect(parsed.activeBubble).toContain("const x = '<<<BUBBLE>>>';");
    expect(parsed.activeIsStructured).toBe(true);
  });

  it("pops finished texting bubbles immediately while keeping short active bubbles behind typing dots", () => {
    const state = parseStreamingBubbles(`Quick note!${BUBBLE_BREAK}Checking now`);
    expect(selectStreamingDisplayBubbles(state, { instantReplies: false })).toEqual({
      visibleBubbles: ["Quick note!"],
      showTypingBelow: true,
      streamingActiveBubble: false,
    });
  });

  it("switches to live word-by-word streaming in texting mode for long or structured bubbles", () => {
    const structured = parseStreamingBubbles(`Here is the plan:${BUBBLE_BREAK}- Step one\n- Step two`);
    expect(selectStreamingDisplayBubbles(structured, { instantReplies: false })).toEqual({
      visibleBubbles: ["Here is the plan:", "- Step one\n- Step two"],
      showTypingBelow: false,
      streamingActiveBubble: true,
    });

    const longProse = parseStreamingBubbles("a".repeat(180));
    expect(selectStreamingDisplayBubbles(longProse, { instantReplies: false })).toEqual({
      visibleBubbles: ["a".repeat(180)],
      showTypingBelow: false,
      streamingActiveBubble: true,
    });
  });

  it("streams every token immediately when instantReplies is enabled", () => {
    const state = parseStreamingBubbles("Working on");
    expect(selectStreamingDisplayBubbles(state, { instantReplies: true })).toEqual({
      visibleBubbles: ["Working on"],
      showTypingBelow: false,
      streamingActiveBubble: true,
    });
  });

  it("handles tilde fences, inline triple backticks, and blockquotes", () => {
    const tilde = parseStreamingBubbles("Before<<<BUBBLE>>>~~~\nkeep <<<BUBBLE>>> inside\n~~~");
    expect(tilde.completedBubbles).toEqual(["Before"]);
    expect(tilde.activeIsStructured).toBe(true);
    expect(tilde.activeBubble).toContain("keep <<<BUBBLE>>> inside");

    const inlineTicks = parseStreamingBubbles("```foo```<<<BUBBLE>>>Next bubble");
    expect(inlineTicks.completedBubbles).toEqual(["```foo```"]);
    expect(inlineTicks.activeBubble).toBe("Next bubble");

    const quote = parseStreamingBubbles("> Quoted note");
    expect(quote.activeIsStructured).toBe(true);
  });
});
