/** @jest-environment jsdom */
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";

import { ContextMeter } from "../ContextMeter";

describe("ContextMeter", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("keeps the popover open during coyote-time exit grace and while hovering the popover", () => {
    render(<ContextMeter usage={{ used: 50_000, window: 200_000 }} />);
    const meter = screen.getByRole("img", { name: /25% context used/ });

    fireEvent.mouseEnter(meter);
    expect(screen.getByText("25% context used")).toBeInTheDocument();

    fireEvent.mouseLeave(meter);
    act(() => { jest.advanceTimersByTime(100); });
    expect(screen.getByText("25% context used")).toBeInTheDocument();

    const tip = screen.getByText("25% context used").parentElement!;
    fireEvent.mouseEnter(tip);
    act(() => { jest.advanceTimersByTime(250); });
    expect(screen.getByText("25% context used")).toBeInTheDocument();

    fireEvent.mouseLeave(tip);
    act(() => { jest.advanceTimersByTime(139); });
    expect(screen.getByText("25% context used")).toBeInTheDocument();

    act(() => { jest.advanceTimersByTime(1); });
    expect(screen.queryByText("25% context used")).not.toBeInTheDocument();
  });

  it("opens immediately on focus and closes immediately on blur", () => {
    render(<ContextMeter usage={{ used: 50_000, window: 200_000 }} />);
    const meter = screen.getByRole("img", { name: /25% context used/ });

    fireEvent.focus(meter);
    expect(screen.getByText("25% context used")).toBeInTheDocument();

    fireEvent.blur(meter);
    expect(screen.queryByText("25% context used")).not.toBeInTheDocument();
  });
});
