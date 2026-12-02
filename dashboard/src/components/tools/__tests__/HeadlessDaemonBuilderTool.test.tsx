/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import HeadlessDaemonBuilderTool from "../HeadlessDaemonBuilderTool";

describe("HeadlessDaemonBuilderTool", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/tools/headless-agent-daemon-builder");
  });

  test("renders default claude-code systemd wrapper and schedule", () => {
    render(<HeadlessDaemonBuilderTool />);
    expect(screen.getByTestId("hd-wrapper").textContent).toContain("claude -p");
    expect(screen.getByTestId("hd-schedule").textContent).toContain("OnCalendar=*-*-* 03:00:00");
  });

  test("local workdir and prompt never leak into window.location.search", () => {
    render(<HeadlessDaemonBuilderTool />);
    fireEvent.change(screen.getByLabelText("Repository path (optional, local only)"), {
      target: { value: "/Users/ash/private-repo" },
    });
    fireEvent.change(screen.getByLabelText("Task prompt (optional, local only)"), {
      target: { value: "Audit secret-project" },
    });
    expect(screen.getByTestId("hd-wrapper").textContent).toContain("/Users/ash/private-repo");
    expect(window.location.search).not.toContain("private-repo");
    expect(window.location.search).not.toContain("secret-project");
  });

  test("hydrates URL query params on mount", () => {
    window.history.replaceState(
      null,
      "",
      "/tools/headless-agent-daemon-builder?agent=codex&scheduler=cron&cadence=hourly",
    );
    render(<HeadlessDaemonBuilderTool />);
    expect(screen.getByTestId("hd-wrapper").textContent).toContain("codex exec");
    expect(screen.getByTestId("hd-schedule").textContent).toContain("0 * * * *");
  });
});
