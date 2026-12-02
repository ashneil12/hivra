/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import SubagentCostSimulatorTool from "../SubagentCostSimulatorTool";

describe("SubagentCostSimulatorTool", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/tools/subagent-cost-simulator");
  });

  test("renders default 4-subagent simulation", () => {
    render(<SubagentCostSimulatorTool />);
    expect(screen.getByTestId("sc-total").textContent).toMatch(/^\$/);
    expect(screen.getByTestId("sc-multiplier").textContent).toMatch(/x$/);
    expect(screen.getByTestId("sc-verdict").textContent).toMatch(/Fanning out 4 subagents/);
  });

  test("switching subagent routing to Haiku 5.5 lowers total and updates verdict", () => {
    render(<SubagentCostSimulatorTool />);
    fireEvent.change(screen.getByLabelText("Subagent model routing"), { target: { value: "cheaper" } });
    expect(screen.getByTestId("sc-verdict").textContent).toMatch(/Haiku 5\.5/);
  });

  test("hydrates URL query params on mount", () => {
    window.history.replaceState(null, "", "/tools/subagent-cost-simulator?model=opus-55&subagents=6&tier=cheaper");
    render(<SubagentCostSimulatorTool />);
    expect((screen.getByLabelText("Lead agent model") as HTMLSelectElement).value).toBe("opus-55");
    expect((screen.getByLabelText("Parallel subagents spawned (0 to 12)") as HTMLInputElement).value).toBe("6");
  });
});
