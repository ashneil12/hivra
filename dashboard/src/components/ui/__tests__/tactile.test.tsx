/** @jest-environment jsdom */
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import {
  useGraceCommit,
  useHitstopPress,
  useHoverGrace,
  useImpactFrame,
} from "../tactile";

function HoverGraceHarness({ openDelayMs = 0, closeDelayMs = 140 }: { openDelayMs?: number; closeDelayMs?: number }) {
  const { open, enter, leave } = useHoverGrace({ openDelayMs, closeDelayMs });
  return (
    <div>
      <button type="button" onMouseEnter={() => enter()} onMouseLeave={leave}>
        Trigger
      </button>
      {open && <div role="tooltip">Grace content</div>}
    </div>
  );
}

function HitstopAndImpactHarness({ reduceMotion = false }: { reduceMotion?: boolean }) {
  const hitstop = useHitstopPress(reduceMotion);
  const impact = useImpactFrame("ok", reduceMotion);
  return (
    <div>
      <button
        type="button"
        data-testid="hitstop-btn"
        data-active={String(hitstop.active)}
        className={hitstop.className}
        onClick={hitstop.trigger}
      >
        Commit
      </button>
      <button
        type="button"
        data-testid="impact-btn"
        data-active={String(impact.active)}
        className={impact.className}
        onClick={impact.trigger}
      >
        Complete
      </button>
    </div>
  );
}

function GraceCommitHarness({
  onCommit,
  delayMs = 2500,
  flushOnUnmount,
}: {
  onCommit: (id: string) => void;
  delayMs?: number;
  flushOnUnmount?: boolean;
}) {
  const { pending, schedule, cancel, commitNow } = useGraceCommit<string>({ delayMs, onCommit, flushOnUnmount });
  return (
    <div>
      <button type="button" onClick={() => schedule("skill-alpha")}>
        Remove
      </button>
      {pending && (
        <div role="status">
          <span>Removing {pending}</span>
          <button type="button" onClick={cancel}>
            Undo
          </button>
          <button type="button" onClick={commitNow}>
            Remove now
          </button>
        </div>
      )}
    </div>
  );
}

describe("tactile UI primitives", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("holds popover open during coyote-time exit grace and cancels close on re-entry", () => {
    render(<HoverGraceHarness closeDelayMs={140} />);
    const trigger = screen.getByRole("button", { name: "Trigger" });

    fireEvent.mouseEnter(trigger);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();

    fireEvent.mouseLeave(trigger);
    act(() => {
      jest.advanceTimersByTime(100);
    });
    expect(screen.getByRole("tooltip")).toBeInTheDocument();

    fireEvent.mouseEnter(trigger);
    act(() => {
      jest.advanceTimersByTime(200);
    });
    expect(screen.getByRole("tooltip")).toBeInTheDocument();

    fireEvent.mouseLeave(trigger);
    act(() => {
      jest.advanceTimersByTime(140);
    });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("triggers hitstop press-lock and impact frame and settles automatically, skipping under reduced motion", () => {
    const { rerender } = render(<HitstopAndImpactHarness reduceMotion={false} />);
    const hitstopBtn = screen.getByTestId("hitstop-btn");
    const impactBtn = screen.getByTestId("impact-btn");

    fireEvent.click(hitstopBtn);
    expect(hitstopBtn).toHaveAttribute("data-active", "true");
    act(() => {
      jest.advanceTimersByTime(120);
    });
    expect(hitstopBtn).toHaveAttribute("data-active", "false");

    fireEvent.click(impactBtn);
    expect(impactBtn).toHaveAttribute("data-active", "true");
    act(() => {
      jest.advanceTimersByTime(260);
    });
    expect(impactBtn).toHaveAttribute("data-active", "false");

    rerender(<HitstopAndImpactHarness reduceMotion={true} />);
    fireEvent.click(hitstopBtn);
    fireEvent.click(impactBtn);
    expect(hitstopBtn).toHaveAttribute("data-active", "false");
    expect(impactBtn).toHaveAttribute("data-active", "false");
  });

  it("lets the user undo a destructive commit during coyote grace, commits on expiry, and flushes on unmount", () => {
    const onCommit = jest.fn();
    const { unmount } = render(<GraceCommitHarness onCommit={onCommit} delayMs={2500} />);

    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(screen.getByRole("status")).toHaveTextContent("Removing skill-alpha");
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    act(() => {
      jest.advanceTimersByTime(3000);
    });
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    act(() => {
      jest.advanceTimersByTime(2500);
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith("skill-alpha");

    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    unmount();
    expect(onCommit).toHaveBeenCalledTimes(2);
  });

  it("cancels a pending commit on unmount when flushOnUnmount is false", () => {
    const onCommit = jest.fn();
    const { unmount } = render(
      <GraceCommitHarness onCommit={onCommit} delayMs={2500} flushOnUnmount={false} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(screen.getByRole("status")).toHaveTextContent("Removing skill-alpha");
    expect(onCommit).not.toHaveBeenCalled();

    unmount();
    act(() => {
      jest.advanceTimersByTime(3000);
    });
    expect(onCommit).not.toHaveBeenCalled();
  });
});
