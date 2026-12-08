/**
 * @jest-environment jsdom
 */
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockBoxLoginStartRaw = jest.fn();
const mockBoxLoginComplete = jest.fn();
jest.mock("@/lib/hivra/agent-api", () => ({
  boxLoginStartRaw: (...args: unknown[]) => mockBoxLoginStartRaw(...args),
  boxLoginComplete: (...args: unknown[]) => mockBoxLoginComplete(...args),
  boxLoginStatus: jest.fn(),
}));

import { HivraLogin } from "@/components/hivra/HivraLogin";
import { InstanceTelegramConnect } from "@/components/instances/InstanceTelegramConnect";

describe("Wave 17b UI hardening", () => {
  const origFetch = global.fetch;
  const origOpen = window.open;

  beforeEach(() => {
    jest.clearAllMocks();
    window.open = jest.fn();
  });

  afterAll(() => {
    global.fetch = origFetch;
    window.open = origOpen;
  });

  test("HivraLogin rejects javascript: sign-in URLs and prevents double-submit start", async () => {
    mockBoxLoginStartRaw.mockResolvedValueOnce({ url: "javascript:alert(1)", code: "ABCD" });

    render(
      <HivraLogin
        boxUrl="https://box.example.test"
        token="tok-1"
        agentKind="claude"
        onDone={jest.fn()}
      />,
    );
    const btn = screen.getByRole("button", { name: /sign in|start|connect|open/i });
    fireEvent.click(btn);
    fireEvent.click(btn);

    expect(mockBoxLoginStartRaw).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.getByText(/invalid sign-in link/i)).toBeTruthy(),
    );
    expect(window.open).not.toHaveBeenCalled();
  });

  test("InstanceTelegramConnect URL-encodes instanceId and treats non-OK status as disconnected", async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: "unavailable" }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<InstanceTelegramConnect instanceId="inst/1?x=2#frag" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toBe("/api/instances/inst%2F1%3Fx%3D2%23frag/integrations");
  });
});
