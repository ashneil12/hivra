import { captureClient } from "@/lib/telemetry/posthog-client";
import { trackToolCite, trackToolCopy, trackToolCta, trackToolShare } from "../tool-analytics";

jest.mock("@/lib/telemetry/posthog-client", () => ({
  captureClient: jest.fn(),
}));

const mockCapture = captureClient as jest.Mock;

describe("tool-analytics", () => {
  beforeEach(() => {
    mockCapture.mockClear();
  });

  it("emits tool_result_copied with slug and kind only", () => {
    trackToolCopy("codex-pricing-calculator", "summary");
    expect(mockCapture).toHaveBeenCalledWith("tool_result_copied", {
      slug: "codex-pricing-calculator",
      kind: "summary",
    });
  });

  it("emits tool_link_shared with slug only", () => {
    trackToolShare("claude-code-permissions-check");
    expect(mockCapture).toHaveBeenCalledWith("tool_link_shared", {
      slug: "claude-code-permissions-check",
    });
  });

  it("emits tool_cite_copied with slug and format", () => {
    trackToolCite("keep-mac-awake", "html");
    expect(mockCapture).toHaveBeenCalledWith("tool_cite_copied", {
      slug: "keep-mac-awake",
      format: "html",
    });
  });

  it("emits tool_cta_clicked with optional state omitted when undefined", () => {
    trackToolCta("hub", "closing", "/sign-up");
    expect(mockCapture).toHaveBeenCalledWith("tool_cta_clicked", {
      slug: "hub",
      placement: "closing",
      href: "/sign-up",
    });

    trackToolCta("codex-pricing-calculator", "inline", "/sign-up?agentType=codex", "pro100");
    expect(mockCapture).toHaveBeenLastCalledWith("tool_cta_clicked", {
      slug: "codex-pricing-calculator",
      placement: "inline",
      href: "/sign-up?agentType=codex",
      state: "pro100",
    });
  });
});
