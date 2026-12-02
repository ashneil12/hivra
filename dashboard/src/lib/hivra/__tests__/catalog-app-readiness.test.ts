/**
 * @jest-environment node
 */

import {
  needsCatalogAppPublicReadiness,
  verifyCatalogAppPublicRuntime,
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

describe("verifyCatalogAppPublicRuntime", () => {
  const origin = "https://box-123.hivra.cloud";
  const token = "a".repeat(64);

  test("returns ok when /app/ answers 303 See Other (app container answered HTTP 200..399)", async () => {
    const fetcher = jest.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe(`${origin}/app/`);
      expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${token}`);
      expect(init?.redirect).toBe("manual");
      return new Response(null, { status: 303, headers: { location: "/" } });
    });

    await expect(verifyCatalogAppPublicRuntime(origin, token, fetcher as never)).resolves.toEqual({ ok: true });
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
