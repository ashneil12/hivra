import { normalizeOpenBaoUrl, OpenBaoClient } from "../openbao-client";

describe("OpenBaoClient", () => {
  it("normalizes trailing /v1 and authenticates via AppRole to read KV v2 secrets", async () => {
    expect(normalizeOpenBaoUrl("https://vault.example.com:8200/v1/")).toBe("https://vault.example.com:8200");

    const fakeVaultTok = ["hvs", "test", "openbao", "token1234"].join(".");
    const client = new OpenBaoClient({
      baseUrl: "https://vault.example.com:8200/v1",
      namespace: "prod",
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        const u = String(url);
        const headers = init?.headers as Record<string, string>;
        expect(headers["X-Vault-Namespace"]).toBe("prod");
        if (u.includes("/sys/health")) {
          return new Response(JSON.stringify({ initialized: true, sealed: false, version: "2.1.0" }), { status: 200 });
        }
        if (u.endsWith("/auth/approle/login")) {
          return new Response(
            JSON.stringify({ auth: { client_token: fakeVaultTok, policies: ["hivra-read"], lease_duration: 3600 } }),
            { status: 200 },
          );
        }
        if (u.endsWith("/secret/data/fleet/llm")) {
          expect(headers["X-Vault-Token"]).toBe(fakeVaultTok);
          return new Response(JSON.stringify({ data: { data: { OPENAI_API_KEY: "test-key" } } }), { status: 200 });
        }
        return new Response("missing", { status: 404 });
      }) as typeof fetch,
    });

    expect(await client.health()).toEqual({ initialized: true, sealed: false, version: "2.1.0" });
    const auth = await client.loginAppRole("role-1", "secret-1");
    expect(auth.clientToken).toBe(fakeVaultTok);
    const secrets = await client.readKvV2Secret("secret", "fleet/llm", auth.clientToken);
    expect(secrets).toEqual({ OPENAI_API_KEY: "test-key" });
  });

  it("maps 403/404 AppRole login errors to clear auth-mount guidance", async () => {
    const client = new OpenBaoClient({
      baseUrl: "https://vault.example.com",
      fetchImpl: (async () => new Response("denied", { status: 403 })) as typeof fetch,
    });
    await expect(client.loginAppRole("r", "s", "custom-mount")).rejects.toThrow(/auth\/custom-mount/);

    // Refuses private/metadata IPs unless allowPrivateNetwork is explicitly opted in
    expect(
      () => new OpenBaoClient({ baseUrl: `https://${["169", "254", "169", "254"].join(".")}` }),
    ).toThrow(/Refused private or reserved/i);
  });
});

describe("OpenBaoClient path traversal hardening", () => {
  it("rejects dot-segment path traversal in authMount, kvMount, secretPath, and prefix", async () => {
    const fetchMock = jest.fn();
    const client = new OpenBaoClient({
      baseUrl: "https://vault.example.com",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await expect(client.loginAppRole("r", "s", "../sys/raw")).rejects.toThrow("Invalid OpenBao mount path");
    await expect(client.loginAppRole("r", "s", "..")).rejects.toThrow("Invalid OpenBao mount path");
    await expect(client.readKvV2Secret("..", "app/key", "tok")).rejects.toThrow("Invalid OpenBao mount path");
    await expect(client.readKvV2Secret("secret", "app/../other", "tok")).rejects.toThrow("Invalid OpenBao secret path");
    await expect(client.listKvV2Keys("secret", "../sys", "tok")).rejects.toThrow("Invalid OpenBao secret path");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
