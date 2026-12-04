/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

import CodexPlanCalculatorTool from "../CodexPlanCalculatorTool";
import { findBannedClaims } from "@/lib/tools/copy-rules";

jest.mock("next/link", () => {
  const MockLink = ({ href, children, ...rest }: { href: string; children: React.ReactNode; [key: string]: unknown }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  );
  MockLink.displayName = "MockLink";
  return MockLink;
});

describe("CodexPlanCalculatorTool", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/tools/codex-pricing-calculator");
  });

  it("renders default recommendation, all seven tiers, and updates when inputs change", () => {
    const { container } = render(<CodexPlanCalculatorTool />);

    expect(screen.getByTestId("cx-recommended")).toHaveTextContent("Plus");
    expect(screen.getByTestId("cx-verdict")).toHaveTextContent(/Plus at \$20\/month/);
    expect(screen.getByRole("link", { name: /run codex on hivra/i })).toHaveAttribute(
      "href",
      "/sign-up?agentType=codex",
    );
    expect(findBannedClaims(container.textContent ?? "")).toEqual([]);

    fireEvent.change(container.querySelector("#cx-speed") as HTMLSelectElement, { target: { value: "ultrafast" } });
    expect(screen.getByTestId("cx-recommended")).toHaveTextContent("Pro 500");

    fireEvent.change(container.querySelector("#cx-surface") as HTMLSelectElement, { target: { value: "ci-scripted" } });
    expect(screen.getByTestId("cx-recommended")).toHaveTextContent("API key");
    expect(findBannedClaims(container.textContent ?? "")).toEqual([]);
  });

  it("restores valid query params on mount", () => {
    window.history.replaceState(null, "", "/tools/codex-pricing-calculator?surface=desktop-only&cadence=light");
    render(<CodexPlanCalculatorTool />);
    expect(screen.getByTestId("cx-recommended")).toHaveTextContent("Free");
    expect(screen.queryByRole("link", { name: /run codex on hivra/i })).not.toBeInTheDocument();
  });
});
