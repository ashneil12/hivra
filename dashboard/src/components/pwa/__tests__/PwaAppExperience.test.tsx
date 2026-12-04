/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { PwaAppExperience } from "../PwaAppExperience";

type BeforeInstallPromptEventLike = Event & {
  prompt: jest.Mock<Promise<void>, []>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
};

describe("PwaAppExperience", () => {
  const originalFetch = global.fetch;
  const originalOnLine = Object.getOwnPropertyDescriptor(window.navigator, "onLine");
  const originalStandalone = Object.getOwnPropertyDescriptor(window.navigator, "standalone");
  const originalSetAppBadge = Object.getOwnPropertyDescriptor(window.navigator, "setAppBadge");
  const originalClearAppBadge = Object.getOwnPropertyDescriptor(window.navigator, "clearAppBadge");

  let uaSpy: jest.SpyInstance<string, []>;

  beforeEach(() => {
    window.localStorage.clear();
    document.body.innerHTML = "";
    uaSpy = jest.spyOn(window.navigator, "userAgent", "get");
    uaSpy.mockReturnValue(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    );
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: jest.fn().mockImplementation((q: string) => ({
        matches: false,
        media: q,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      })),
    });
    Object.defineProperty(window.navigator, "standalone", { configurable: true, value: false });
    Object.defineProperty(window.navigator, "onLine", { configurable: true, value: true });
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: { enabled: false, vapidPublicKey: null } }),
    }) as unknown as Response) as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalOnLine) Object.defineProperty(window.navigator, "onLine", originalOnLine);
    if (originalStandalone) Object.defineProperty(window.navigator, "standalone", originalStandalone);
    if (originalSetAppBadge) {
      Object.defineProperty(window.navigator, "setAppBadge", originalSetAppBadge);
    } else {
      delete (window.navigator as { setAppBadge?: unknown }).setAppBadge;
    }
    if (originalClearAppBadge) {
      Object.defineProperty(window.navigator, "clearAppBadge", originalClearAppBadge);
    } else {
      delete (window.navigator as { clearAppBadge?: unknown }).clearAppBadge;
    }
    jest.restoreAllMocks();
  });

  it("shows the mobile install nudge on iOS Safari and opens the 3-step guide sheet on tap", async () => {
    render(<PwaAppExperience attentionCount={0} />);

    expect(await screen.findByTestId("pwa-mobile-nudge")).toBeInTheDocument();
    expect(screen.getByText("Install Hivra app")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /install/i }));

    const dialog = await screen.findByRole("dialog", { name: "Install Hivra on iPhone" });
    expect(dialog).toHaveTextContent("Add to Home Screen");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Install Hivra on iPhone" })).not.toBeInTheDocument();
  });

  it("triggers native beforeinstallprompt on Android Chrome and falls back to Android sheet otherwise", async () => {
    uaSpy.mockReturnValue(
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36",
    );

    render(<PwaAppExperience attentionCount={0} />);
    expect(await screen.findByTestId("pwa-mobile-nudge")).toBeInTheDocument();

    // Without beforeinstallprompt, opens Android manual sheet
    fireEvent.click(screen.getByRole("button", { name: /install/i }));
    expect(await screen.findByRole("dialog", { name: "Install Hivra on Android" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close install instructions" }));

    // When native prompt arrives, clicking Install calls prompt()
    const prompt = jest.fn().mockResolvedValue(undefined);
    const event = new Event("beforeinstallprompt") as BeforeInstallPromptEventLike;
    event.prompt = prompt;
    event.userChoice = Promise.resolve({ outcome: "accepted", platform: "web" });
    event.preventDefault = jest.fn();

    await act(async () => {
      window.dispatchEvent(event);
    });

    fireEvent.click(screen.getByRole("button", { name: /install/i }));
    await waitFor(() => {
      expect(prompt).toHaveBeenCalledTimes(1);
    });
  });

  it("hides the nudge when suppressNudge is true or when the cookie consent banner is visible", async () => {
    const { rerender } = render(<PwaAppExperience attentionCount={0} suppressNudge />);
    expect(screen.queryByTestId("pwa-mobile-nudge")).not.toBeInTheDocument();

    const cookieEl = document.createElement("div");
    cookieEl.className = "hivra-cookie-consent";
    await act(async () => {
      document.body.appendChild(cookieEl);
    });

    rerender(<PwaAppExperience attentionCount={0} suppressNudge={false} />);
    await waitFor(() => {
      expect(screen.queryByTestId("pwa-mobile-nudge")).not.toBeInTheDocument();
    });

    await act(async () => {
      cookieEl.remove();
    });
    expect(await screen.findByTestId("pwa-mobile-nudge")).toBeInTheDocument();
  });

  it("persists 7-day dismiss cooldown in localStorage", async () => {
    render(<PwaAppExperience attentionCount={0} />);
    expect(await screen.findByTestId("pwa-mobile-nudge")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss banner" }));
    expect(screen.queryByTestId("pwa-mobile-nudge")).not.toBeInTheDocument();
    expect(Number(window.localStorage.getItem("hivra.pwa.nudge.dismissedUntil"))).toBeGreaterThan(
      Date.now(),
    );
  });

  it("syncs home-screen app badge with attentionCount and tracks offline/online transitions", async () => {
    const setAppBadge = jest.fn().mockResolvedValue(undefined);
    const clearAppBadge = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "setAppBadge", { configurable: true, value: setAppBadge });
    Object.defineProperty(window.navigator, "clearAppBadge", { configurable: true, value: clearAppBadge });

    const { rerender } = render(<PwaAppExperience attentionCount={3} suppressNudge />);
    expect(setAppBadge).toHaveBeenCalledWith(3);

    rerender(<PwaAppExperience attentionCount={0} suppressNudge />);
    expect(clearAppBadge).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(screen.getByText(/offline · reconnecting/i)).toBeInTheDocument();

    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(screen.getByText(/back online/i)).toBeInTheDocument();
  });
});
