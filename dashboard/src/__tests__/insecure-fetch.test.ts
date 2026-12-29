import { fetchWithInsecureTLS, insecureAgent } from "../lib/insecure-fetch";

describe("fetchWithInsecureTLS", () => {
  const proxyEnvKeys = ["NODE_USE_ENV_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"] as const;
  let savedProxyEnv: Record<string, string | undefined>;

  beforeEach(() => {
    jest.clearAllMocks();
    savedProxyEnv = Object.fromEntries(proxyEnvKeys.map((k) => [k, process.env[k]]));
    for (const k of proxyEnvKeys) delete process.env[k];
  });

  afterEach(() => {
    for (const k of proxyEnvKeys) {
      if (savedProxyEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedProxyEnv[k];
    }
  });

  it("exposes a reusable insecure dispatcher for the break-glass TLS path", () => {
    expect(insecureAgent).toBeDefined();
    expect(insecureAgent).not.toBeNull();
  });

  it("uses ssrf-safe fetch with redirect=error without overriding TLS validation", async () => {
    const mockResponse = new Response("ok", { status: 200 });
    const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(mockResponse);

    const url = "https://203.0.113.11:8000/v1/models";
    const options = { method: "POST" };

    const res = await fetchWithInsecureTLS(url, options);

    expect(fetchSpy).toHaveBeenCalledWith(
      url,
      expect.objectContaining({
        method: "POST",
        redirect: "error",
      }),
    );
    expect(fetchSpy).toHaveBeenCalledWith(
      url,
      expect.not.objectContaining({ dispatcher: insecureAgent }),
    );
    expect(res).toBe(mockResponse);
    fetchSpy.mockRestore();
  });

  it("blocks private/internal IPs and redacts query/credentials under both default and ALLOW_INSECURE_GATEWAY_TLS modes", async () => {
    const fetchSpy = jest.spyOn(global, "fetch");
    const prev = process.env.ALLOW_INSECURE_GATEWAY_TLS;
    const prevMode = process.env.HIVRA_AUTH_MODE;
    delete process.env.ALLOW_INSECURE_GATEWAY_TLS;
    delete process.env.HIVRA_AUTH_MODE;
    try {
      let defaultErr = "";
      try {
        await fetchWithInsecureTLS("https://user:superpass@10.240.0.1:8000/v1/models?secret=tok_default");
      } catch (err) {
        defaultErr = err instanceof Error ? err.message : String(err);
      }
      expect(defaultErr).toMatch(/private_v4|ssrf_blocked/i);
      expect(defaultErr).not.toContain("tok_default");
      expect(defaultErr).not.toContain("superpass");

      process.env.ALLOW_INSECURE_GATEWAY_TLS = "true";
      let insecureErr = "";
      try {
        await fetchWithInsecureTLS("https://user:superpass@10.240.0.1:8000/v1/models?secret=tok_insecure");
      } catch (err) {
        insecureErr = err instanceof Error ? err.message : String(err);
      }
      expect(insecureErr).toMatch(/ssrf_blocked:private_v4/);
      expect(insecureErr).not.toContain("tok_insecure");
      expect(insecureErr).not.toContain("superpass");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.ALLOW_INSECURE_GATEWAY_TLS;
      else process.env.ALLOW_INSECURE_GATEWAY_TLS = prev;
      if (prevMode === undefined) delete process.env.HIVRA_AUTH_MODE;
      else process.env.HIVRA_AUTH_MODE = prevMode;
      fetchSpy.mockRestore();
    }
  });

  it("strips caller-supplied dispatcher even when ALLOW_INSECURE_GATEWAY_TLS=true", async () => {
    const mockResponse = new Response("ok", { status: 200 });
    const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(mockResponse);
    const prev = process.env.ALLOW_INSECURE_GATEWAY_TLS;
    process.env.ALLOW_INSECURE_GATEWAY_TLS = "true";
    try {
      const bogusDispatcher = { custom: true };
      await fetchWithInsecureTLS(
        "https://203-0-113-11.sslip.io/v1/models",
        { dispatcher: bogusDispatcher } as unknown as RequestInit,
      );
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://203-0-113-11.sslip.io/v1/models",
        expect.objectContaining({ dispatcher: insecureAgent, redirect: "error" }),
      );
    } finally {
      if (prev === undefined) delete process.env.ALLOW_INSECURE_GATEWAY_TLS;
      else process.env.ALLOW_INSECURE_GATEWAY_TLS = prev;
      fetchSpy.mockRestore();
    }
  });

  it("verifies TLS for managed sslip.io gateways unless the break-glass env is set", async () => {
    const mockResponse = new Response("ok", { status: 200 });
    const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(mockResponse);
    const prev = process.env.ALLOW_INSECURE_GATEWAY_TLS;
    delete process.env.ALLOW_INSECURE_GATEWAY_TLS;
    try {
      await fetchWithInsecureTLS("https://203-0-113-11.sslip.io/v1/models");
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://203-0-113-11.sslip.io/v1/models",
        expect.not.objectContaining({ dispatcher: insecureAgent })
      );
      process.env.ALLOW_INSECURE_GATEWAY_TLS = "true";
      await fetchWithInsecureTLS("https://203-0-113-11.sslip.io/v1/models");
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://203-0-113-11.sslip.io/v1/models",
        expect.objectContaining({ dispatcher: insecureAgent })
      );
    } finally {
      if (prev === undefined) delete process.env.ALLOW_INSECURE_GATEWAY_TLS;
      else process.env.ALLOW_INSECURE_GATEWAY_TLS = prev;
      fetchSpy.mockRestore();
    }
  });

  it("does not trust arbitrary sslip.io subdomains unless explicitly overridden", async () => {
    const mockResponse = new Response("ok", { status: 200 });
    const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(mockResponse);

    await fetchWithInsecureTLS("https://agent.sslip.io/v1/models");

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://agent.sslip.io/v1/models",
      expect.not.objectContaining({ dispatcher: insecureAgent })
    );
    fetchSpy.mockRestore();
  });
});
