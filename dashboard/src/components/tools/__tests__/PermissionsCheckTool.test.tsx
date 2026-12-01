/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

import PermissionsCheckTool from "../PermissionsCheckTool";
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

describe("PermissionsCheckTool", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/tools/claude-code-permissions-check");
  });

  it("renders high risk on default laptop bypass setup and switches cleanly to Codex", () => {
    const { container } = render(<PermissionsCheckTool />);

    expect(screen.getByTestId("pm-level")).toHaveTextContent("High blast radius");
    expect(screen.getByTestId("pm-config")).toHaveTextContent('"permissions"');
    expect(screen.getByRole("link", { name: /run claude code on hivra/i })).toHaveAttribute(
      "href",
      "/sign-up?agentType=claude-code",
    );
    expect(findBannedClaims(container.textContent ?? "")).toEqual([]);

    fireEvent.change(container.querySelector("#pm-agent") as HTMLSelectElement, { target: { value: "codex" } });
    expect(screen.getByTestId("pm-config")).toHaveTextContent("codex exec --sandbox workspace-write");
    expect(screen.getByRole("link", { name: /run codex on hivra/i })).toHaveAttribute(
      "href",
      "/sign-up?agentType=codex",
    );
    expect(findBannedClaims(container.textContent ?? "")).toEqual([]);
  });

  it("restores valid query params on mount", () => {
    window.history.replaceState(
      null,
      "",
      "/tools/claude-code-permissions-check?agent=codex&mode=sandbox-default&host=separate-vm&repo=own-only&creds=none",
    );
    render(<PermissionsCheckTool />);
    expect(screen.getByTestId("pm-level")).toHaveTextContent("Lower exposure");
    expect(screen.getByTestId("pm-config")).toHaveTextContent("codex exec --sandbox read-only");
  });
});
