/** @jest-environment jsdom */
import React, { useRef } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";

import { PromptOutline } from "../PromptOutline";
import type { ChatMessage } from "../types";

const MESSAGES: ChatMessage[] = [
  { role: "user", text: "First prompt question", tools: [] },
  { role: "assistant", text: "First reply answer", tools: [] },
  { role: "user", text: "Second prompt question", tools: [] },
  { role: "assistant", text: "Second reply answer", tools: [] },
];

function Harness() {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <div>
      <div ref={scrollRef} />
      <PromptOutline messages={MESSAGES} scrollRef={scrollRef} />
    </div>
  );
}

describe("PromptOutline", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("holds the preview open during coyote-time exit grace, cancels on re-entry or popover hover, and closes immediately on Escape", () => {
    render(<Harness />);
    const rail = screen.getByRole("toolbar", { name: "Prompts" });
    const firstBar = screen.getByRole("button", { name: "Prompt: First prompt question" });

    fireEvent.mouseEnter(rail);
    fireEvent.mouseEnter(firstBar);
    expect(screen.queryByLabelText("Prompt preview")).not.toBeInTheDocument();

    act(() => { jest.advanceTimersByTime(25); });
    const preview = screen.getByLabelText("Prompt preview");
    expect(preview).toHaveTextContent("First prompt question");

    fireEvent.mouseLeave(rail);
    act(() => { jest.advanceTimersByTime(100); });
    expect(screen.getByLabelText("Prompt preview")).toBeInTheDocument();

    fireEvent.mouseEnter(preview);
    act(() => { jest.advanceTimersByTime(200); });
    expect(screen.getByLabelText("Prompt preview")).toBeInTheDocument();

    fireEvent.mouseLeave(preview);
    act(() => { jest.advanceTimersByTime(100); });
    expect(screen.getByLabelText("Prompt preview")).toBeInTheDocument();

    fireEvent.mouseEnter(rail);
    act(() => { jest.advanceTimersByTime(200); });
    expect(screen.getByLabelText("Prompt preview")).toBeInTheDocument();

    fireEvent.mouseLeave(rail);
    act(() => { jest.advanceTimersByTime(140); });
    expect(screen.queryByLabelText("Prompt preview")).not.toBeInTheDocument();

    fireEvent.mouseEnter(rail);
    fireEvent.mouseEnter(firstBar);
    act(() => { jest.advanceTimersByTime(25); });
    expect(screen.getByLabelText("Prompt preview")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByLabelText("Prompt preview")).not.toBeInTheDocument();
  });

  it("closes immediately on blur when pointer is outside the rail", () => {
    render(<Harness />);
    const rail = screen.getByRole("toolbar", { name: "Prompts" });
    const firstBar = screen.getByRole("button", { name: "Prompt: First prompt question" });

    fireEvent.mouseEnter(rail);
    fireEvent.mouseEnter(firstBar);
    act(() => { jest.advanceTimersByTime(25); });
    expect(screen.getByLabelText("Prompt preview")).toBeInTheDocument();

    fireEvent.mouseLeave(rail);
    fireEvent.blur(rail, { relatedTarget: document.body });
    expect(screen.queryByLabelText("Prompt preview")).not.toBeInTheDocument();
  });
});
