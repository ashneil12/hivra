/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import AgentsMdGeneratorTool from "../AgentsMdGeneratorTool";

describe("AgentsMdGeneratorTool", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/tools/agents-md-generator");
  });

  test("renders default AGENTS.md preview and CLAUDE.md pointer", () => {
    render(<AgentsMdGeneratorTool />);
    expect(screen.getByTestId("am-filename").textContent).toBe("AGENTS.md");
    expect(screen.getByTestId("am-preview").textContent).toContain("npm test");
    expect(screen.getByTestId("am-pointer").textContent).toContain("@AGENTS.md");
  });

  test("switching format to claude-md hides the pointer block and changes filename", () => {
    render(<AgentsMdGeneratorTool />);
    fireEvent.change(screen.getByLabelText("File format"), { target: { value: "claude-md" } });
    expect(screen.getByTestId("am-filename").textContent).toBe("CLAUDE.md");
    expect(screen.queryByTestId("am-pointer")).toBeNull();
  });

  test("custom test command updates preview without leaking into window.location.search", () => {
    render(<AgentsMdGeneratorTool />);
    fireEvent.change(screen.getByLabelText("Custom test command (optional, local only)"), {
      target: { value: "pnpm test:unit --secret" },
    });
    expect(screen.getByTestId("am-preview").textContent).toContain("pnpm test:unit --secret");
    expect(window.location.search).not.toContain("secret");
  });

  test("hydrates structured URL params on mount", () => {
    window.history.replaceState(null, "", "/tools/agents-md-generator?format=agents-md&stack=rust&mode=readonly-audit");
    render(<AgentsMdGeneratorTool />);
    expect((screen.getByLabelText("Repository stack") as HTMLSelectElement).value).toBe("rust");
    expect(screen.getByTestId("am-preview").textContent).toContain("cargo test");
    expect(screen.getByTestId("am-preview").textContent).toContain("Read-only audit");
  });
});
