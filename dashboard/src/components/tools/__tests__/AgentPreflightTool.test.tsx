/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import AgentPreflightTool from "../AgentPreflightTool";

describe("AgentPreflightTool", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/tools/agent-preflight");
  });

  test("renders /preflight.sh one-liner and decodes default sample report", () => {
    render(<AgentPreflightTool />);
    expect(screen.getByTestId("pf-oneliner").textContent).toContain("/preflight.sh");
    expect(screen.getByTestId("pf-blockers").textContent).toBe("1");
  });

  test("switching sample to low-ram-container updates score and blockers", () => {
    render(<AgentPreflightTool />);
    fireEvent.change(screen.getByLabelText("Load a sample report or paste your own JSON below"), {
      target: { value: "low-ram-container" },
    });
    expect(Number(screen.getByTestId("pf-blockers").textContent)).toBeGreaterThanOrEqual(3);
  });
});
