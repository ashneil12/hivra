/** @jest-environment jsdom */
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";

import { ToolDiffPreview } from "../ToolDiffPreview";
import type { DiffPreview } from "../toolInput";

const PREVIEW: DiffPreview = {
  path: "/src/example.ts",
  added: 1,
  removed: 1,
  contentOnly: false,
  truncated: false,
  lines: [
    { kind: "remove", text: "const oldVal = 1;" },
    { kind: "add", text: "const newVal = 2;" },
  ],
};

describe("ToolDiffPreview", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("preserves 300ms hover open delay, 180ms coyote close grace, and popover hover keep-alive", () => {
    render(<ToolDiffPreview preview={PREVIEW} />);
    const trigger = screen.getByRole("button", { name: "Preview changes: example.ts" });

    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    act(() => { jest.advanceTimersByTime(299); });
    expect(screen.queryByRole("dialog", { name: "Change preview: example.ts" })).not.toBeInTheDocument();

    act(() => { jest.advanceTimersByTime(1); });
    const dialog = screen.getByRole("dialog", { name: "Change preview: example.ts" });
    expect(dialog).toBeInTheDocument();

    fireEvent.pointerLeave(trigger);
    act(() => { jest.advanceTimersByTime(120); });
    expect(screen.getByRole("dialog", { name: "Change preview: example.ts" })).toBeInTheDocument();

    fireEvent.pointerEnter(dialog);
    act(() => { jest.advanceTimersByTime(300); });
    expect(screen.getByRole("dialog", { name: "Change preview: example.ts" })).toBeInTheDocument();

    fireEvent.pointerLeave(dialog);
    act(() => { jest.advanceTimersByTime(180); });
    expect(screen.queryByRole("dialog", { name: "Change preview: example.ts" })).not.toBeInTheDocument();
  });

  it("toggles immediately on click and dismisses immediately on Escape", () => {
    render(<ToolDiffPreview preview={PREVIEW} />);
    const trigger = screen.getByRole("button", { name: "Preview changes: example.ts" });

    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Change preview: example.ts" })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Change preview: example.ts" })).not.toBeInTheDocument();
  });
});
