/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import React, { useRef, useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";

import { WorkspaceModalLayerProvider } from "@/components/workspace/WorkspaceModalLayerContext";
import {
  useHideMobileBottomNavWhileOpen,
  useMobileRailAutoCollapse,
  useSwipeGesture,
  useTranscriptAutoScroll,
} from "../useLiteAgentMobile";

function mockMatchMedia(matchesByQuery: Record<string, boolean>) {
  const listeners = new Map<string, Set<(e: MediaQueryListEvent) => void>>();
  const original = window.matchMedia;

  const setMatches = (query: string, matches: boolean) => {
    matchesByQuery[query] = matches;
    const set = listeners.get(query);
    if (!set) return;
    for (const cb of set) {
      cb({ matches, media: query } as MediaQueryListEvent);
    }
  };

  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: Boolean(matchesByQuery[query]),
      media: query,
      onchange: null,
      addEventListener: (_type: string, cb: (e: MediaQueryListEvent) => void) => {
        if (!listeners.has(query)) listeners.set(query, new Set());
        listeners.get(query)!.add(cb);
      },
      removeEventListener: (_type: string, cb: (e: MediaQueryListEvent) => void) => {
        listeners.get(query)?.delete(cb);
      },
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    }),
  });

  return {
    setMatches,
    restore: () => {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: original,
      });
    },
  };
}

describe("useLiteAgentMobile", () => {
  it("activates WorkspaceModalLayer only on mobile viewports so desktop sidebar stays visible", () => {
    const mm = mockMatchMedia({ "(max-width: 767px)": false });
    const onActiveChange = jest.fn();

    function Harness({ open }: { open: boolean }) {
      useHideMobileBottomNavWhileOpen(open);
      return <div>ok</div>;
    }

    try {
      const { rerender } = render(
        <WorkspaceModalLayerProvider onActiveChange={onActiveChange}>
          <Harness open={true} />
        </WorkspaceModalLayerProvider>,
      );
      expect(onActiveChange).toHaveBeenLastCalledWith(false);

      act(() => {
        mm.setMatches("(max-width: 767px)", true);
      });
      expect(onActiveChange).toHaveBeenLastCalledWith(true);

      rerender(
        <WorkspaceModalLayerProvider onActiveChange={onActiveChange}>
          <Harness open={false} />
        </WorkspaceModalLayerProvider>,
      );
      expect(onActiveChange).toHaveBeenLastCalledWith(false);
    } finally {
      mm.restore();
    }
  });

  it("auto-collapses the rail when the viewport crosses into <= 900px", () => {
    const mm = mockMatchMedia({ "(max-width: 900px)": false });
    const onCollapse = jest.fn();

    function Harness() {
      const overlay = useMobileRailAutoCollapse(onCollapse);
      return <div data-testid="overlay">{String(overlay)}</div>;
    }

    try {
      render(<Harness />);
      expect(screen.getByTestId("overlay")).toHaveTextContent("false");
      expect(onCollapse).not.toHaveBeenCalled();

      act(() => {
        mm.setMatches("(max-width: 900px)", true);
      });
      expect(screen.getByTestId("overlay")).toHaveTextContent("true");
      expect(onCollapse).toHaveBeenCalledTimes(1);
    } finally {
      mm.restore();
    }
  });

  it("preserves pinned state through smooth programmatic scrolls and updates Jump button on height growth", () => {
    const mm = mockMatchMedia({});
    const resizeCallbacks: Array<() => void> = [];
    const origResizeObserver = globalThis.ResizeObserver;
    class MockResizeObserver {
      private cb: () => void;
      constructor(cb: ResizeObserverCallback) {
        this.cb = () => cb([], this as unknown as ResizeObserver);
        resizeCallbacks.push(this.cb);
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;

    function Harness() {
      const composerRef = useRef<HTMLTextAreaElement>(null);
      const {
        setTranscriptNode,
        setThreadNode,
        showJumpToBottom,
        handleTranscriptScroll,
        handleUserScrollIntent,
        scrollToEnd,
      } = useTranscriptAutoScroll(composerRef);
      return (
        <div>
          <div
            ref={setTranscriptNode}
            data-testid="transcript"
            onScroll={handleTranscriptScroll}
            onTouchStart={handleUserScrollIntent}
          >
            <div ref={setThreadNode} data-testid="thread" />
          </div>
          <button type="button" onClick={() => scrollToEnd()}>
            Auto scroll
          </button>
          {showJumpToBottom && (
            <button type="button" onClick={() => scrollToEnd({ force: true })}>
              Jump to latest
            </button>
          )}
          <textarea ref={composerRef} />
        </div>
      );
    }

    try {
      render(<Harness />);
      const transcript = screen.getByTestId("transcript");
      const scrollToMock = jest.fn();
      transcript.scrollTo = scrollToMock;

      let scrollHeight = 1200;
      let scrollTop = 550;
      Object.defineProperty(transcript, "scrollHeight", {
        configurable: true,
        get: () => scrollHeight,
      });
      Object.defineProperty(transcript, "clientHeight", { configurable: true, value: 500 });
      Object.defineProperty(transcript, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: (v: number) => {
          scrollTop = v;
        },
      });

      fireEvent.scroll(transcript);
      expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();

      scrollHeight = 1600;
      act(() => {
        for (const cb of resizeCallbacks) cb();
      });
      expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();

      scrollToMock.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Auto scroll" }));
      expect(scrollToMock).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }));
      expect(scrollToMock).toHaveBeenCalledWith({ top: 1600, behavior: "smooth" });
      expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();

      fireEvent.scroll(transcript);
      expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();

      fireEvent.touchStart(transcript);
      fireEvent.scroll(transcript);
      expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
    } finally {
      (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = origResizeObserver;
      mm.restore();
    }
  });

  it("triggers container-relative edge swipes and ignores inputs, tables, and vertical drags", () => {
    const onOpen = jest.fn();

    function Harness() {
      const [enabled] = useState(true);
      const swipe = useSwipeGesture({
        enabled,
        direction: "right",
        edgeMaxX: 44,
        minDistance: 50,
        onTrigger: onOpen,
      });
      return (
        <div data-testid="stage" {...swipe}>
          <input data-testid="field" />
          <table>
            <tbody>
              <tr>
                <td data-testid="cell">data</td>
              </tr>
            </tbody>
          </table>
        </div>
      );
    }

    render(<Harness />);
    const stage = screen.getByTestId("stage");
    const field = screen.getByTestId("field");
    const cell = screen.getByTestId("cell");

    stage.getBoundingClientRect = () =>
      ({ left: 72, top: 0, right: 800, bottom: 800, width: 728, height: 800, x: 72, y: 0, toJSON: () => ({}) });

    fireEvent.touchStart(stage, { touches: [{ clientX: 160, clientY: 120 }] });
    fireEvent.touchEnd(stage, { changedTouches: [{ clientX: 260, clientY: 125 }] });
    expect(onOpen).not.toHaveBeenCalled();

    fireEvent.touchStart(field, { touches: [{ clientX: 80, clientY: 120 }] });
    fireEvent.touchEnd(field, { changedTouches: [{ clientX: 200, clientY: 120 }] });
    expect(onOpen).not.toHaveBeenCalled();

    fireEvent.touchStart(cell, { touches: [{ clientX: 80, clientY: 120 }] });
    fireEvent.touchEnd(cell, { changedTouches: [{ clientX: 200, clientY: 120 }] });
    expect(onOpen).not.toHaveBeenCalled();

    fireEvent.touchStart(stage, { touches: [{ clientX: 84, clientY: 100 }] });
    fireEvent.touchMove(stage, { touches: [{ clientX: 90, clientY: 140 }] });
    fireEvent.touchEnd(stage, { changedTouches: [{ clientX: 180, clientY: 142 }] });
    expect(onOpen).not.toHaveBeenCalled();

    fireEvent.touchStart(stage, { touches: [{ clientX: 88, clientY: 120 }] });
    fireEvent.touchEnd(stage, { changedTouches: [{ clientX: 180, clientY: 126 }] });
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
