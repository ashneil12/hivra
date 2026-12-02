/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import WebhookDebuggerTool from "../WebhookDebuggerTool";

describe("WebhookDebuggerTool", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/tools/agent-webhook-debugger");
  });

  test("renders curl command and python local catcher by default", () => {
    render(<WebhookDebuggerTool />);
    expect(screen.getByTestId("wd-curl").textContent).toContain("/api/public/echo");
    expect(screen.getByTestId("wd-catcher").textContent).toContain("python3 -c");
  });

  test("switching runtime to node updates catcher script", () => {
    render(<WebhookDebuggerTool />);
    fireEvent.change(screen.getByLabelText("Local catcher language"), { target: { value: "node" } });
    expect(screen.getByTestId("wd-catcher").textContent).toContain("node -e");
  });
});
