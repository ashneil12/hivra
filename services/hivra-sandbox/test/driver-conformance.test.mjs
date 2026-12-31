import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import {
  AUDIT_CHAIN_GENESIS_PREV_HASH,
  SUPPORTED_PROVIDERS,
  assertConfidentialSupported,
  assertValidDriver,
  createDefaultProviderRegistry,
  createSignedAuditEntry,
  createSignedLockdownReceipt,
  runCli,
  signReferenceManifest,
  verifyReferenceManifest,
  verifySignedLockdownReceipt,
} from "../src/index.mjs";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN_PATH = path.join(PKG_ROOT, "bin/hivra-sandbox.mjs");

test("all 6 provider drivers satisfy the SandboxProviderDriver conformance contract", () => {
  const registry = createDefaultProviderRegistry();
  const list = registry.list();
  assert.deepEqual(
    list.map((c) => c.provider).sort(),
    [...SUPPORTED_PROVIDERS].sort(),
  );

  for (const cap of list) {
    const driver = registry.get(cap.provider);
    assertValidDriver(driver);
    assert.equal(cap.encryptionAtRest, "luks2-volume");
    assert.equal(cap.zeroStandingAccess, true);
    assert.ok(cap.confidentialModes.includes("none"));
  }

  // baremetal alias resolves cleanly to proxmox
  assert.equal(registry.get("baremetal").capabilities.provider, "proxmox");

  // Hetzner & DigitalOcean fail closed on confidential requests
  assert.throws(
    () => assertConfidentialSupported(registry.get("hetzner"), "sev-snp"),
    (err) => err.code === "capability_unsupported",
  );
  assert.throws(
    () => assertConfidentialSupported(registry.get("digitalocean"), "tdx"),
    (err) => err.code === "capability_unsupported",
  );

  // AWS supports sev-snp, rejects tdx; GCP/Proxmox/Hivra-Cloud support both
  assert.equal(assertConfidentialSupported(registry.get("aws"), "sev-snp"), "amd-sev-snp");
  assert.throws(
    () => assertConfidentialSupported(registry.get("aws"), "tdx"),
    (err) => err.code === "capability_unsupported",
  );
  assert.equal(assertConfidentialSupported(registry.get("gcp"), "tdx"), "intel-tdx");
  assert.equal(assertConfidentialSupported(registry.get("proxmox"), "sev-snp"), "amd-sev-snp");
  assert.equal(assertConfidentialSupported(registry.get("hivra-cloud"), "tdx"), "intel-tdx");
});

test("CLI providers --json and offline Tier 1 lockdown receipt attestation verify work end-to-end", async () => {
  let stdout = "";
  const code = await runCli(["--json", "providers"], {
    io: { stdout: (s) => { stdout += s; }, stderr: () => {} },
  });
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.providers.length, 6);

  // access list subcommand invokes driver.listBreakGlass cleanly
  let listOut = "";
  const listCode = await runCli(["access", "list", "11111111-1111-4111-8111-111111111111", "--json"], {
    io: { stdout: (s) => { listOut += s; }, stderr: () => {} },
    registry: {
      get: () => ({
        listBreakGlass: async () => ({ grants: [] }),
      }),
    },
  });
  assert.equal(listCode, 0);
  assert.equal(JSON.parse(listOut).ok, true);

  // Offline Tier 1 Lockdown Receipt verification via CLI
  const guestKeys = generateKeyPairSync("ed25519");
  const instanceId = "11111111-1111-4111-8111-111111111111";
  const signed = createSignedLockdownReceipt(
    {
      instanceId,
      luksActive: true,
      luksUuid: "22222222-2222-4222-8222-222222222222",
      sshKeysPurged: true,
      cloudInitDisabled: true,
      qgaExecDisabled: true,
      serialConsoleDisabled: true,
      accessdSha256: "a".repeat(64),
    },
    guestKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-sbx-cli-"));
  try {
    const receiptPath = path.join(tmp, "lockdown.json");
    fs.writeFileSync(receiptPath, JSON.stringify(signed));
    let verifyOut = "";
    const vCode = await runCli(
      ["attestation", "verify", instanceId, "--receipt", receiptPath, "--json"],
      { io: { stdout: (s) => { verifyOut += s; }, stderr: () => {} } },
    );
    assert.equal(vCode, 0);
    const vJson = JSON.parse(verifyOut);
    assert.equal(vJson.ok, true);
    assert.equal(vJson.tier, "standard-encrypted");

    // Also accepts GET /api/v1/sandboxes/[id]/attestation shape ({ lockdownReceipt, guestPublicKeyPem })
    const apiShapePath = path.join(tmp, "attestation-api.json");
    fs.writeFileSync(
      apiShapePath,
      JSON.stringify({ lockdownReceipt: signed.receipt, guestPublicKeyPem: signed.guestPublicKeyPem }),
    );
    let apiVerifyOut = "";
    const apiVerifyCode = await runCli(
      ["attestation", "verify", instanceId, "--receipt", apiShapePath, "--json"],
      { io: { stdout: (s) => { apiVerifyOut += s; }, stderr: () => {} } },
    );
    assert.equal(apiVerifyCode, 0);
    assert.equal(JSON.parse(apiVerifyOut).ok, true);

    // Non-canonical base64url signatures (e.g. trailing '=' padding or '+'/'/' chars) fail closed
    const paddedReceipt = {
      ...signed.receipt,
      guestSig: `${signed.receipt.guestSig}=`,
    };
    assert.equal(
      verifySignedLockdownReceipt(paddedReceipt, signed.guestPublicKeyPem, { instanceId }).valid,
      false,
    );
    const relKeys = generateKeyPairSync("ed25519");
    const signedManifest = signReferenceManifest(
      {
        version: 1,
        publishedAt: "2026-12-29T00:00:00.000Z",
        expiresAt: "2027-01-29T00:00:00.000Z",
        hardware: "amd-sev-snp",
        measurements: ["a".repeat(96)],
      },
      relKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    );
    const relPubPem = relKeys.publicKey.export({ type: "spki", format: "pem" }).toString();
    assert.equal(
      verifyReferenceManifest(
        { ...signedManifest, releaseSig: `${signedManifest.releaseSig}=` },
        [relPubPem],
        new Date("2026-12-29T08:00:00.000Z"),
      ).valid,
      false,
    );

    // Wrong instance ID fails closed
    let badOut = "";
    const badCode = await runCli(
      ["attestation", "verify", "33333333-3333-4333-8333-333333333333", "--receipt", receiptPath, "--json"],
      { io: { stdout: (s) => { badOut += s; }, stderr: () => {} } },
    );
    assert.equal(badCode, 1);
    assert.equal(JSON.parse(badOut).ok, false);

    // Tier 2 -> Tier 1 downgrade refused when --release-key is supplied
    const dummyKeyPath = path.join(tmp, "rel.pem");
    fs.writeFileSync(dummyKeyPath, signed.guestPublicKeyPem);
    let downgradeOut = "";
    const downgradeCode = await runCli(
      ["attestation", "verify", instanceId, "--receipt", receiptPath, "--release-key", dummyKeyPath, "--json"],
      { io: { stdout: (s) => { downgradeOut += s; }, stderr: () => {} } },
    );
    assert.equal(downgradeCode, 1);
    assert.equal(JSON.parse(downgradeOut).ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI ergonomics: --version, --help, tiers, offline audit verify, strict exit code 2, symlinked bin, and EPIPE safety", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"));

  // 1. --version / -v / version (human + --json)
  for (const args of [["--version"], ["-v"], ["version"]]) {
    let out = "";
    let err = "";
    const code = await runCli(args, { io: { stdout: (s) => { out += s; }, stderr: (s) => { err += s; } } });
    assert.equal(code, 0, `expected exit 0 for ${args.join(" ")}`);
    assert.equal(err, "");
    assert.equal(out.trim(), `hivra-sandbox v${pkg.version}`);
  }
  {
    let out = "";
    const code = await runCli(["--version", "--json"], { io: { stdout: (s) => { out += s; }, stderr: () => {} } });
    assert.equal(code, 0);
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.name, "hivra-sandbox");
    assert.equal(parsed.version, pkg.version);
  }

  // 2. Human-readable providers & tiers (honest Tier 1 vs Tier 2 matrix)
  {
    let out = "";
    const code = await runCli(["providers"], { io: { stdout: (s) => { out += s; }, stderr: () => {} } });
    assert.equal(code, 0);
    assert.match(out, /hetzner/i);
    assert.match(out, /aws/i);
    assert.match(out, /amd-sev-snp/i);
    assert.match(out, /intel-tdx/i);
    assert.ok(!out.trim().startsWith("{"), "plain providers output should be human-readable, not raw JSON");
  }
  {
    let out = "";
    const code = await runCli(["tiers", "--json"], { io: { stdout: (s) => { out += s; }, stderr: () => {} } });
    assert.equal(code, 0);
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.tiers.length, 3);
    const t1 = parsed.tiers.find((t) => t.tier === "standard-encrypted");
    const t2Sev = parsed.tiers.find((t) => t.tier === "confidential-sev-snp");
    assert.equal(t1.protectsAgainstHostRootRamInspection, false);
    assert.equal(t1.diskEncryptedAtRest, true);
    assert.equal(t2Sev.protectsAgainstHostRootRamInspection, true);
    assert.equal(t2Sev.hardwareMemoryEncryption, true);
  }
  {
    let out = "";
    const code = await runCli(["tiers"], { io: { stdout: (s) => { out += s; }, stderr: () => {} } });
    assert.equal(code, 0);
    assert.match(out, /standard-encrypted/i);
    assert.match(out, /confidential-sev-snp/i);
    assert.match(out, /confidential-tdx/i);
    assert.match(out, /Zero standing operator access:\s+yes/);
    assert.doesNotMatch(out, /Zero standing operator access:\s+no/);
  }

  // 3. Strict exit code 2 for unknown flags, missing flag values, boolean flag values, unknown commands, and extra args
  const invalidInvocations = [
    ["--unknown-flag"],
    ["-z"],
    ["providers", "--bogus"],
    ["providers", "--json=yes"],
    ["providers", "unexpected-extra"],
    ["create", "--provider"],
    ["create", "--provider", "--ephemeral-shred"],
    ["does-not-exist"],
    ["access", "unknown-sub", "11111111-1111-4111-8111-111111111111"],
    ["attestation", "verify"],
    ["audit", "verify", "11111111-1111-4111-8111-111111111111"],
  ];
  for (const args of invalidInvocations) {
    let out = "";
    let err = "";
    const code = await runCli(args, { io: { stdout: (s) => { out += s; }, stderr: (s) => { err += s; } } });
    assert.equal(code, 2, `expected exit 2 for [${args.join(" ")}], got ${code} (stdout=${out}, stderr=${err})`);
    assert.ok(err.trim().length > 0, `expected stderr message for [${args.join(" ")}]`);

    let jsonOut = "";
    let jsonErr = "";
    const jsonCode = await runCli([...args, "--json"], {
      io: { stdout: (s) => { jsonOut += s; }, stderr: (s) => { jsonErr += s; } },
    });
    assert.equal(jsonCode, 2, `expected exit 2 with --json for [${args.join(" ")}]`);
    assert.equal(jsonErr, "");
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.ok, false);
    assert.ok(typeof parsed.code === "string" && parsed.code.length > 0);
    assert.ok(typeof parsed.error === "string" && parsed.error.length > 0);
  }

  // Missing value before --json still returns structured JSON error with exit 2
  {
    let out = "";
    let err = "";
    const code = await runCli(["create", "--provider", "--json"], {
      io: { stdout: (s) => { out += s; }, stderr: (s) => { err += s; } },
    });
    assert.equal(code, 2);
    assert.equal(err, "");
    assert.equal(JSON.parse(out).ok, false);
  }

  // Secret tokens in error output are redacted cleanly
  {
    let redactOut = "";
    const rCode = await runCli(["create", "--provider", "Bearer supersecrettoken12345", "--json"], {
      io: { stdout: (s) => { redactOut += s; }, stderr: () => {} },
    });
    assert.equal(rCode, 1);
    assert.ok(!redactOut.includes("supersecrettoken12345"), "CLI error output must redact Bearer tokens");
    assert.match(redactOut, /Bearer \[redacted\]/);
  }

  // 4. Offline audit verify <id> --log <file> --guest-pubkey-file <pem> (valid + tampered + wrong instance)
  const guest = generateKeyPairSync("ed25519");
  const guestPriv = guest.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const guestPub = guest.publicKey.export({ type: "spki", format: "pem" }).toString();
  const instanceId = "11111111-1111-4111-8111-111111111111";
  const e1 = createSignedAuditEntry({
    instanceId,
    seq: 1,
    actorClass: "system",
    channel: "lockdown",
    summary: { event: "lockdown_complete" },
    prevHash: AUDIT_CHAIN_GENESIS_PREV_HASH,
    guestPrivateKeyPem: guestPriv,
  });
  const e2 = createSignedAuditEntry({
    instanceId,
    seq: 2,
    actorClass: "break_glass",
    grantId: "bg_demo_1",
    channel: "logs_read",
    summary: { bytes: 256 },
    prevHash: e1.entryHash,
    guestPrivateKeyPem: guestPriv,
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-sbx-audit-cli-"));
  try {
    const pubPath = path.join(tmp, "guest.pub.pem");
    const validLogPath = path.join(tmp, "audit-valid.json");
    const tamperedLogPath = path.join(tmp, "audit-tampered.json");
    fs.writeFileSync(pubPath, guestPub);
    fs.writeFileSync(validLogPath, JSON.stringify({ entries: [e1, e2] }, null, 2));
    fs.writeFileSync(
      tamperedLogPath,
      JSON.stringify({ entries: [e1, { ...e2, summary: { bytes: 999999 } }] }, null, 2),
    );

    let okOut = "";
    const okCode = await runCli(
      ["audit", "verify", instanceId, "--log", validLogPath, "--guest-pubkey-file", pubPath, "--json"],
      { io: { stdout: (s) => { okOut += s; }, stderr: () => {} } },
    );
    assert.equal(okCode, 0);
    const okJson = JSON.parse(okOut);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.valid, true);
    assert.equal(okJson.entryCount, 2);

    let badOut = "";
    const badCode = await runCli(
      ["audit", "verify", instanceId, "--log", tamperedLogPath, "--guest-pubkey-file", pubPath, "--json"],
      { io: { stdout: (s) => { badOut += s; }, stderr: () => {} } },
    );
    assert.equal(badCode, 1);
    const badJson = JSON.parse(badOut);
    assert.equal(badJson.ok, false);
    assert.equal(badJson.valid, false);
    assert.equal(badJson.reason, "entry_hash_mismatch");

    // 5. Symlinked global bin execution (simulates `npm install -g .`)
    const symlinkBin = path.join(tmp, "hivra-sandbox");
    fs.symlinkSync(BIN_PATH, symlinkBin);
    const symVersion = spawnSync(process.execPath, [symlinkBin, "--version", "--json"], { encoding: "utf8" });
    assert.equal(symVersion.status, 0, symVersion.stderr);
    assert.equal(JSON.parse(symVersion.stdout).version, pkg.version);

    const symProviders = spawnSync(process.execPath, [symlinkBin, "providers", "--json"], { encoding: "utf8" });
    assert.equal(symProviders.status, 0, symProviders.stderr);
    assert.equal(JSON.parse(symProviders.stdout).providers.length, 6);

    // 6. EPIPE safety when downstream consumer closes stdout early
    const epipeResult = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [BIN_PATH, "--help"], {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
      });
      let errBuf = "";
      child.stderr.on("data", (chunk) => {
        errBuf += chunk.toString("utf8");
      });
      child.stdout.once("data", () => {
        child.stdout.destroy();
      });
      child.on("error", reject);
      child.on("close", (code, signal) => resolve({ code, signal, stderr: errBuf }));
    });
    assert.equal(epipeResult.code, 0, `expected clean exit 0 on EPIPE, got code=${epipeResult.code} signal=${epipeResult.signal} stderr=${epipeResult.stderr}`);
    assert.equal(epipeResult.signal, null);
    assert.ok(!/EPIPE|Unhandled|Error:/i.test(epipeResult.stderr), `unexpected EPIPE stderr: ${epipeResult.stderr}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
