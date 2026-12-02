/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import MacMiniCostCalculatorTool from "../MacMiniCostCalculatorTool";

describe("MacMiniCostCalculatorTool", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/tools/mac-mini-vs-cloud-cost");
  });

  test("renders default M4 16 GB vs Hivra $9.99 comparison", () => {
    render(<MacMiniCostCalculatorTool />);
    expect(screen.getByTestId("mm-mac-total").textContent).toMatch(/^\$6/);
    expect(screen.getByTestId("mm-cloud-total").textContent).toBe("$240");
    expect(screen.getByTestId("mm-verdict").textContent).toMatch(/not paused for inactivity/i);
  });

  test("switching to already-owned Mac mini flips verdict to Mac mini", () => {
    render(<MacMiniCostCalculatorTool />);
    fireEvent.change(screen.getByLabelText("Mac mini configuration"), { target: { value: "owned" } });
    expect(screen.getByTestId("mm-breakeven").textContent).toBe("Month 1");
    expect(screen.getByTestId("mm-verdict").textContent).toMatch(/already own/i);
  });

  test("hydrates URL query params on mount", () => {
    window.history.replaceState(null, "", "/tools/mac-mini-vs-cloud-cost?model=m4-16&months=36&cloud=hivra-8gb");
    render(<MacMiniCostCalculatorTool />);
    expect((screen.getByLabelText("Time horizon") as HTMLSelectElement).value).toBe("36");
    expect((screen.getByLabelText("Cloud computer tier") as HTMLSelectElement).value).toBe("hivra-8gb");
    expect(screen.getByTestId("mm-verdict").textContent).toMatch(/buying Mac mini M4/i);
  });
});
