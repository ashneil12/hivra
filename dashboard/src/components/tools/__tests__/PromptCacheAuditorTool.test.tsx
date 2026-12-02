/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import PromptCacheAuditorTool from "../PromptCacheAuditorTool";

describe("PromptCacheAuditorTool", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/tools/prompt-cache-auditor");
  });

  test("renders default busted-timestamp audit with reordered output", () => {
    render(<PromptCacheAuditorTool />);
    expect(screen.getByTestId("pca-safe-pct").textContent).toBe("0%");
    expect(screen.getByTestId("pca-reordered").textContent).toContain("## Runtime context (append last)");
  });

  test("pasted custom text updates audit without leaking into URL", () => {
    render(<PromptCacheAuditorTool />);
    fireEvent.change(
      screen.getByLabelText("System prompt, AGENTS.md, or tool prefix (runs locally in your browser)"),
      { target: { value: "# Secret Internal Prompt\nStop after two failed runs." } },
    );
    expect(screen.getByTestId("pca-safe-pct").textContent).toBe("100%");
    expect(window.location.search).not.toContain("Secret");
  });
});
