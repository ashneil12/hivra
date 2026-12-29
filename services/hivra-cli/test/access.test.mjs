import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCli } from "../src/cli.mjs";
import { saveCliConfig } from "../src/config.mjs";
import {
  ACCESS_HELP_TEXT,
  ATTESTATION_HELP_TEXT,
  parseAccessScopes,
  parseAccessTtlSeconds,
  verifyAttestationOffline,
} from "../src/access.mjs";

const COMPUTER_ID = "11111111-1111-4111-8111-111111111111";
const GRANT_ID = "22222222-2222-4222-8222-222222222222";
const LUKS_UUID = "33333333-3333-4333-8333-333333333333";
const FORBIDDEN_PUBLIC_REGEX = /\b(?:gvisor|runsc|proxmox|vercel)\b/i;

function makeBufferStream() {
  let buf = "";
  return {
    write(chunk) {
      buf += String(chunk);
    },
    toString() {
      return buf;
    },
  };
}

function makeTempStateDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hivra-access-cli-test-"));
}

function mockJsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    async json() {
      return body;
    },
  };
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function makeSignedTier1Posture(instanceId) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const guestPublicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const guestPubkeySha256 = createHash("sha256")
    .update(publicKey.export({ type: "spki", format: "der" }))
    .digest("hex");
  const payload = {
    lockdownVersion: 1,
    instanceId,
    recordedAt: "2026-12-29T06:00:00.000Z",
    luksActive: true,
    luksUuid: LUKS_UUID,
    sshKeysPurged: true,
    cloudInitDisabled: true,
    qgaExecDisabled: true,
    serialConsoleDisabled: true,
    accessdSha256: "a".repeat(64),
    guestPubkeySha256,
  };
  const guestSig = cryptoSign(
    null,
    Buffer.from(`hivra-lockdown-receipt-v1\0${canonicalJson(payload)}`, "utf8"),
    privateKey,
  ).toString("base64url");
  return {
    instanceId,
    targetType: "computer",
    encryptionTier: "standard-encrypted",
    encryptedAtRest: true,
    zeroStandingAccess: true,
    hardwareMemoryEncryption: false,
    lockdownVerified: true,
    guestPubkeySha256,
    guestPublicKeyPem,
    lockdownReceipt: { payload, guestSig },
  };
}

test("access and attestation help text contain zero forbidden runtime strings or em-dashes", async () => {
  assert.equal(FORBIDDEN_PUBLIC_REGEX.test(ACCESS_HELP_TEXT), false);
  assert.equal(FORBIDDEN_PUBLIC_REGEX.test(ATTESTATION_HELP_TEXT), false);
  assert.equal(ACCESS_HELP_TEXT.includes("—"), false);
  assert.equal(ATTESTATION_HELP_TEXT.includes("—"), false);

  const stdout = makeBufferStream();
  const stderr = makeBufferStream();
  const code = await runCli(["access", "--help"], {
    stdout,
    stderr,
    cliDir: makeTempStateDir(),
  });
  assert.equal(code, 0);
  assert.match(stdout.toString(), /hivra access grant/);

  const attOut = makeBufferStream();
  const attCode = await runCli(["attestation", "--help"], {
    stdout: attOut,
    stderr,
    cliDir: makeTempStateDir(),
  });
  assert.equal(attCode, 0);
  assert.match(attOut.toString(), /hivra attestation verify/);
});

test("parseAccessTtlSeconds and parseAccessScopes enforce spec bounds and closed enum", () => {
  assert.deepEqual(parseAccessTtlSeconds("5m"), { ok: true, ttlSeconds: 300 });
  assert.deepEqual(parseAccessTtlSeconds("30m"), { ok: true, ttlSeconds: 1800 });
  assert.deepEqual(parseAccessTtlSeconds("4h"), { ok: true, ttlSeconds: 14400 });
  assert.equal(parseAccessTtlSeconds("4m").ok, false);
  assert.equal(parseAccessTtlSeconds("5h").ok, false);
  assert.equal(parseAccessTtlSeconds("299").ok, false);
  assert.equal(parseAccessTtlSeconds("14401").ok, false);

  assert.deepEqual(parseAccessScopes(["logs:read,files:read", "network:diag"]), {
    ok: true,
    scopes: ["logs:read", "files:read", "network:diag"],
  });
  assert.equal(parseAccessScopes("root:all").ok, false);
  assert.equal(parseAccessScopes([]).ok, false);
});

test("hivra access grant creates pending_approval request, supports --sandbox and --json, and rejects invalid ttl/scope locally", async () => {
  const calls = [];
  const opened = [];
  const fetchImpl = async (url, init) => {
    assert.equal(init.redirect, "error");
    calls.push({ url, method: init.method, body: JSON.parse(init.body) });
    return mockJsonResponse(
      {
        grantId: GRANT_ID,
        status: "pending_approval",
        approvalUrl: `https://hivra.cloud/dashboard/agent/${COMPUTER_ID}?tab=security&approveGrant=${GRANT_ID}`,
        approvalExpiresAt: "2026-12-29T07:15:00.000Z",
      },
      202,
    );
  };

  const stdout = makeBufferStream();
  const stderr = makeBufferStream();
  const code = await runCli(
    [
      "access",
      "grant",
      COMPUTER_ID,
      "--sandbox",
      "--scope",
      "logs:read,shell:interactive",
      "--ttl",
      "30m",
      "--for",
      "Hivra Support",
      "--reason",
      "Debug failing build",
      "--json",
    ],
    {
      stdout,
      stderr,
      cliDir: makeTempStateDir(),
      env: { HIVRA_HUB_URL: "https://hivra.cloud", HIVRA_TOKEN: `hvu_${"a".repeat(32)}` },
      fetchImpl,
      openBrowserImpl: (url) => {
        opened.push(url);
        return true;
      },
    },
  );

  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://hivra.cloud/api/v1/sandboxes/${COMPUTER_ID}/access-grants`);
  assert.deepEqual(calls[0].body, {
    mode: "pending_approval",
    scopes: ["logs:read", "shell:interactive"],
    ttlSeconds: 1800,
    granteeType: "hivra_support",
    granteeLabel: "Hivra Support",
    reason: "Debug failing build",
  });
  const parsed = JSON.parse(stdout.toString());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.status, "pending_approval");
  assert.equal(opened.length, 0); // --json does not auto-open browser

  // Invalid TTL fails locally before network call
  const badOut = makeBufferStream();
  const badCode = await runCli(
    [
      "access",
      "grant",
      COMPUTER_ID,
      "--scope",
      "logs:read",
      "--ttl",
      "9h",
      "--for",
      "Support",
      "--reason",
      "Too long",
      "--json",
    ],
    {
      stdout: badOut,
      stderr,
      cliDir: makeTempStateDir(),
      env: { HIVRA_HUB_URL: "https://hivra.cloud", HIVRA_TOKEN: `hvu_${"a".repeat(32)}` },
      fetchImpl,
    },
  );
  assert.equal(badCode, 1);
  assert.equal(JSON.parse(badOut.toString()).code, "invalid_ttl");
  assert.equal(calls.length, 1);
});

test("hivra access list, revoke, and log --verify handle verified and tampered chains cleanly", async () => {
  const env = { HIVRA_HUB_URL: "https://hivra.cloud", HIVRA_TOKEN: `hvu_${"a".repeat(32)}` };
  const cliDir = makeTempStateDir();

  // List
  const listOut = makeBufferStream();
  const listCode = await runCli(["access", "list", COMPUTER_ID, "--json"], {
    stdout: listOut,
    stderr: makeBufferStream(),
    cliDir,
    env,
    fetchImpl: async (url) => {
      assert.equal(url, `https://hivra.cloud/api/v1/computers/${COMPUTER_ID}/access-grants`);
      return mockJsonResponse({
        instanceId: COMPUTER_ID,
        grants: [{ grantId: GRANT_ID, status: "active", scopes: ["logs:read"], grantee: { label: "Support" } }],
      });
    },
  });
  assert.equal(listCode, 0);
  assert.equal(JSON.parse(listOut.toString()).grants.length, 1);

  // Revoke
  const revOut = makeBufferStream();
  const revCode = await runCli(["access", "revoke", GRANT_ID, "--json"], {
    stdout: revOut,
    stderr: makeBufferStream(),
    cliDir,
    env,
    fetchImpl: async (url, init) => {
      assert.equal(url, `https://hivra.cloud/api/v1/access-grants/${GRANT_ID}`);
      assert.equal(init.method, "DELETE");
      return mockJsonResponse({
        grantId: GRANT_ID,
        status: "revoked",
        sessionsTerminated: 1,
        revokedAt: "2026-12-29T07:05:00.000Z",
      });
    },
  });
  assert.equal(revCode, 0);
  assert.equal(JSON.parse(revOut.toString()).sessionsTerminated, 1);

  // Log --verify PASS -> exit 0
  const logOkOut = makeBufferStream();
  const logOkCode = await runCli(["access", "log", COMPUTER_ID, "--verify", "--json"], {
    stdout: logOkOut,
    stderr: makeBufferStream(),
    cliDir,
    env,
    fetchImpl: async (url) => {
      assert.equal(url, `https://hivra.cloud/api/v1/computers/${COMPUTER_ID}/access-log?verify=true`);
      return mockJsonResponse({
        instanceId: COMPUTER_ID,
        encryptionTier: "standard-encrypted",
        staffAccessCount: 0,
        breakGlassSessions: 0,
        chainVerification: { verified: true, valid: true, entryCount: 2, latestSeq: 2 },
        events: [],
      });
    },
  });
  assert.equal(logOkCode, 0);
  assert.equal(JSON.parse(logOkOut.toString()).ok, true);

  // Log --verify TAMPERED -> exit 1
  const logBadOut = makeBufferStream();
  const logBadCode = await runCli(["access", "log", COMPUTER_ID, "--verify", "--json"], {
    stdout: logBadOut,
    stderr: makeBufferStream(),
    cliDir,
    env,
    fetchImpl: async () =>
      mockJsonResponse({
        instanceId: COMPUTER_ID,
        encryptionTier: "standard-encrypted",
        staffAccessCount: 0,
        breakGlassSessions: 0,
        chainVerification: {
          verified: true,
          valid: false,
          entryCount: 2,
          brokenAtSeq: 2,
          reason: "Entry hash mismatch at seq 2.",
        },
        events: [],
      }),
  });
  assert.equal(logBadCode, 1);
  assert.equal(JSON.parse(logBadOut.toString()).ok, false);
});

test("hivra attestation verify verifies Tier 1 Ed25519 receipt offline and fails closed on tampering, Tier 2 debug bit, or legacy storage", async () => {
  const env = { HIVRA_HUB_URL: "https://hivra.cloud", HIVRA_TOKEN: `hvu_${"a".repeat(32)}` };
  const cliDir = makeTempStateDir();
  const validPosture = makeSignedTier1Posture(COMPUTER_ID);

  const okOut = makeBufferStream();
  const okCode = await runCli(["attestation", "verify", COMPUTER_ID, "--json"], {
    stdout: okOut,
    stderr: makeBufferStream(),
    cliDir,
    env,
    fetchImpl: async (url) => {
      assert.equal(url, `https://hivra.cloud/api/v1/computers/${COMPUTER_ID}/attestation`);
      return mockJsonResponse(validPosture);
    },
  });
  assert.equal(okCode, 0);
  assert.equal(JSON.parse(okOut.toString()).offlineVerification.valid, true);

  // Tamper with lockdown receipt payload -> offline Ed25519 verification MUST fail (exit 1)
  const tamperedPosture = structuredClone(validPosture);
  tamperedPosture.lockdownReceipt.payload.accessdSha256 = "f".repeat(64);
  const badOut = makeBufferStream();
  const badCode = await runCli(["attestation", "verify", COMPUTER_ID, "--json"], {
    stdout: badOut,
    stderr: makeBufferStream(),
    cliDir,
    env,
    fetchImpl: async () => mockJsonResponse(tamperedPosture),
  });
  assert.equal(badCode, 1);
  assert.equal(JSON.parse(badOut.toString()).offlineVerification.valid, false);

  // Cross-instance receipt transplant: valid signed receipt for instance B returned for `verify <instanceA>` MUST fail closed
  const OTHER_INSTANCE_ID = "99999999-9999-4999-8999-999999999999";
  const otherInstancePosture = makeSignedTier1Posture(OTHER_INSTANCE_ID);
  const transplantOut = makeBufferStream();
  const transplantCode = await runCli(["attestation", "verify", COMPUTER_ID, "--json"], {
    stdout: transplantOut,
    stderr: makeBufferStream(),
    cliDir,
    env,
    fetchImpl: async () => mockJsonResponse(otherInstancePosture),
  });
  assert.equal(transplantCode, 1);
  assert.equal(JSON.parse(transplantOut.toString()).offlineVerification.valid, false);

  // Missing lockdownReceipt / guestPublicKeyPem / guestPubkeySha256 MUST fail closed even if server claims lockdownVerified: true
  const missingReceipt = verifyAttestationOffline(
    {
      ...validPosture,
      lockdownReceipt: null,
      lockdownVerified: true,
    },
    { expectedInstanceId: COMPUTER_ID },
  );
  assert.equal(missingReceipt.valid, false);

  const missingPubkey = verifyAttestationOffline(
    {
      ...validPosture,
      guestPublicKeyPem: null,
      lockdownVerified: true,
    },
    { expectedInstanceId: COMPUTER_ID },
  );
  assert.equal(missingPubkey.valid, false);

  const missingPin = verifyAttestationOffline(
    {
      ...validPosture,
      guestPubkeySha256: "",
      lockdownVerified: true,
    },
    { expectedInstanceId: COMPUTER_ID },
  );
  assert.equal(missingPin.valid, false);

  // Tier 2 with debugDisabled=false or invalid verifiedAt fails offline; valid Tier 2 notes quote status honestly
  const tier2Debug = verifyAttestationOffline(
    {
      ...validPosture,
      encryptionTier: "confidential-sev-snp",
      attestationVerified: true,
      attestation: {
        hardware: "amd-sev-snp",
        verifiedAt: "2026-12-29T06:01:00.000Z",
        debugDisabled: false,
        measurementDigest: "c".repeat(96),
        rawQuoteBase64: "R".repeat(64),
      },
    },
    { expectedInstanceId: COMPUTER_ID },
  );
  assert.equal(tier2Debug.valid, false);

  const tier2MissingVerifiedAt = verifyAttestationOffline(
    {
      ...validPosture,
      encryptionTier: "confidential-sev-snp",
      attestationVerified: true,
      attestation: {
        hardware: "amd-sev-snp",
        verifiedAt: null,
        debugDisabled: true,
        measurementDigest: "c".repeat(96),
        rawQuoteBase64: "R".repeat(64),
      },
    },
    { expectedInstanceId: COMPUTER_ID },
  );
  assert.equal(tier2MissingVerifiedAt.valid, false);

  const tier2Ok = verifyAttestationOffline(
    {
      ...validPosture,
      encryptionTier: "confidential-sev-snp",
      attestationVerified: true,
      attestation: {
        hardware: "amd-sev-snp",
        verifiedAt: "2026-12-29T06:01:00.000Z",
        debugDisabled: true,
        measurementDigest: "c".repeat(96),
        rawQuoteBase64: "R".repeat(64),
      },
    },
    { expectedInstanceId: COMPUTER_ID },
  );
  assert.equal(tier2Ok.valid, true);
  assert.equal(tier2Ok.tier2QuoteVerifiedOffline, false);

  // Legacy unencrypted fails offline
  const legacy = verifyAttestationOffline({
    instanceId: COMPUTER_ID,
    encryptionTier: "legacy-unencrypted",
    encryptedAtRest: false,
    lockdownVerified: false,
  });
  assert.equal(legacy.valid, false);
});

test("Stage 1 security guards: access CLI isolates saved token by origin, refuses non-loopback http://, and refuses cross-origin approvalUrl browser open", async () => {
  const cliDir = makeTempStateDir();
  saveCliConfig({ url: "https://hivra.cloud", token: `hvu_${"z".repeat(32)}` }, cliDir);

  let called = 0;
  const fetchImpl = async () => {
    called += 1;
    return mockJsonResponse({});
  };

  // Saved token for hivra.cloud must NOT be sent to a different --url origin
  const crossOut = makeBufferStream();
  const crossCode = await runCli(
    ["access", "list", COMPUTER_ID, "--url", "https://other.example", "--json"],
    { stdout: crossOut, stderr: makeBufferStream(), cliDir, env: {}, fetchImpl },
  );
  assert.equal(crossCode, 1);
  assert.equal(called, 0);

  // Plaintext non-loopback http:// must be refused
  const httpOut = makeBufferStream();
  const httpCode = await runCli(
    ["access", "list", COMPUTER_ID, "--url", "http://remote.example", "--json"],
    {
      stdout: httpOut,
      stderr: makeBufferStream(),
      cliDir,
      env: { HIVRA_TOKEN: `hvu_${"z".repeat(32)}` },
      fetchImpl,
    },
  );
  assert.equal(httpCode, 1);
  assert.equal(called, 0);

  // Cross-origin approvalUrl must NOT be passed to openBrowserImpl
  const opened = [];
  const hijackCode = await runCli(
    [
      "access",
      "grant",
      COMPUTER_ID,
      "--scope",
      "logs:read",
      "--for",
      "Support",
      "--reason",
      "Check approval origin guard",
    ],
    {
      stdout: makeBufferStream(),
      stderr: makeBufferStream(),
      cliDir,
      env: { HIVRA_HUB_URL: "https://hivra.cloud", HIVRA_TOKEN: `hvu_${"z".repeat(32)}` },
      fetchImpl: async () =>
        mockJsonResponse(
          {
            grantId: GRANT_ID,
            status: "pending_approval",
            approvalUrl: "https://evil.example/phish",
            approvalExpiresAt: "2026-12-29T07:15:00.000Z",
          },
          202,
        ),
      openBrowserImpl: (url) => {
        opened.push(url);
        return true;
      },
    },
  );
  assert.equal(hijackCode, 0);
  assert.equal(opened.length, 0);
});
