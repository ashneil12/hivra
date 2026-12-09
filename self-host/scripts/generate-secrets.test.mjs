import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createServiceRoleJwt,
  ensureSelfHostEnvFile,
  parseEnvText,
} from "./generate-secrets.mjs";

test("createServiceRoleJwt produces a valid HS256 JWT with service_role claim", () => {
  const secret = "a".repeat(64);
  const token = createServiceRoleJwt(secret, 1700000000);
  const parts = token.split(".");
  assert.equal(parts.length, 3);

  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  assert.deepEqual(header, { alg: "HS256", typ: "JWT" });
  assert.deepEqual(payload, {
    role: "service_role",
    iss: "hivra-self-host",
    iat: 1700000000,
  });

  const expectedSig = createHmac("sha256", secret)
    .update(`${parts[0]}.${parts[1]}`)
    .digest("base64url");
  assert.equal(parts[2], expectedSig);
});

test("ensureSelfHostEnvFile creates 0600 secrets and preserves them on re-run", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-secrets-test-"));
  try {
    const envFile = path.join(dir, ".env");
    const first = ensureSelfHostEnvFile({ envFile, port: 3100 });
    assert.equal(first.appUrl, "http://127.0.0.1:3100");
    assert.equal(first.preserved, false);
    assert.ok(first.generatedKeys.includes("POSTGRES_PASSWORD"));
    assert.ok(first.generatedKeys.includes("SUPABASE_SERVICE_ROLE_KEY"));
    assert.equal(statSync(envFile).mode & 0o777, 0o600);

    const parsedFirst = parseEnvText(readFileSync(envFile, "utf8"));
    assert.notEqual(parsedFirst.HIVRA_LOCAL_JWT_SECRET, parsedFirst.POSTGREST_JWT_SECRET);
    assert.equal(parsedFirst.HIVRA_PORT, "3100");
    assert.equal(parsedFirst.HIVRA_CADDY_ADDRESS, ":80");

    const second = ensureSelfHostEnvFile({ envFile, port: 3100, domain: "hivra.example.com" });
    assert.equal(second.preserved, true);
    assert.equal(second.appUrl, "https://hivra.example.com");

    const parsedSecond = parseEnvText(readFileSync(envFile, "utf8"));
    assert.equal(parsedSecond.POSTGRES_PASSWORD, parsedFirst.POSTGRES_PASSWORD);
    assert.equal(parsedSecond.POSTGREST_JWT_SECRET, parsedFirst.POSTGREST_JWT_SECRET);
    assert.equal(parsedSecond.SUPABASE_SERVICE_ROLE_KEY, parsedFirst.SUPABASE_SERVICE_ROLE_KEY);
    assert.equal(parsedSecond.HIVRA_LOCAL_JWT_SECRET, parsedFirst.HIVRA_LOCAL_JWT_SECRET);
    assert.equal(parsedSecond.HIVRA_CADDY_ADDRESS, "hivra.example.com");
    // Re-running without port preserves custom port 3100 instead of resetting to 3000
    const third = ensureSelfHostEnvFile({ envFile });
    assert.equal(third.port, 3100);
    assert.equal(third.domain, "hivra.example.com");

    // Passing explicit --image overrides existing HIVRA_IMAGE
    const fourth = ensureSelfHostEnvFile({ envFile, image: "ghcr.io/ashneil12/hivra:v2.0.0" });
    const parsedFourth = parseEnvText(readFileSync(envFile, "utf8"));
    assert.equal(parsedFourth.HIVRA_IMAGE, "ghcr.io/ashneil12/hivra:v2.0.0");
    assert.equal(fourth.port, 3100);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureSelfHostEnvFile preserves special-char values, rejects bad domains/images, and replaces short JWT secret", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-secrets-edge-"));
  try {
    const envFile = path.join(dir, ".env");
    writeFileSync(
      envFile,
      [
        "POSTGREST_JWT_SECRET=too-short",
        "SUPABASE_SERVICE_ROLE_KEY=stale-key",
        'SMTP_FROM="Hivra Support #1 <support@example.com>"',
        "HIVRA_PORT=4123",
      ].join("\n") + "\n",
      "utf8",
    );

    const res = ensureSelfHostEnvFile({ envFile });
    assert.equal(res.port, 4123);
    assert.ok(res.generatedKeys.includes("POSTGREST_JWT_SECRET"));
    assert.ok(res.generatedKeys.includes("SUPABASE_SERVICE_ROLE_KEY"));
    const raw = readFileSync(envFile, "utf8");
    assert.ok(raw.includes('SMTP_FROM="Hivra Support #1 <support@example.com>"'));
    const parsed = parseEnvText(raw);
    assert.equal(parsed.SMTP_FROM, "Hivra Support #1 <support@example.com>");
    assert.ok(parsed.POSTGREST_JWT_SECRET.length >= 32);

    assert.throws(() => ensureSelfHostEnvFile({ envFile, domain: "bad..domain.com" }));
    assert.throws(() => ensureSelfHostEnvFile({ envFile, domain: "evil.com\nENCRYPTION_KEY=00" }));
    assert.throws(() => ensureSelfHostEnvFile({ envFile, image: "bad image\nKEY=1" }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureSelfHostEnvFile preserves custom port/image when omitted and updates them when explicit", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-secrets-override-"));
  try {
    const envFile = path.join(dir, ".env");
    ensureSelfHostEnvFile({
      envFile,
      port: 3456,
      image: "ghcr.io/ashneil12/hivra:v0.1.0",
    });
    const first = parseEnvText(readFileSync(envFile, "utf8"));
    assert.equal(first.HIVRA_PORT, "3456");
    assert.equal(first.HIVRA_IMAGE, "ghcr.io/ashneil12/hivra:v0.1.0");
    assert.equal(first.NEXT_PUBLIC_APP_URL, "http://127.0.0.1:3456");

    // Re-run without port/image: custom values must be preserved.
    ensureSelfHostEnvFile({ envFile });
    const preserved = parseEnvText(readFileSync(envFile, "utf8"));
    assert.equal(preserved.HIVRA_PORT, "3456");
    assert.equal(preserved.HIVRA_IMAGE, "ghcr.io/ashneil12/hivra:v0.1.0");
    assert.equal(preserved.NEXT_PUBLIC_APP_URL, "http://127.0.0.1:3456");
    assert.equal(preserved.POSTGRES_PASSWORD, first.POSTGRES_PASSWORD);

    // Re-run with explicit overrides: port/image update while secrets stay intact.
    ensureSelfHostEnvFile({
      envFile,
      port: 4100,
      image: "ghcr.io/ashneil12/hivra:v0.2.0",
    });
    const updated = parseEnvText(readFileSync(envFile, "utf8"));
    assert.equal(updated.HIVRA_PORT, "4100");
    assert.equal(updated.HIVRA_IMAGE, "ghcr.io/ashneil12/hivra:v0.2.0");
    assert.equal(updated.NEXT_PUBLIC_APP_URL, "http://127.0.0.1:4100");
    assert.equal(updated.POSTGRES_PASSWORD, first.POSTGRES_PASSWORD);
    assert.equal(updated.SUPABASE_SERVICE_ROLE_KEY, first.SUPABASE_SERVICE_ROLE_KEY);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureSelfHostEnvFile escapes $ for Compose safety, replaces short HIVRA_LOCAL_JWT_SECRET, and preserves setup-code flag", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-secrets-wave8-"));
  try {
    const envFile = path.join(dir, ".env");
    writeFileSync(
      envFile,
      [
        "HIVRA_LOCAL_JWT_SECRET=short",
        "HIVRA_DOMAIN=panel.example.com",
        "HIVRA_SETUP_CODE_REQUIRED=1",
        "HIVRA_OPERATOR_PASSWORD_HASH='scrypt$salt$digest'",
      ].join("\n") + "\n",
      "utf8",
    );
    const res = ensureSelfHostEnvFile({ envFile });
    assert.ok(res.generatedKeys.includes("HIVRA_LOCAL_JWT_SECRET"));
    const raw = readFileSync(envFile, "utf8");
    assert.ok(raw.includes('HIVRA_OPERATOR_PASSWORD_HASH="scrypt\\$salt\\$digest"'));
    const parsed = parseEnvText(raw);
    assert.equal(parsed.HIVRA_OPERATOR_PASSWORD_HASH, "scrypt$salt$digest");
    assert.ok(parsed.HIVRA_LOCAL_JWT_SECRET.length >= 32);
    assert.equal(parsed.HIVRA_SETUP_CODE_REQUIRED, "1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureSelfHostEnvFile preserves existing HIVRA_SETUP_CODE_REQUIRED unless explicitly overridden", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-secrets-setup-code-"));
  try {
    const envFile = path.join(dir, ".env");
    writeFileSync(envFile, "HIVRA_SETUP_CODE_REQUIRED=1\n", "utf8");

    // Re-running without setupCodeRequired must preserve HIVRA_SETUP_CODE_REQUIRED=1
    ensureSelfHostEnvFile({ envFile, port: 3200 });
    const preserved = parseEnvText(readFileSync(envFile, "utf8"));
    assert.equal(preserved.HIVRA_SETUP_CODE_REQUIRED, "1");

    // Explicit setupCodeRequired="0" overrides existing value
    ensureSelfHostEnvFile({ envFile, setupCodeRequired: "0" });
    const overridden = parseEnvText(readFileSync(envFile, "utf8"));
    assert.equal(overridden.HIVRA_SETUP_CODE_REQUIRED, "0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
