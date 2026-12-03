import fc from "fast-check";
import { redactSensitiveCommandOutput } from "@/lib/command-output-redaction";

const arbAlnum = (minLength: number, maxLength: number) =>
  fc.stringMatching(new RegExp(`^[A-Za-z0-9]{${minLength},${maxLength}}$`));

const arbSecretToken = fc.oneof(
  arbAlnum(34, 48).map((s) => `sk-${s}`),
  arbAlnum(34, 48).map((s) => `sk-ant-${s}`),
  arbAlnum(38, 44).map((s) => `ghp_${s}`),
  arbAlnum(24, 34).map((s) => `glpat-${s}`),
  arbAlnum(42, 50).map((s) => `xai-${s}`),
  arbAlnum(22, 30).map((s) => `gsk_${s}`),
  fc.stringMatching(/^AKIA[0-9A-Z]{16}$/),
  fc.stringMatching(/^ASIA[0-9A-Z]{16}$/),
  arbAlnum(35, 35).map((s) => `AIza${s}`),
  arbAlnum(14, 24).map((s) => `sk_live_${s}`),
  arbAlnum(20, 32).map((s) => `hven_live_${s}`),
  arbAlnum(12, 24).map((s) => `bk_usr_${s}`),
  arbAlnum(43, 48).map((s) => `hws1_${s}`),
  arbAlnum(43, 48).map((s) => `hbe1_${s}`),
  arbAlnum(16, 28).map((s) => `tskey-auth-${s}`),
);

const arbSecretValue = fc.stringMatching(/^[A-Za-z0-9_!@#%^&*+.-]{10,32}$/);

describe("redactSensitiveCommandOutput property-based tests", () => {
  it("never leaks any known secret token shape across common wrappers", () => {
    const wrappers: Array<(tok: string) => string> = [
      (t) => t,
      (t) => `Authorization: Bearer ${t}`,
      (t) => `export API_KEY="${t}"`,
      (t) => `API_TOKEN='${t}'`,
      (t) => `{"gateway_key": "${t}"}`,
      (t) => `https://example.test/cb?token=${t}&ok=1`,
      (t) => `prefix%20${t} suffix`,
    ];

    fc.assert(
      fc.property(
        arbSecretToken,
        fc.integer({ min: 0, max: wrappers.length - 1 }),
        fc.stringMatching(/^[a-z0-9 ]{0,16}$/),
        fc.stringMatching(/^[a-z0-9 ]{0,16}$/),
        (secret, wrapperIdx, pre, post) => {
          const raw = `${pre} ${wrappers[wrapperIdx](secret)} ${post}`;
          const out = redactSensitiveCommandOutput(raw, raw.length + 100);
          expect(out).not.toContain(secret);
          expect(out).toContain("[REDACTED]");
        },
      ),
      { numRuns: 200 },
    );
  });

  it("redacts arbitrary secret values inside quoted env, JSON *_key, Basic Auth, and URL userinfo", () => {
    fc.assert(
      fc.property(
        arbSecretValue.filter((v) => !v.includes("REDACTED")),
        fc.constantFrom("DATABASE_PASSWORD", "GATEWAY_KEY", "SIGNING_SECRET", "BOT_TOKEN"),
        (secret, keyName) => {
          const cases = [
            `export ${keyName}="${secret}"`,
            `${keyName}='${secret}'`,
            `{"${keyName.toLowerCase()}": "${secret}"}`,
            `Authorization: Basic ${secret}`,
            `postgres://admin:${secret}@db.internal:5432/prod`,
            `postgres://admin:${secret}@[::1]:5432/prod`,
          ];
          for (const raw of cases) {
            const out = redactSensitiveCommandOutput(raw, raw.length + 100);
            expect(out).not.toContain(secret);
            expect(out).toContain("[REDACTED]");
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it("preserves exempt public_key and schema key names", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("public_key", "primary_key", "foreign_key", "sort_key", "partition_key"),
        fc.stringMatching(/^[a-z0-9_]{3,16}$/),
        (keyName, value) => {
          const yamlLine = `${keyName}: ${value}`;
          const jsonLine = `{"${keyName}": "${value}"}`;
          const envLine = `${keyName.toUpperCase()}="${value}"`;
          expect(redactSensitiveCommandOutput(yamlLine, 200)).toBe(yamlLine);
          expect(redactSensitiveCommandOutput(jsonLine, 200)).toBe(jsonLine);
          expect(redactSensitiveCommandOutput(envLine, 200)).toBe(envLine);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("enforces maxLength, idempotency, and linear-time execution on adversarial inputs", () => {
    const arbAdversarial = fc.oneof(
      fc.string({ maxLength: 500 }),
      fc.integer({ min: 10, max: 300 }).map((n) => "eyJ-".repeat(n)),
      fc.integer({ min: 10, max: 500 }).map((n) => "token" + " ".repeat(n) + "z"),
      fc.integer({ min: 10, max: 500 }).map((n) => "-----BEGIN PRIVATE KEY-----" + "a".repeat(n)),
      fc.constant("a".repeat(15_000) + "_key!"),
      fc.constant("a".repeat(15_000) + "!"),
    );

    fc.assert(
      fc.property(arbAdversarial, fc.integer({ min: 0, max: 400 }), (raw, maxLen) => {
        const t0 = performance.now();
        const clipped = redactSensitiveCommandOutput(raw, maxLen);
        const elapsed = performance.now() - t0;
        expect(clipped.length).toBeLessThanOrEqual(maxLen);
        expect(elapsed).toBeLessThan(100);

        const full1 = redactSensitiveCommandOutput(raw, Number.MAX_SAFE_INTEGER);
        const full2 = redactSensitiveCommandOutput(full1, Number.MAX_SAFE_INTEGER);
        expect(full2).toBe(full1);
      }),
      { numRuns: 150 },
    );
  });
});
