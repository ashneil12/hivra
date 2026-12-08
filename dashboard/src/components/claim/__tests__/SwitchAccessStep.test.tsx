/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { SwitchAccessStep } from "../SwitchAccessStep";

const refresh = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

function mockFetchFailure() {
  global.fetch = jest.fn().mockRejectedValue(new TypeError("network")) as unknown as typeof fetch;
}

function mockFetch(status: number, body: unknown) {
  const fetchMock = jest.fn().mockResolvedValue({ ok: status < 400, status, json: async () => body });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe("SwitchAccessStep", () => {
  it("needs the confirmation before it can switch", () => {
    const fetchMock = mockFetch(200, { success: true });
    render(<SwitchAccessStep />);

    const button = screen.getByRole("button", { name: "Switch my access to $HIVRA" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText(/Switching can't be undone/)).toBeInTheDocument();
    expect(screen.getByText(/you don't need to switch\. Your \$HermesOS access continues/)).toBeInTheDocument();
  });

  it("posts the convert action and refreshes the page on success", async () => {
    const fetchMock = mockFetch(200, { success: true, data: { convertedAt: "2026-10-02T00:00:00.000Z" } });
    render(<SwitchAccessStep />);

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Switch my access to $HIVRA" }));

    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith("/api/billing/token-access", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "convert" }),
    });
  });

  it.each([{ tiers: [] }, { tiers: [{ tier: "pro" as const, amountRaw: "120000000000000000000", amountDisplay: "120" }] }])(
    "binds holder consent to the displayed tiers and requires fresh review after a change", async ({ tiers }) => {
      const fetchMock = mockFetch(409, { success: false, code: "tier_changed" });
      render(<SwitchAccessStep carryover={{ tiers }} />);
      const confirm = screen.getByRole("checkbox");
      const submit = screen.getByRole("button", { name: "Switch my access to $HIVRA" });
      fireEvent.click(confirm);
      fireEvent.click(submit);
      expect(await screen.findByRole("alert")).toHaveTextContent("Reload this page to review");
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
        action: "carry_over_holder", tiers: tiers.map(({ tier, amountRaw }) => ({ tier, amountRaw })),
      });
      expect(confirm).not.toBeChecked();
      expect(confirm).toBeDisabled();
      expect(submit).toBeDisabled();
      expect(screen.getByRole("button", { name: "Reload holder access" })).toBeVisible();
    },
  );

  it("shows the server's reason and does not refresh when the switch fails", async () => {
    mockFetch(503, {
      success: false,
      error: "The $HIVRA price is unavailable right now, so the switch can't lock your amounts. Try again in a few minutes.",
    });
    render(<SwitchAccessStep />);

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Switch my access to $HIVRA" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("The $HIVRA price is unavailable right now");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("refreshes instead of erroring when another tab already switched (409)", async () => {
    mockFetch(409, { success: false, code: "already_converted", error: "This account has already switched to $HIVRA." });
    render(<SwitchAccessStep />);

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Switch my access to $HIVRA" }));

    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the form open and explains an insufficient verified balance", async () => {
    mockFetch(409, { success: false, code: "insufficient_hivra", error: "Your verified wallet needs 120 $HIVRA." });
    render(<SwitchAccessStep carryover={{ tiers: [{ tier: "pro", amountRaw: "120000000000000000000", amountDisplay: "120" }] }} />);
    expect(screen.getByText(/your qualifying amount carries over 1:1/i)).toBeVisible();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Switch my access to $HIVRA" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Your verified wallet needs 120 $HIVRA.");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("treats a 200 with success:false as a failure", async () => {
    mockFetch(200, { success: false, error: "Nope." });
    render(<SwitchAccessStep />);

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Switch my access to $HIVRA" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Nope.");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("doesn't claim an outcome it can't know when the request fails in transit", async () => {
    mockFetchFailure();
    render(<SwitchAccessStep />);

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Switch my access to $HIVRA" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't confirm the switch. Reload this page to see whether it went through.");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("ignores rapid double-click on the irreversible switch button", async () => {
    let resolvePost!: (v: unknown) => void;
    const fetchMock = jest.fn(() => new Promise((resolve) => { resolvePost = resolve; }));
    global.fetch = fetchMock as unknown as typeof fetch;
    render(<SwitchAccessStep />);

    fireEvent.click(screen.getByRole("checkbox"));
    const btn = screen.getByRole("button", { name: "Switch my access to $HIVRA" });
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolvePost({ ok: true, status: 200, json: async () => ({ success: true }) });
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });
});
