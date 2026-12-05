/** @jest-environment jsdom */
import { pollWhenVisible } from "../poll-when-visible";

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
}

describe("pollWhenVisible", () => {
  afterEach(() => {
    setDocumentHidden(false);
  });

  it("runs the callback when the tab is visible and skips it while hidden", () => {
    const fn = jest.fn(() => "ok");
    const wrapped = pollWhenVisible(fn);

    setDocumentHidden(false);
    expect(wrapped()).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);

    setDocumentHidden(true);
    expect(wrapped()).toBeUndefined();
    expect(fn).toHaveBeenCalledTimes(1);

    setDocumentHidden(false);
    expect(wrapped()).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("skips overlapping ticks while an async poll is still in flight and resumes after settlement", async () => {
    let resolveFirst!: () => void;
    let calls = 0;
    const fn = jest.fn(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise<void>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve();
    });

    const wrapped = pollWhenVisible(fn);

    const first = wrapped();
    expect(first).toBeInstanceOf(Promise);
    expect(fn).toHaveBeenCalledTimes(1);

    // Second tick while first is still pending must be skipped.
    expect(wrapped()).toBeUndefined();
    expect(fn).toHaveBeenCalledTimes(1);

    resolveFirst();
    await first;
    // Allow internal release handler microtask to flush.
    await Promise.resolve();

    const second = wrapped();
    expect(second).toBeInstanceOf(Promise);
    expect(fn).toHaveBeenCalledTimes(2);
    await second;
  });

  it("releases the in-flight guard when an async poll rejects", async () => {
    let attempt = 0;
    const fn = jest.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("transient network error");
      return "recovered";
    });

    const wrapped = pollWhenVisible(fn);

    await expect(wrapped()).rejects.toThrow("transient network error");
    await Promise.resolve();

    await expect(wrapped()).resolves.toBe("recovered");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("does not wedge the in-flight guard if a synchronous callback throws", () => {
    let shouldThrow = true;
    const fn = jest.fn(() => {
      if (shouldThrow) throw new Error("sync boom");
      return 42;
    });

    const wrapped = pollWhenVisible(fn);

    expect(() => wrapped()).toThrow("sync boom");
    shouldThrow = false;
    expect(wrapped()).toBe(42);
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
