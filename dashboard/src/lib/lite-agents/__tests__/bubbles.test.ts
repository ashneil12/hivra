import { BUBBLE_BREAK, bubbleDelayMs, splitIntoBubbles } from "../bubbles";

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
