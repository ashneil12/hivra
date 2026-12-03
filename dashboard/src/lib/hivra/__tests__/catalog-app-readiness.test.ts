/**
 * @jest-environment node
 */

import {
  dashboardAppReadinessProbeFor,
  needsCatalogAppPublicReadiness,
  needsDashboardAppPublicReadiness,
  verifyCatalogAppPublicRuntime,
  verifyDashboardAppPublicRuntime,
  waitForDashboardAppPublicRuntime,
} from "../catalog-app-readiness";

describe("needsCatalogAppPublicReadiness", () => {
  test("returns true for github-app and docker-web / docker-stack catalog apps", () => {
    expect(needsCatalogAppPublicReadiness("github-app")).toBe(true);
    expect(needsCatalogAppPublicReadiness("rustpad")).toBe(true);
    expect(needsCatalogAppPublicReadiness("miniflux")).toBe(true);
  });

  test("returns false for native non-catalog agents and unknown/null types", () => {
    expect(needsCatalogAppPublicReadiness("claude-code")).toBe(false);
    expect(needsCatalogAppPublicReadiness("linux-desktop")).toBe(false);
    expect(needsCatalogAppPublicReadiness("hermes")).toBe(false);
    expect(needsCatalogAppPublicReadiness(null)).toBe(false);
    expect(needsCatalogAppPublicReadiness(undefined)).toBe(false);
  });
});

describe("needsDashboardAppPublicReadiness", () => {
  test("covers catalog apps, github-app, and first-party dashboard runtimes", () => {
    for (const type of ["github-app", "rustpad", "openbot", "nuphos", "openclaw", "agent-zero", "aeon", "hermes"]) {
      expect(needsDashboardAppPublicReadiness(type)).toBe(true);
    }
    expect(dashboardAppReadinessProbeFor("openbot")).toEqual({ path: "/openbot/", mode: "openbot-entry" });
    expect(dashboardAppReadinessProbeFor("nuphos")).toEqual({ path: "/nuphos/", mode: "entry-redirect" });
    expect(dashboardAppReadinessProbeFor("agent-zero")).toEqual({ path: "/agent-zero/api/csrf_token", mode: "agent-zero-csrf" });
    expect(dashboardAppReadinessProbeFor("openclaw")).toEqual({ path: "/openclaw/", mode: "direct-http" });
  });

  test("returns false for CLI chat, desktop, DeepSeek (already /healthz-gated), and unknown types", () => {
    for (const type of ["claude-code", "codex", "deepseek-harness", "linux-desktop", "linux-terminal", null, undefined]) {
      expect(needsDashboardAppPublicReadiness(type)).toBe(false);
    }
  });
});

describe("verifyCatalogAppPublicRuntime", () => {
  const origin = "https://box-123.hivra.cloud";
  const token = "a".repeat(64);

  test("returns ok when /app/ answers 303 See Other (app container answered HTTP 200..399)", async () => {
    const fetcher = jest.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe(`${origin}/app/`);
      expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${token}`);
      expect((init?.headers as Record<string, string>)?.["X-Hivra-Background"]).toBe("1");
      expect(init?.redirect).toBe("manual");
      return new Response(null, { status: 303, headers: { location: "/" } });
    });

    await expect(verifyCatalogAppPublicRuntime(origin, token, fetcher as never)).resolves.toEqual({ ok: true });
    await expect(verifyCatalogAppPublicRuntime(`${origin}/`, token, fetcher as never)).resolves.toEqual({ ok: true });
  });

  test("returns retryable app_starting when /app/ serves the 200 Starting hold page", async () => {
    const fetcher = jest.fn(async () => new Response("<h1>Starting app…</h1>", { status: 200 }));
    await expect(verifyCatalogAppPublicRuntime(origin, token, fetcher as never)).resolves.toEqual({
      ok: false,
      retryable: true,
      failureCode: "app_starting",
    });
  });

  test("returns retryable gateway_unreachable on 502, network error, missing token, or non-https origin", async () => {
    const badGateway = jest.fn(async () => new Response("Bad Gateway", { status: 502 }));
    await expect(verifyCatalogAppPublicRuntime(origin, token, badGateway as never)).resolves.toEqual({
      ok: false,
      retryable: true,
      failureCode: "gateway_unreachable",
    });

    const throwing = jest.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    await expect(verifyCatalogAppPublicRuntime(origin, token, throwing as never)).resolves.toEqual({
      ok: false,
      retryable: true,
      failureCode: "gateway_unreachable",
    });

    await expect(verifyCatalogAppPublicRuntime(origin, null, badGateway as never)).resolves.toEqual({
      ok: false,
      retryable: true,
      failureCode: "gateway_unreachable",
    });
    await expect(verifyCatalogAppPublicRuntime("http://127.0.0.1:8080", token, badGateway as never)).resolves.toEqual({
      ok: false,
      retryable: true,
      failureCode: "gateway_unreachable",
    });
  });
});

describe("verifyDashboardAppPublicRuntime", () => {
  const origin = "https://box-123.hivra.cloud";
  const token = "b".repeat(64);

  test("treats /openbot/ 303 and setup form as ready, and 200 starting hold page as app_starting", async () => {
    const redirect = jest.fn(async () => new Response(null, { status: 303, headers: { location: "/" } }));
    await expect(verifyDashboardAppPublicRuntime("openbot", origin, token, redirect as never)).resolves.toEqual({ ok: true });

    const setupForm = jest.fn(async () => new Response('<form method="post" action="/openbot/setup"></form>', { status: 200 }));
    await expect(verifyDashboardAppPublicRuntime("openbot", origin, token, setupForm as never)).resolves.toEqual({ ok: true });

    const starting = jest.fn(async () => new Response("<h1>Starting OpenBot…</h1>", { status: 200 }));
    await expect(verifyDashboardAppPublicRuntime("openbot", origin, token, starting as never)).resolves.toEqual({
      ok: false,
      retryable: true,
      failureCode: "app_starting",
    });

    const updating = jest.fn(async () => new Response("Updating", { status: 503 }));
    await expect(verifyDashboardAppPublicRuntime("openbot", origin, token, updating as never)).resolves.toEqual({
      ok: false,
      retryable: true,
      failureCode: "app_starting",
    });
  });

  test("probes /nuphos/, /openclaw/, /aeon/, /hermes/, and /agent-zero/api/csrf_token", async () => {
    const ok200 = jest.fn(async (_url?: string | URL) => {
      void _url;
      return new Response("ok", { status: 200 });
    });
    const err502 = jest.fn(async () => new Response("backend unavailable", { status: 502 }));
    const err503 = jest.fn(async () => new Response("updating", { status: 503 }));
    const redir303 = jest.fn(async () => new Response(null, { status: 303, headers: { location: "/" } }));

    await expect(verifyDashboardAppPublicRuntime("nuphos", origin, token, redir303 as never)).resolves.toEqual({ ok: true });
    await expect(verifyDashboardAppPublicRuntime("nuphos", origin, token, ok200 as never)).resolves.toEqual({
      ok: false,
      retryable: true,
      failureCode: "app_starting",
    });

    for (const type of ["openclaw", "aeon", "hermes", "agent-zero"] as const) {
      await expect(verifyDashboardAppPublicRuntime(type, origin, token, ok200 as never)).resolves.toEqual({ ok: true });
      await expect(verifyDashboardAppPublicRuntime(type, origin, token, err502 as never)).resolves.toEqual({
        ok: false,
        retryable: true,
        failureCode: "app_starting",
      });
      await expect(verifyDashboardAppPublicRuntime(type, origin, token, err503 as never)).resolves.toEqual({
        ok: false,
        retryable: true,
        failureCode: "app_starting",
      });
    }
    expect(ok200.mock.calls.map(([u]) => String(u))).toContain(`${origin}/agent-zero/api/csrf_token`);
  });
});

describe("waitForDashboardAppPublicRuntime", () => {
  const origin = "https://box-123.hivra.cloud";
  const token = "c".repeat(64);

  test("polls until the app transitions from app_starting to ready", async () => {
    let calls = 0;
    const verifyImpl = jest.fn(async () => {
      calls += 1;
      if (calls < 3) return { ok: false as const, retryable: true as const, failureCode: "app_starting" as const };
      return { ok: true as const };
    });

    const result = await waitForDashboardAppPublicRuntime({
      agentType: "openbot",
      chatUrl: origin,
      apiToken: token,
      deadlineMs: Date.now() + 5_000,
      verifyImpl,
    });

    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(3);
  });

  test("stops cleanly on abort", async () => {
    const controller = new AbortController();
    const verifyImpl = jest.fn(async () => {
      controller.abort();
      return { ok: false as const, retryable: true as const, failureCode: "app_starting" as const };
    });

    const result = await waitForDashboardAppPublicRuntime({
      agentType: "github-app",
      chatUrl: origin,
      apiToken: token,
      deadlineMs: Date.now() + 5_000,
      signal: controller.signal,
      verifyImpl,
    });

    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(1);
    expect(result.lastFailureCode).toBe("app_starting");
  });
});
