jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());

import { pollPublicHealthz, waitForWakeReadiness, WARM_DASHBOARD_APP_POST_HEALTHZ_GRACE_MS } from "../agent-wake";

const HOSTNAME = "paid-fixture.hermesos.cloud";
const TOKEN = "a".repeat(64);
const ROW: Record<string, unknown> = {
  id: "00000000-0000-4000-8000-00000000bb01",
  cf_hostname: HOSTNAME,
  chat_url: `https://${HOSTNAME}`,
  api_token: TOKEN,
};

describe("waitForWakeReadiness", () => {
  it("overlaps /healthz and public chat gateway on host-ingress wakes and short-circuits when chat gateway succeeds first", async () => {
    const controller = new AbortController();
    let healthAborted = false;
    let observedFastStart: boolean | undefined;
    let observedPollMs: number | undefined;

    const pollHealthzImpl = jest.fn(async (_host, opts) => {
      observedFastStart = opts?.fastStart;
      return new Promise<{ up: boolean; ms: number; attempts: number }>((resolve) => {
        opts?.signal?.addEventListener("abort", () => {
          healthAborted = true;
          resolve({ up: false, ms: 10, attempts: 1 });
        }, { once: true });
      });
    });

    const waitChatGatewayImpl = jest.fn(async (_agent, _deadline, _signal, opts) => {
      observedPollMs = opts?.pollMs;
      return true;
    });

    const result = await waitForWakeReadiness({
      row: ROW,
      hostIngress: true,
      coldStarted: false,
      budgetMs: 30_000,
      chatGateway: {
        signal: controller.signal,
        deadlineMs: Date.now() + 10_000,
        expected: { chat_url: ROW.chat_url, cf_hostname: HOSTNAME, api_token: TOKEN },
      },
      pollHealthzImpl,
      waitChatGatewayImpl,
    });

    expect(observedFastStart).toBe(true);
    expect(observedPollMs).toBe(150);
    expect(healthAborted).toBe(true);
    expect(result).toMatchObject({
      health: { up: true },
      chatGatewayOverlapped: true,
      chatGatewayReady: true,
      healthShortCircuitedByChatGateway: true,
    });
  });

  it("completes cleanly when /healthz finishes first and overlapped chat gateway finishes shortly after", async () => {
    const controller = new AbortController();
    let resolveChat!: (v: boolean) => void;

    const pollHealthzImpl = jest.fn(async () => ({ up: true, ms: 80, attempts: 1 }));
    const waitChatGatewayImpl = jest.fn(
      () => new Promise<boolean>((resolve) => {
        resolveChat = resolve;
      }),
    );

    const pending = waitForWakeReadiness({
      row: ROW,
      hostIngress: true,
      coldStarted: false,
      budgetMs: 30_000,
      chatGateway: {
        signal: controller.signal,
        deadlineMs: Date.now() + 10_000,
      },
      pollHealthzImpl,
      waitChatGatewayImpl,
    });

    await Promise.resolve();
    resolveChat(true);
    const result = await pending;

    expect(result).toMatchObject({
      health: { up: true, ms: 80, attempts: 1 },
      chatGatewayOverlapped: true,
      chatGatewayReady: true,
    });
    expect(result.healthShortCircuitedByChatGateway).toBeUndefined();
  });

  it("never fails the physical wake when the caller aborts or chat gateway returns false", async () => {
    const controller = new AbortController();
    let resolveHealth!: (v: { up: boolean; ms: number; attempts: number }) => void;

    const pollHealthzImpl = jest.fn(
      () => new Promise<{ up: boolean; ms: number; attempts: number }>((resolve) => {
        resolveHealth = resolve;
      }),
    );
    const waitChatGatewayImpl = jest.fn(async (_agent, _deadline, signal) => {
      return new Promise<boolean>((resolve) => {
        signal.addEventListener("abort", () => resolve(false), { once: true });
      });
    });

    const pending = waitForWakeReadiness({
      row: ROW,
      hostIngress: true,
      coldStarted: false,
      budgetMs: 30_000,
      chatGateway: {
        signal: controller.signal,
        deadlineMs: Date.now() + 10_000,
      },
      pollHealthzImpl,
      waitChatGatewayImpl,
    });

    controller.abort();
    await Promise.resolve();
    resolveHealth({ up: true, ms: 200, attempts: 2 });

    const result = await pending;
    expect(result).toMatchObject({
      health: { up: true, ms: 200, attempts: 2 },
      chatGatewayOverlapped: true,
      chatGatewayReady: false,
    });
  });

  it("aborts the overlapped chat probe when /healthz times out", async () => {
    const controller = new AbortController();
    let chatAborted = false;

    const pollHealthzImpl = jest.fn(async () => ({ up: false, ms: 30_000, attempts: 20 }));
    const waitChatGatewayImpl = jest.fn(async (_agent, _deadline, signal) => {
      return new Promise<boolean>((resolve) => {
        signal.addEventListener("abort", () => {
          chatAborted = true;
          resolve(false);
        }, { once: true });
      });
    });

    const result = await waitForWakeReadiness({
      row: ROW,
      hostIngress: true,
      coldStarted: false,
      budgetMs: 30_000,
      chatGateway: {
        signal: controller.signal,
        deadlineMs: Date.now() + 30_000,
      },
      pollHealthzImpl,
      waitChatGatewayImpl,
    });

    expect(chatAborted).toBe(true);
    expect(result).toMatchObject({
      health: { up: false, ms: 30_000, attempts: 20 },
      chatGatewayOverlapped: true,
      chatGatewayReady: false,
    });
  });

  it("skips chat overlap for guest-ingress wakes, cold starts, or mismatched expected coordinates", async () => {
    const controller = new AbortController();
    const pollHealthzImpl = jest.fn(async () => ({ up: true, ms: 100, attempts: 1 }));
    const waitChatGatewayImpl = jest.fn(async () => true);

    const guestResult = await waitForWakeReadiness({
      row: ROW,
      hostIngress: false,
      coldStarted: false,
      budgetMs: 30_000,
      chatGateway: { signal: controller.signal, deadlineMs: Date.now() + 10_000 },
      pollHealthzImpl,
      waitChatGatewayImpl,
    });
    expect(guestResult).toMatchObject({ health: { up: true }, chatGatewayOverlapped: false, chatGatewayReady: false });

    const coldResult = await waitForWakeReadiness({
      row: ROW,
      hostIngress: true,
      coldStarted: true,
      budgetMs: 120_000,
      chatGateway: { signal: controller.signal, deadlineMs: Date.now() + 10_000 },
      pollHealthzImpl,
      waitChatGatewayImpl,
    });
    expect(coldResult).toMatchObject({ health: { up: true }, chatGatewayOverlapped: false, chatGatewayReady: false });

    const mismatchResult = await waitForWakeReadiness({
      row: ROW,
      hostIngress: true,
      coldStarted: false,
      budgetMs: 30_000,
      chatGateway: {
        signal: controller.signal,
        deadlineMs: Date.now() + 10_000,
        expected: { chat_url: ROW.chat_url, cf_hostname: HOSTNAME, api_token: "b".repeat(64) },
      },
      pollHealthzImpl,
      waitChatGatewayImpl,
    });
    expect(mismatchResult).toMatchObject({ health: { up: true }, chatGatewayOverlapped: false, chatGatewayReady: false });
    expect(waitChatGatewayImpl).not.toHaveBeenCalled();
  });
});

describe("pollPublicHealthz cancellation", () => {
  it("stops immediately during retry backoff when aborted via signal", async () => {
    jest.useFakeTimers();
    try {
      const controller = new AbortController();
      const fetchImpl = jest.fn(async () => new Response(null, { status: 502 }));
      const pending = pollPublicHealthz(HOSTNAME, {
        budgetMs: 30_000,
        intervalMs: 1_000,
        signal: controller.signal,
        fetchImpl,
      });

      await jest.advanceTimersByTimeAsync(0);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      controller.abort();
      await expect(pending).resolves.toMatchObject({ up: false, attempts: 1 });
    } finally {
      jest.useRealTimers();
    }
  });

  it("overlaps dashboard app readiness and short-circuits /healthz when the app answers first", async () => {
    let healthAborted = false;
    const pollHealthzImpl = jest.fn(async (_host, opts) => new Promise<{ up: boolean; ms: number; attempts: number }>((resolve) => {
      opts?.signal?.addEventListener("abort", () => {
        healthAborted = true;
        resolve({ up: false, ms: 10, attempts: 1 });
      }, { once: true });
    }));
    const waitDashboardAppImpl = jest.fn(async () => ({ ok: true, ms: 90, attempts: 1 }));

    const result = await waitForWakeReadiness({
      row: { ...ROW, type: "openbot" },
      hostIngress: true,
      coldStarted: false,
      budgetMs: 30_000,
      pollHealthzImpl,
      waitDashboardAppImpl,
    });

    expect(healthAborted).toBe(true);
    expect(result).toMatchObject({
      health: { up: true, ms: 90, attempts: 1 },
      appChecked: true,
      appReady: true,
      appMs: 90,
      healthShortCircuitedByApp: true,
    });
  });

  it("waits for a booting dashboard app after /healthz answers 200 before resolving wake readiness", async () => {
    let resolveApp!: (v: { ok: boolean; ms: number; attempts: number }) => void;
    const pollHealthzImpl = jest.fn(async () => ({ up: true, ms: 60, attempts: 1 }));
    const waitDashboardAppImpl = jest.fn(() => new Promise<{ ok: boolean; ms: number; attempts: number }>((resolve) => {
      resolveApp = resolve;
    }));

    let settled = false;
    const pending = waitForWakeReadiness({
      row: { ...ROW, type: "github-app" },
      hostIngress: false,
      coldStarted: false,
      budgetMs: 30_000,
      pollHealthzImpl,
      waitDashboardAppImpl,
    }).then((r) => { settled = true; return r; });

    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveApp({ ok: true, ms: 4_200, attempts: 6 });
    const result = await pending;
    expect(result).toMatchObject({
      health: { up: true, ms: 60, attempts: 1 },
      appChecked: true,
      appReady: true,
      appMs: 4_200,
    });
  });

  it("fails open to awake with appReady=false if /healthz is up when the bounded app budget expires", async () => {
    const pollHealthzImpl = jest.fn(async () => ({ up: true, ms: 50, attempts: 1 }));
    const waitDashboardAppImpl = jest.fn(async () => ({
      ok: false, ms: 45_000, attempts: 45, lastFailureCode: "app_starting" as const,
    }));

    const result = await waitForWakeReadiness({
      row: { ...ROW, type: "openclaw" },
      hostIngress: true,
      coldStarted: false,
      budgetMs: 30_000,
      pollHealthzImpl,
      waitDashboardAppImpl,
    });

    expect(result).toMatchObject({
      health: { up: true, ms: 50, attempts: 1 },
      appChecked: true,
      appReady: false,
      appMs: 45_000,
    });
  });

  it("aborts the dashboard app readiness probe when /healthz times out", async () => {
    let appAborted = false;
    const pollHealthzImpl = jest.fn(async () => ({ up: false, ms: 30_000, attempts: 20 }));
    const waitDashboardAppImpl = jest.fn(async ({ signal }) => new Promise<{ ok: boolean; ms: number; attempts: number }>((resolve) => {
      signal?.addEventListener("abort", () => {
        appAborted = true;
        resolve({ ok: false, ms: 30_000, attempts: 10 });
      }, { once: true });
    }));

    const result = await waitForWakeReadiness({
      row: { ...ROW, type: "openbot" },
      hostIngress: true,
      coldStarted: false,
      budgetMs: 30_000,
      pollHealthzImpl,
      waitDashboardAppImpl,
    });

    expect(appAborted).toBe(true);
    expect(result).toMatchObject({
      health: { up: false, ms: 30_000, attempts: 20 },
      appChecked: true,
      appReady: false,
    });
  });

  it("skips dashboard app probe when chat_url does not match cf_hostname", async () => {
    const pollHealthzImpl = jest.fn(async () => ({ up: true, ms: 50, attempts: 1 }));
    const waitDashboardAppImpl = jest.fn(async () => ({ ok: true, ms: 50, attempts: 1 }));

    const result = await waitForWakeReadiness({
      row: { ...ROW, type: "openbot", chat_url: "https://other-box.example.com" },
      hostIngress: true,
      coldStarted: false,
      budgetMs: 30_000,
      pollHealthzImpl,
      waitDashboardAppImpl,
    });

    expect(waitDashboardAppImpl).not.toHaveBeenCalled();
    expect(result.appChecked).toBeUndefined();
    expect(result.health.up).toBe(true);
  });

  it("caps warm-restore dashboard app wait after /healthz is UP so a crash-looping app does not stall for 45 s", async () => {
    jest.useFakeTimers();
    try {
      let appAborted = false;
      const pollHealthzImpl = jest.fn(async () => ({ up: true, ms: 250, attempts: 1 }));
      const waitDashboardAppImpl = jest.fn(({ signal }) => new Promise<{ ok: boolean; ms: number; attempts: number }>((resolve) => {
        signal?.addEventListener("abort", () => {
          appAborted = true;
          resolve({ ok: false, ms: WARM_DASHBOARD_APP_POST_HEALTHZ_GRACE_MS + 250, attempts: 8 });
        }, { once: true });
      }));

      const pending = waitForWakeReadiness({
        row: { ...ROW, type: "github-app" },
        hostIngress: true,
        coldStarted: false,
        budgetMs: 30_000,
        pollHealthzImpl,
        waitDashboardAppImpl,
      });

      await jest.advanceTimersByTimeAsync(WARM_DASHBOARD_APP_POST_HEALTHZ_GRACE_MS);
      const result = await pending;

      expect(appAborted).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
      expect(result).toMatchObject({
        health: { up: true, ms: 250, attempts: 1 },
        appChecked: true,
        appReady: false,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not apply the warm post-/healthz grace cap during a cold start", async () => {
    jest.useFakeTimers();
    try {
      let appAborted = false;
      let resolveApp!: (v: { ok: boolean; ms: number; attempts: number }) => void;
      const pollHealthzImpl = jest.fn(async () => ({ up: true, ms: 300, attempts: 1 }));
      const waitDashboardAppImpl = jest.fn(({ signal }) => new Promise<{ ok: boolean; ms: number; attempts: number }>((resolve) => {
        resolveApp = resolve;
        signal?.addEventListener("abort", () => {
          appAborted = true;
          resolve({ ok: false, ms: 90_000, attempts: 90 });
        }, { once: true });
      }));

      let settled = false;
      const pending = waitForWakeReadiness({
        row: { ...ROW, type: "github-app" },
        hostIngress: true,
        coldStarted: true,
        budgetMs: 120_000,
        pollHealthzImpl,
        waitDashboardAppImpl,
      }).then((r) => { settled = true; return r; });

      await jest.advanceTimersByTimeAsync(WARM_DASHBOARD_APP_POST_HEALTHZ_GRACE_MS + 5_000);
      expect(appAborted).toBe(false);
      expect(settled).toBe(false);

      resolveApp({ ok: true, ms: 12_000, attempts: 12 });
      const result = await pending;
      expect(result).toMatchObject({
        health: { up: true, ms: 300, attempts: 1 },
        appChecked: true,
        appReady: true,
        appMs: 12_000,
      });
    } finally {
      jest.useRealTimers();
    }
  });
});
