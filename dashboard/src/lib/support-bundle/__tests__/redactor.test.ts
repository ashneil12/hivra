import { REDACTED_MASK, SecretRedactor } from "../redactor";

describe("SecretRedactor", () => {
  it("strips runtime env secrets longest-first, masks sensitive keys, and scrubs PEM/DSN/tokens", () => {
    const shortSecret = ["alpha", "secret", "123"].join("-");
    const longSecret = [shortSecret, "extended", "suffix"].join("-");
    const fakePem = [
      ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCtestline1234567890",
      ["-----END", "PRIVATE KEY-----"].join(" "),
    ].join("\n");
    const fakeHubToken = ["hvu", "test", "0123456789abcdef"].join("_");
    const fakeGhToken = ["ghp", "A".repeat(20)].join("_");
    const fakeDsn = `postgres://admin:${shortSecret}@db.internal:5432/hivra`;

    const redactor = new SecretRedactor([shortSecret, longSecret]);
    const text = [
      `loaded=${longSecret}`,
      `dsn=${fakeDsn}`,
      `Authorization: Bearer ${fakeHubToken}`,
      `Cookie: hivra_operator_session=opaque-cookie-val`,
      `gh=${fakeGhToken}`,
      fakePem,
    ].join("\n");

    const cleaned = redactor.redactText(text);
    expect(cleaned).not.toContain(shortSecret);
    expect(cleaned).not.toContain(longSecret);
    expect(cleaned).not.toContain(fakeHubToken);
    expect(cleaned).not.toContain(fakeGhToken);
    expect(cleaned).not.toContain("opaque-cookie-val");
    expect(cleaned).not.toContain("MIIEvQIB");
    expect(cleaned).toContain(`postgres://${REDACTED_MASK}@db.internal:5432/hivra`);

    const obj = redactor.redactValue({
      ok: true,
      apiKey: "super-secret-value",
      nested: { passwordHash: "scrypt$abc", safe: "visible" },
    });
    expect(obj).toEqual({
      ok: true,
      apiKey: REDACTED_MASK,
      nested: { passwordHash: REDACTED_MASK, safe: "visible" },
    });
  });

  it("preserves authMode/authMethod while scrubbing hvo_, Basic auth, JSON Authorization, and query secrets", () => {
    const redactor = new SecretRedactor();
    const fakeOAuth = ["hvo", "0123456789abcdef"].join("_");
    const fakeBasic = Buffer.from("admin:s3cr3tpass").toString("base64");
    const fakeQuery = "https://panel.example.com/cb?token=secret_query_val&ok=1";
    const fakeJson = JSON.stringify({ Authorization: `Bearer ${fakeOAuth}`, ok: true });

    expect(redactor.redactValue({ authMode: "local", authMethod: "cli_token", auth: "secret" })).toEqual({
      authMode: "local",
      authMethod: "cli_token",
      auth: REDACTED_MASK,
    });
    expect(redactor.redactText(`tok=${fakeOAuth} Basic ${fakeBasic}`)).toBe(`tok=${REDACTED_MASK} Basic ${REDACTED_MASK}`);
    expect(redactor.redactText(fakeQuery)).toBe(`https://panel.example.com/cb?token=${REDACTED_MASK}&ok=1`);
    expect(redactor.redactText(fakeJson)).toContain(`"Authorization":"${REDACTED_MASK}"`);
    const fakeBgLive = ["hbg", "live", "Ab3Cd5Ef7Gh9Jk2Mn4Pq6Rs8Tu0VwXyZ1234"].join("_");
    const fakeBgCanary = ["hbg", "canary", "Zy9Xw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0FeDcBa"].join("_");
    expect(redactor.redactText(`grant=${fakeBgLive} canary=${fakeBgCanary}`)).toBe(
      `grant=${REDACTED_MASK} canary=${REDACTED_MASK}`,
    );
  });
});
