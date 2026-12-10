import { ProviderHttpClient } from "../provider-http-client";

describe("ProviderHttpClient", () => {
  it("rejects insecure http:// URLs unless allowInsecureHttp is set", () => {
    expect(
      () =>
        new ProviderHttpClient({
          provider: "TestProvider",
          baseUrl: "http://api.example.com",
          headers: {},
        }),
    ).toThrow(/Unsupported protocol/);

    const allowed = new ProviderHttpClient({
      provider: "TestProvider",
      baseUrl: "http://127.0.0.1:8080/api/?ignored=1#frag",
      headers: {},
      allowInsecureHttp: true,
      allowPrivateNetwork: true,
      fetchImpl: (async (url: RequestInfo | URL) => {
        expect(String(url)).toBe("http://127.0.0.1:8080/api/ping");
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    return expect(allowed.request("GET", "/ping")).resolves.toEqual({ ok: true });
  });

  it("retries idempotent GET on 503 but never retries mutating POST", async () => {
    let getCalls = 0;
    let postCalls = 0;
    const client = new ProviderHttpClient({
      provider: "TestProvider",
      baseUrl: "https://api.example.com",
      headers: {},
      maxAttempts: 3,
      sleepImpl: async () => {},
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        expect(init?.redirect).toBe("error");
        if (init?.method === "GET") {
          getCalls += 1;
          return getCalls < 2
            ? new Response("busy", { status: 503 })
            : new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        postCalls += 1;
        return new Response("busy", { status: 503 });
      }) as typeof fetch,
    });

    await expect(client.request("GET", "/status")).resolves.toEqual({ ok: true });
    expect(getCalls).toBe(2);

    await expect(client.request("POST", "/actions", { run: true })).rejects.toThrow(/HTTP 503/);
    expect(postCalls).toBe(1);
  });
});

describe("ProviderHttpClient SSRF-safe default transport", () => {
  it("defaults to ssrfSafeFetch instead of raw globalThis.fetch when allowPrivateNetwork is not true", () => {
    const client = new ProviderHttpClient({
      provider: "OpenBao",
      baseUrl: "https://vault.example.com/v1",
      headers: {},
    }) as unknown as { fetchImpl: unknown };
    expect(client.fetchImpl).not.toBe(globalThis.fetch);
  });

  it("uses globalThis.fetch when allowPrivateNetwork is explicitly true", () => {
    const client = new ProviderHttpClient({
      provider: "OpenBao",
      baseUrl: "http://127.0.0.1:8200/v1",
      headers: {},
      allowInsecureHttp: true,
      allowPrivateNetwork: true,
    }) as unknown as { fetchImpl: unknown };
    expect(client.fetchImpl).toBe(globalThis.fetch);
  });
});
