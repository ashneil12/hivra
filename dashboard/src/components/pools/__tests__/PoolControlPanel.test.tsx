/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import React from "react";
import { render, screen } from "@testing-library/react";

import { PoolControlPanel } from "../PoolControlPanel";

describe("PoolControlPanel", () => {
  it("uses the resolved effective maxAgents prop when provided instead of the static plan default", () => {
    render(<PoolControlPanel planKey="operator" maxAgents={3} agents={[]} />);
    expect(screen.getByText("0 of 3 agents")).toBeInTheDocument();
    expect(screen.queryByText("0 of 8 agents")).not.toBeInTheDocument();
  });

  it("falls back to the plan default when maxAgents is omitted", () => {
    render(<PoolControlPanel planKey="operator" agents={[]} />);
    expect(screen.getByText("0 of 8 agents")).toBeInTheDocument();
  });
});
