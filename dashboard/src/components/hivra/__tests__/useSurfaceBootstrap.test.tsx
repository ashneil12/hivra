/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { act, render, screen } from "@testing-library/react";
import {
  createSurfaceMetadataCache,
  SURFACE_NATIVE_START_LIMIT_MS,
  SURFACE_RECHECK_INTERVAL_MS,
  SURFACE_STARTING_BACKOFF_MS,
  useSurfaceBootstrap,
  type SurfaceMetadataCache,
} from "../useSurfaceBootstrap";

jest.mock("@/lib/client/logger", () => ({
  clientLog: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}));

function Harness({ url, token, metadataCache = null, surface = "agent-runtime" }: { url: string; token: string | null; metadataCache?: SurfaceMetadataCache | null; surface?: string }) {
  const state = useSurfaceBootstrap({ url, token, active: true, surface, metadataCache });
  return (
    <div>
      <span data-testid="status">{state.status}</span>
      <span data-testid="generation">{state.generation}</span>
      <span data-testid="title">{state.starting.title}</span>
    </div>
  );
}

describe("useSurfaceBootstrap gateway entry readiness", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
  });

  it("holds /app/ in starting while the gateway serves 200, polls on fast backoff, and flips ready on 303 opaqueredirect", async () => {
    let appReady = false;
    const calls: Array<{ url: string; auth: string | undefined }> = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      calls.push({ url, auth: headers?.Authorization });
      if (url.endsWith("/api/meta")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ agentKind: "catalog-app", surfaceAuth: "post-cookie-v1", bootId: "boot_12345678" }),
        } as unknown as Response;
      }
      if (url.endsWith("/app/")) {
        return (appReady
          ? { ok: false, status: 0, type: "opaqueredirect" }
          : { ok: true, status: 200, text: async () => "<h1>Starting openbot…</h1>" }) as unknown as Response;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    render(<Harness url="https://box.example.com/app/" token="tok-123" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(screen.getByTestId("status")).toHaveTextContent("starting");
    expect(screen.getByTestId("generation")).toHaveTextContent("0");
    // /api/meta was unauthenticated; /app/ only ran after surfaceAuth verified.
    expect(calls[0]).toEqual({ url: "https://box.example.com/api/meta", auth: undefined });
    expect(calls[1]).toEqual({ url: "https://box.example.com/app/", auth: "Bearer tok-123" });

    appReady = true;
    await act(async () => {
      await jest.advanceTimersByTimeAsync(SURFACE_STARTING_BACKOFF_MS[0] + 50);
    });

    expect(screen.getByTestId("status")).toHaveTextContent("ready");
    expect(screen.getByTestId("generation")).toHaveTextContent("1");
  });

  it("opens /openbot/ immediately when serving the CopilotKit setup form", async () => {
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/meta")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ agentKind: "openbot", surfaceAuth: "post-cookie-v1", bootId: "boot_12345678" }),
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        text: async () => '<form method="post" action="/openbot/setup"><input name="key"></form>',
      } as unknown as Response;
    }) as unknown as typeof fetch;

    render(<Harness url="https://box.example.com/openbot/" token="tok-123" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(screen.getByTestId("status")).toHaveTextContent("ready");
    expect(screen.getByTestId("generation")).toHaveTextContent("1");
  });

  it("never hits /app/ during routine 30s background rechecks once ready with unchanged bootId (preserves idle sleep)", async () => {
    const entryCalls: string[] = [];
    const metaCalls: string[] = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/meta")) {
        metaCalls.push(url);
        return {
          ok: true,
          status: 200,
          json: async () => ({ agentKind: "catalog-app", surfaceAuth: "post-cookie-v1", bootId: "boot_12345678" }),
        } as unknown as Response;
      }
      entryCalls.push(url);
      return { ok: false, status: 0, type: "opaqueredirect" } as unknown as Response;
    }) as unknown as typeof fetch;

    render(<Harness url="https://box.example.com/app/" token="tok-123" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByTestId("status")).toHaveTextContent("ready");
    expect(entryCalls).toHaveLength(1);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(SURFACE_RECHECK_INTERVAL_MS * 2 + 100);
    });
    expect(metaCalls.length).toBeGreaterThanOrEqual(3);
    // Still only the initial entry probe; zero background /app/ hits!
    expect(entryCalls).toHaveLength(1);
  });

  it("never sends bearer token to /app/ if /api/meta does not verify post-cookie-v1", async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/meta")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ agentKind: "catalog-app" }),
        } as unknown as Response;
      }
      throw new Error(`Should never fetch ${url}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Harness url="https://box.example.com/app/" token="tok-123" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(screen.getByTestId("status")).toHaveTextContent("upgrade-required");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://box.example.com/api/meta");
  });

  it("probes /app/ for catalog apps with custom dashboardPath like /docs/", async () => {
    const urls: string[] = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/api/meta")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ agentKind: "catalog-app", surfaceAuth: "post-cookie-v1", bootId: "boot_12345678" }),
        } as unknown as Response;
      }
      if (url.endsWith("/app/")) {
        return { ok: true, status: 200, text: async () => "<h1>Starting chroma…</h1>" } as unknown as Response;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    render(<Harness url="https://box.example.com/docs/" token="tok-123" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(screen.getByTestId("status")).toHaveTextContent("starting");
    expect(urls).toEqual(["https://box.example.com/api/meta", "https://box.example.com/app/"]);
  });

  it("stops hitting /app/ on 30s checks once stalled so an abandoned tab cannot pin idle sleep", async () => {
    let entryCalls = 0;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/meta")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ agentKind: "catalog-app", surfaceAuth: "post-cookie-v1", bootId: "boot_12345678" }),
        } as unknown as Response;
      }
      entryCalls += 1;
      return { ok: true, status: 200, text: async () => "<h1>Starting openbot…</h1>" } as unknown as Response;
    }) as unknown as typeof fetch;

    render(<Harness url="https://box.example.com/app/" token="tok-123" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByTestId("status")).toHaveTextContent("starting");

    // Advance past SURFACE_NATIVE_START_LIMIT_MS to settle in "stalled".
    await act(async () => {
      await jest.advanceTimersByTimeAsync(SURFACE_NATIVE_START_LIMIT_MS + 5_000);
    });
    expect(screen.getByTestId("status")).toHaveTextContent("stalled");
    const callsAtStall = entryCalls;

    // Routine 30s intervals after stalling must not touch /app/.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(SURFACE_RECHECK_INTERVAL_MS * 2 + 100);
    });
    expect(entryCalls).toBe(callsAtStall);
  });

  it("re-bootstraps /hermes/ when /api/meta hermesSurfaceEpoch advances after a hermes-gateway restart without reloading /terminal", async () => {
    let hermesSurfaceEpoch = 1;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/meta")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            agentKind: "hermes",
            surfaceAuth: "post-cookie-v1",
            bootId: "boot_12345678",
            hermesSurfaceEpoch,
          }),
        } as unknown as Response;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    const { unmount } = render(<Harness url="https://box.example.com/hermes/" token="tok-123" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByTestId("status")).toHaveTextContent("ready");
    expect(screen.getByTestId("generation")).toHaveTextContent("1");

    // Unchanged hermesSurfaceEpoch never reloads the loaded Hermes iframe.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(SURFACE_RECHECK_INTERVAL_MS + 100);
    });
    expect(screen.getByTestId("generation")).toHaveTextContent("1");

    // Advancing hermesSurfaceEpoch after hermes-gateway restarts increments generation to re-bootstrap /hermes/.
    hermesSurfaceEpoch = 2;
    await act(async () => {
      await jest.advanceTimersByTimeAsync(SURFACE_RECHECK_INTERVAL_MS + 100);
    });
    expect(screen.getByTestId("generation")).toHaveTextContent("2");
    unmount();

    // Non-Hermes surfaces such as /terminal must ignore hermesSurfaceEpoch changes.
    render(<Harness url="https://box.example.com/terminal" token="tok-123" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByTestId("generation")).toHaveTextContent("1");
    hermesSurfaceEpoch = 3;
    await act(async () => {
      await jest.advanceTimersByTimeAsync(SURFACE_RECHECK_INTERVAL_MS + 100);
    });
    expect(screen.getByTestId("generation")).toHaveTextContent("1");
  });

  it("opens a non-entry-gated surface synchronously on mount when metadataCache already verified post-cookie-v1", async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/meta")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ agentKind: "claude", surfaceAuth: "post-cookie-v1", bootId: "boot_12345678" }),
        } as unknown as Response;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const cache = createSurfaceMetadataCache();
    await cache.read("https://box.example.com/api/meta", "tok-123");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // First synchronous render is already ready with generation 1 and zero extra /api/meta calls.
    render(<Harness url="https://box.example.com/terminal/" token="tok-123" metadataCache={cache} />);
    expect(screen.getByTestId("status")).toHaveTextContent("ready");
    expect(screen.getByTestId("generation")).toHaveTextContent("1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still runs entry readiness checks for /app/ even when metadataCache is already warm", async () => {
    const calls: string[] = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/api/meta")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ agentKind: "catalog-app", surfaceAuth: "post-cookie-v1", bootId: "boot_12345678" }),
        } as unknown as Response;
      }
      if (url.endsWith("/app/")) {
        return { ok: true, status: 200, text: async () => "<h1>Starting openbot…</h1>" } as unknown as Response;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    const cache = createSurfaceMetadataCache();
    await cache.read("https://box.example.com/api/meta", "tok-123");
    expect(calls).toEqual(["https://box.example.com/api/meta"]);

    render(<Harness url="https://box.example.com/app/" token="tok-123" metadataCache={cache} />);
    expect(screen.getByTestId("status")).toHaveTextContent("checking");
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByTestId("status")).toHaveTextContent("starting");
    expect(calls).toEqual(["https://box.example.com/api/meta", "https://box.example.com/app/"]);
  });

  it("drops ready state synchronously when a mounted warm surface switches to an entry-gated path", async () => {
    const calls: string[] = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/api/meta")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ agentKind: "claude", surfaceAuth: "post-cookie-v1", bootId: "boot_12345678" }),
        } as unknown as Response;
      }
      if (url.endsWith("/app/")) {
        return { ok: true, status: 200, text: async () => "<h1>Starting…</h1>" } as unknown as Response;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    const cache = createSurfaceMetadataCache();
    await cache.read("https://box.example.com/api/meta", "tok-123");

    const view = render(<Harness url="https://box.example.com/terminal/" token="tok-123" metadataCache={cache} surface="terminal" />);
    expect(screen.getByTestId("status")).toHaveTextContent("ready");

    // Switching pathname to /app/ must invalidate ready synchronously before /app/ is verified.
    view.rerender(<Harness url="https://box.example.com/app/" token="tok-123" metadataCache={cache} surface="agent-runtime" />);
    expect(screen.getByTestId("status")).toHaveTextContent("checking");
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByTestId("status")).toHaveTextContent("starting");
    expect(calls).toEqual(["https://box.example.com/api/meta", "https://box.example.com/app/"]);
  });

  it("re-verifies /api/meta when a warm surface loses and later regains its token after cache expiry", async () => {
    let metaCalls = 0;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/meta")) {
        metaCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({ agentKind: "claude", surfaceAuth: "post-cookie-v1", bootId: `boot_1234567${metaCalls}` }),
        } as unknown as Response;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    const cache = createSurfaceMetadataCache();
    await cache.read("https://box.example.com/api/meta", "tok-123");
    expect(metaCalls).toBe(1);

    const view = render(<Harness url="https://box.example.com/terminal/" token="tok-123" metadataCache={cache} surface="terminal" />);
    expect(screen.getByTestId("status")).toHaveTextContent("ready");

    // Drop token and let cached metadata expire.
    view.rerender(<Harness url="https://box.example.com/terminal/" token={null} metadataCache={cache} surface="terminal" />);
    expect(screen.getByTestId("status")).toHaveTextContent("unavailable");
    await act(async () => {
      await jest.advanceTimersByTimeAsync(SURFACE_RECHECK_INTERVAL_MS + 1_000);
    });

    // Regaining the same token must start in "checking" and re-verify /api/meta before becoming ready.
    view.rerender(<Harness url="https://box.example.com/terminal/" token="tok-123" metadataCache={cache} surface="terminal" />);
    expect(screen.getByTestId("status")).toHaveTextContent("checking");
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(metaCalls).toBe(2);
    expect(screen.getByTestId("status")).toHaveTextContent("ready");
  });
});
