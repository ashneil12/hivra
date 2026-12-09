import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

jest.setTimeout(20000);

import {
  clearSetupCode,
  ensureSetupCode,
  formatSetupCode,
  isSetupCodeRequired,
  normalizeSetupCode,
  readCurrentSetupCode,
  resolveSetupCodePath,
  verifySetupCode,
} from "../setup-code";

describe("self-host setup code", () => {
  let tmpDir: string;
  const secretKey = "hivra-test-encryption-key-for-setup-code-unit-tests-64-chars";

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-setup-code-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("normalizes and formats setup codes consistently", () => {
    expect(normalizeSetupCode("ab23-cd45-ef67")).toBe("AB23CD45EF67");
    expect(formatSetupCode("ab23cd45ef67")).toBe("AB23-CD45-EF67");
  });

  it("generates, persists with 0600 permissions, verifies, and clears setup codes", async () => {
    const code = await ensureSetupCode({ dataDir: tmpDir, secretKey });
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const filePath = resolveSetupCodePath({ dataDir: tmpDir });
    expect(statSync(filePath).mode & 0o777).toBe(0o600);

    // ensureSetupCode is idempotent while pending
    const second = await ensureSetupCode({ dataDir: tmpDir, secretKey });
    expect(second).toBe(code);

    expect(await readCurrentSetupCode({ dataDir: tmpDir, secretKey })).toBe(code);
    expect(await verifySetupCode(code, { dataDir: tmpDir })).toBe(true);
    expect(await verifySetupCode(code.toLowerCase().replaceAll("-", ""), { dataDir: tmpDir })).toBe(true);
    expect(await verifySetupCode("AAAA-BBBB-CCCC", { dataDir: tmpDir })).toBe(false);

    clearSetupCode({ dataDir: tmpDir });
    expect(await readCurrentSetupCode({ dataDir: tmpDir, secretKey })).toBeNull();
    expect(await verifySetupCode(code, { dataDir: tmpDir })).toBe(false);
  });

  it("computes isSetupCodeRequired accurately for local vs public installs", () => {
    expect(isSetupCodeRequired({ HIVRA_AUTH_MODE: "clerk" })).toBe(false);
    expect(
      isSetupCodeRequired({
        HIVRA_AUTH_MODE: "local",
        NEXT_PUBLIC_APP_URL: "http://127.0.0.1:3000",
      }),
    ).toBe(false);
    expect(
      isSetupCodeRequired({
        HIVRA_AUTH_MODE: "local",
        NEXT_PUBLIC_APP_URL: "https://panel.example.com",
      }),
    ).toBe(true);
    expect(
      isSetupCodeRequired({
        HIVRA_AUTH_MODE: "local",
        NEXT_PUBLIC_APP_URL: "http://127.0.0.1:3000",
        HIVRA_SETUP_CODE_REQUIRED: "1",
      }),
    ).toBe(true);
    expect(
      isSetupCodeRequired({
        HIVRA_AUTH_MODE: "local",
        NEXT_PUBLIC_APP_URL: "https://panel.example.com",
        HIVRA_SETUP_CODE_REQUIRED: "0",
      }),
    ).toBe(false);
    expect(
      isSetupCodeRequired({
        HIVRA_AUTH_MODE: "local",
        NEXT_PUBLIC_APP_URL: "https://panel.example.com",
        HIVRA_OPERATOR_PASSWORD_HASH: "scrypt$a$b",
      }),
    ).toBe(false);
  });
});

describe("Wave 12: fail-closed setup code and concurrent creation", () => {
  it("fails closed when NEXT_PUBLIC_APP_URL is unset or invalid in local mode", () => {
    expect(isSetupCodeRequired({ HIVRA_AUTH_MODE: "local" })).toBe(true);
    expect(isSetupCodeRequired({ HIVRA_AUTH_MODE: "local", NEXT_PUBLIC_APP_URL: "not-a-url" })).toBe(true);
  });
});
