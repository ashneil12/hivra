/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { PwaNotificationsCard } from "../PwaNotificationsCard";

describe("PwaNotificationsCard", () => {
  const originalFetch = global.fetch;
  const originalNotification = (window as unknown as { Notification?: unknown }).Notification;
  const originalPushManager = (window as unknown as { PushManager?: unknown }).PushManager;
  const originalServiceWorker = Object.getOwnPropertyDescriptor(window.navigator, "serviceWorker");
  const originalStandalone = Object.getOwnPropertyDescriptor(window.navigator, "standalone");

  let uaSpy: jest.SpyInstance<string, []>;

  beforeEach(() => {
    uaSpy = jest.spyOn(window.navigator, "userAgent", "get");
    uaSpy.mockReturnValue("Mozilla/5.0 (Linux; Android 14) Chrome/140 Mobile Safari/537.36");
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: jest.fn().mockImplementation((q: string) => ({
        matches: q === "(display-mode: standalone)",
        media: q,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      })),
    });
    Object.defineProperty(window.navigator, "standalone", { configurable: true, value: true });
    Object.defineProperty(window, "PushManager", { configurable: true, value: function PushManager() {} });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalNotification !== undefined) {
      Object.defineProperty(window, "Notification", { configurable: true, value: originalNotification });
    }
    if (originalPushManager !== undefined) {
      Object.defineProperty(window, "PushManager", { configurable: true, value: originalPushManager });
    }
    if (originalServiceWorker) {
      Object.defineProperty(window.navigator, "serviceWorker", originalServiceWorker);
    }
    if (originalStandalone) {
      Object.defineProperty(window.navigator, "standalone", originalStandalone);
    }
    jest.restoreAllMocks();
  });

  it("guides iOS Safari users to Add to Home Screen first when not standalone", async () => {
    uaSpy.mockReturnValue("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1");
    Object.defineProperty(window.navigator, "standalone", { configurable: true, value: false });
    window.matchMedia = jest.fn().mockImplementation((q: string) => ({ matches: false, media: q }));

    render(<PwaNotificationsCard />);

    expect(await screen.findByText(/install app first/i)).toBeInTheDocument();
    expect(screen.getByText(/add to home screen/i)).toBeInTheDocument();
  });

  it("subscribes and sends a test notification when standalone and VAPID enabled", async () => {
    const mockSub = {
      endpoint: "https://web.push.apple.com/QTest1234567890",
      toJSON: () => ({
        endpoint: "https://web.push.apple.com/QTest1234567890",
        keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
      }),
      unsubscribe: jest.fn().mockResolvedValue(true),
    };

    const getSubscription = jest.fn().mockResolvedValue(null);
    const subscribe = jest.fn().mockResolvedValue(mockSub);
    Object.defineProperty(window.navigator, "serviceWorker", {
      configurable: true,
      value: { ready: Promise.resolve({ pushManager: { getSubscription, subscribe } }) },
    });
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: {
        permission: "default",
        requestPermission: jest.fn().mockResolvedValue("granted"),
      },
    });

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/pwa/push/config")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { enabled: true, vapidPublicKey: "B" + "A".repeat(86), subscribedCount: 0, endpoints: [] },
          }),
        } as unknown as Response;
      }
      if (url.includes("/api/pwa/push/subscribe")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: { registered: true } }),
        } as unknown as Response;
      }
      if (url.includes("/api/pwa/push/test")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: { attempted: 1, sent: 1, failed: 0 } }),
        } as unknown as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
    }) as typeof fetch;

    render(<PwaNotificationsCard />);

    const enableBtn = await screen.findByRole("button", { name: /enable notifications/i });
    fireEvent.click(enableBtn);

    const testBtn = await screen.findByRole("button", { name: /send test notification/i });
    fireEvent.click(testBtn);

    await waitFor(() => {
      expect(screen.getByText(/sent to 1 device/i)).toBeInTheDocument();
    });
  });

  it("shows honest unavailable status when server VAPID is not configured", async () => {
    Object.defineProperty(window.navigator, "serviceWorker", {
      configurable: true,
      value: { ready: Promise.resolve({ pushManager: { getSubscription: jest.fn() } }) },
    });
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: { permission: "default", requestPermission: jest.fn() },
    });
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: { enabled: false, vapidPublicKey: null } }),
    }) as unknown as Response) as typeof fetch;

    render(<PwaNotificationsCard />);

    expect(await screen.findByText(/vapid keys are not configured/i)).toBeInTheDocument();
  });
});
