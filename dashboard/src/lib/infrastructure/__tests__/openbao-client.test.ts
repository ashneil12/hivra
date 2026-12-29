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
    await expect(client.ensureTransitKey("../sys", "kek_tenant", "tok")).rejects.toThrow("Invalid OpenBao mount path");
    await expect(client.ensureTransitKey("transit", "../raw", "tok")).rejects.toThrow("Invalid OpenBao Transit key name");
    await expect(client.wrapDek("transit", "kek_tenant", Buffer.alloc(32, 7), "tok")).rejects.toThrow("64 bytes");
    await expect(client.unwrapDek("transit", "kek_tenant", "not-a-vault-ciphertext", "tok")).rejects.toThrow("Invalid OpenBao Transit ciphertext");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("OpenBaoClient Transit DEK envelope operations", () => {
  it("ensures non-exportable Transit KEKs and wraps/unwraps/rewraps/rotates 512-bit DEKs", async () => {
    const dek = Buffer.alloc(64, 0x42);
    const dekB64 = dek.toString("base64");
    const wrappedV1 = `vault:v1:${Buffer.from("wrapped-dek-v1-ciphertext").toString("base64")}`;
    const wrappedV2 = `vault:v2:${Buffer.from("wrapped-dek-v2-ciphertext").toString("base64")}`;
    const fakeVaultTok = ["hvs", "transit", "token", "9999"].join(".");
    const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];

    const client = new OpenBaoClient({
      baseUrl: "https://vault.example.com:8200",
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? "GET";
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        calls.push({ method, url: u, body });
        const headers = init?.headers as Record<string, string>;
        expect(headers["X-Vault-Token"]).toBe(fakeVaultTok);

        if (u.endsWith("/v1/transit/keys/kek_tenant_1") && method === "POST") {
          expect(body).toEqual({
            type: "aes256-gcm96",
            derived: false,
            exportable: false,
            allow_plaintext_backup: false,
          });
          return new Response(null, { status: 204 });
        }
        if (u.endsWith("/v1/transit/encrypt/kek_tenant_1")) {
          expect(body?.plaintext).toBe(dekB64);
          return new Response(JSON.stringify({ data: { ciphertext: wrappedV1, key_version: 1 } }), { status: 200 });
        }
        if (u.endsWith("/v1/transit/decrypt/kek_tenant_1")) {
          expect(body?.ciphertext).toBe(wrappedV1);
          return new Response(JSON.stringify({ data: { plaintext: dekB64 } }), { status: 200 });
        }
        if (u.endsWith("/v1/transit/keys/kek_tenant_1/rotate")) {
          return new Response(null, { status: 204 });
        }
        if (u.endsWith("/v1/transit/rewrap/kek_tenant_1")) {
          expect(body?.ciphertext).toBe(wrappedV1);
          return new Response(JSON.stringify({ data: { ciphertext: wrappedV2, key_version: 2 } }), { status: 200 });
        }
        return new Response("unexpected", { status: 404 });
      }) as typeof fetch,
    });

    const ensured = await client.ensureTransitKey("transit", "kek_tenant_1", fakeVaultTok);
    expect(ensured.keyRef).toBe("transit/keys/kek_tenant_1");

    const wrapped = await client.wrapDek("transit", "kek_tenant_1", dek, fakeVaultTok, { context: "inst-1" });
    expect(wrapped).toEqual({ ciphertext: wrappedV1, keyVersion: 1 });

    const unwrapped = await client.unwrapDek("transit", "kek_tenant_1", wrapped.ciphertext, fakeVaultTok, { context: "inst-1" });
    expect(unwrapped.equals(dek)).toBe(true);
    unwrapped.fill(0);

    await client.rotateTransitKey("transit", "kek_tenant_1", fakeVaultTok);
    const rewrapped = await client.rewrapDek("transit", "kek_tenant_1", wrapped.ciphertext, fakeVaultTok, { context: "inst-1" });
    expect(rewrapped).toEqual({ ciphertext: wrappedV2, keyVersion: 2 });
    expect(calls).toHaveLength(5);
  });
});
