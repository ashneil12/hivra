/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { act, fireEvent, render, screen } from "@testing-library/react";

import { hermesMotion } from "@/components/ui/motion";
import { ManageDangerZone } from "../manage/ManageDangerZone";

function mockReducedMotion(matches: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: jest.fn((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)" ? matches : false,
      media: query,
      onchange: null,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      addListener: jest.fn(),
      removeListener: jest.fn(),
      dispatchEvent: jest.fn(),
    })),
  });
}

function renderAndArm({
  armDelayMs = 600,
  onConfirm = jest.fn(),
}: {
  armDelayMs?: number;
  onConfirm?: jest.Mock;
} = {}) {
  render(
    <ManageDangerZone
      name="ATLAS"
      title="Destroy this computer"
      description="Removes this computer and its disk."
      busy={false}
      deleting={false}
      armDelayMs={armDelayMs}
      onConfirm={onConfirm}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Destroy" }));
  fireEvent.click(screen.getByRole("checkbox", { name: /I understand this is irreversible/ }));
  fireEvent.change(screen.getByRole("textbox", { name: "Type ATLAS to confirm" }), { target: { value: "ATLAS" } });
  return { onConfirm };
}

describe("ManageDangerZone", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockReducedMotion(false);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("places Cancel before Permanently destroy and enforces armDelayMs before triggering hitstop and onConfirm", () => {
    let now = 10_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const { onConfirm } = renderAndArm({ armDelayMs: 600 });

    const cancel = screen.getByRole("button", { name: "Cancel" });
    const confirm = screen.getByRole("button", { name: "Permanently destroy" });
    expect(cancel.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    now += 200;
    fireEvent.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(confirm).not.toHaveAttribute("data-hitstop");

    now += 450;
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveAttribute("data-hitstop", "true");

    act(() => {
      jest.advanceTimersByTime(hermesMotion.tactile.hitstopMs + 60);
    });
    expect(confirm).not.toHaveAttribute("data-hitstop");
  });

  it("bypasses tactile hitstop under prefers-reduced-motion while still confirming synchronously", () => {
    mockReducedMotion(true);
    const { onConfirm } = renderAndArm({ armDelayMs: 0 });
    const confirm = screen.getByRole("button", { name: "Permanently destroy" });

    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveAttribute("data-hitstop");
  });
});
