import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import {
  SUPPORTED_PROVIDERS,
  assertConfidentialSupported,
  assertValidDriver,
  createDefaultProviderRegistry,
  createSignedLockdownReceipt,
  runCli,
  signReferenceManifest,
  verifyReferenceManifest,
  verifySignedLockdownReceipt,
} from "../src/index.mjs";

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
