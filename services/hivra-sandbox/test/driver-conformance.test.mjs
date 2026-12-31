import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { test } from "node:test";
import {
  AUDIT_CHAIN_GENESIS_PREV_HASH,
  SUPPORTED_PROVIDERS,
  assertConfidentialSupported,
  assertValidDriver,
  canonicalJson,
  createDefaultProviderRegistry,
  createSignedAuditEntry,
  createSignedLockdownReceipt,
  redactSecrets,
  runCli,
  signReferenceManifest,
  verifyAuditChain,
  verifyConfidentialReceipt,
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

    // 6. EPIPE safety: closed stdout preserves exit 0 on --help and preserves non-zero exit codes on errors/failures
    const runClosedPipe = (args) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BIN_PATH, ...args], {
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, NODE_NO_WARNINGS: "1" },
        });
        let errBuf = "";
        child.stderr.on("data", (chunk) => {
          errBuf += chunk.toString("utf8");
        });
        child.stdout.destroy();
        child.on("error", reject);
        child.on("close", (code, signal) => resolve({ code, signal, stderr: errBuf }));
      });

    const epipeOk = await runClosedPipe(["--help"]);
    assert.equal(epipeOk.code, 0, `expected clean exit 0 on EPIPE, got code=${epipeOk.code} stderr=${epipeOk.stderr}`);
    assert.equal(epipeOk.signal, null);
    assert.ok(!/EPIPE|Unhandled|cli_error:/i.test(epipeOk.stderr), `unexpected EPIPE stderr: ${epipeOk.stderr}`);

    const epipeInvalid = await runClosedPipe(["--unknown-flag", "--json"]);
    assert.equal(epipeInvalid.code, 2, `expected exit 2 preserved on closed pipe, got ${epipeInvalid.code}`);
    assert.equal(epipeInvalid.signal, null);

    const epipeFailVerify = await runClosedPipe([
      "audit",
      "verify",
      instanceId,
      "--log",
      tamperedLogPath,
      "--guest-pubkey-file",
      pubPath,
      "--json",
    ]);
    assert.equal(epipeFailVerify.code, 1, `expected exit 1 preserved on closed pipe, got ${epipeFailVerify.code}`);
    assert.equal(epipeFailVerify.signal, null);

    // 7. Per-command flag allowlist, Tier 1 pinning vs unpinned notice, Tier 2 rejection of Tier 1 pin flags
    {
      let out = "";
      let err = "";
      const c = await runCli(["providers", "--provider", "hetzner"], {
        io: { stdout: (s) => { out += s; }, stderr: (s) => { err += s; } },
      });
      assert.equal(c, 2);
      assert.match(err, /not supported for "providers"/);
    }
    const lockdownSigned = createSignedLockdownReceipt(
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
      guestPriv,
    );
    const lockdownPath = path.join(tmp, "lockdown-pin.json");
    const otherKeys = generateKeyPairSync("ed25519");
    const otherPubPath = path.join(tmp, "other.pub.pem");
    fs.writeFileSync(lockdownPath, JSON.stringify(lockdownSigned));
    fs.writeFileSync(otherPubPath, otherKeys.publicKey.export({ type: "spki", format: "pem" }).toString());

    // Passing --guest-pubkey-file with wrong key fails closed (never silently ignored)
    {
      let out = "";
      const c = await runCli(
        ["attestation", "verify", instanceId, "--receipt", lockdownPath, "--guest-pubkey-file", otherPubPath, "--json"],
        { io: { stdout: (s) => { out += s; }, stderr: () => {} } },
      );
      assert.equal(c, 1);
      const parsed = JSON.parse(out);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.reason, "guest_pubkey_pin_mismatch");
      assert.equal(parsed.guestPubkeyPinned, true);
    }
    // Passing --guest-pubkey-file with matching key succeeds and marks guestPubkeyPinned: true
    {
      let out = "";
      const c = await runCli(
        ["attestation", "verify", instanceId, "--receipt", lockdownPath, "--guest-pubkey-file", pubPath, "--json"],
        { io: { stdout: (s) => { out += s; }, stderr: () => {} } },
      );
      assert.equal(c, 0);
      const parsed = JSON.parse(out);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.guestPubkeyPinned, true);
    }
    // Unpinned Tier 1 attestation explicitly reports unpinned status in JSON and plain output
    {
      let out = "";
      const c = await runCli(["attestation", "verify", instanceId, "--receipt", lockdownPath], {
        io: { stdout: (s) => { out += s; }, stderr: () => {} },
      });
      assert.equal(c, 0);
      assert.match(out, /unpinned self-signed receipt/);
      assert.match(out, /--guest-pubkey-sha256/);
    }
    // Tier 2 flags reject Tier 1 pin flags loudly with exit 2
    {
      let err = "";
      const c = await runCli(
        [
          "attestation",
          "verify",
          instanceId,
          "--receipt",
          lockdownPath,
          "--release-key",
          pubPath,
          "--guest-pubkey-sha256",
          "a".repeat(64),
        ],
        { io: { stdout: () => {}, stderr: (s) => { err += s; } } },
      );
      assert.equal(c, 2);
      assert.match(err, /not supported/);
    }
    // Malformed guestPublicKeyPem in receipt returns structured invalid_guest_key (exit 1), not cli_error
    {
      const badPemReceipt = path.join(tmp, "bad-pem-receipt.json");
      fs.writeFileSync(badPemReceipt, JSON.stringify({ ...lockdownSigned, guestPublicKeyPem: "not-a-pem" }));
      let out = "";
      const c = await runCli(
        [
          "attestation",
          "verify",
          instanceId,
          "--receipt",
          badPemReceipt,
          "--guest-pubkey-sha256",
          lockdownSigned.guestPubkeySha256,
          "--json",
        ],
        { io: { stdout: (s) => { out += s; }, stderr: () => {} } },
      );
      assert.equal(c, 1);
      const parsed = JSON.parse(out);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.reason, "invalid_guest_key");
    }

    // 8. Bounded regular-file reads refuse symlinks, directories, and oversized files with exit 2
    {
      const receiptLink = path.join(tmp, "receipt-link.json");
      fs.symlinkSync(lockdownPath, receiptLink);
      let err = "";
      const cLink = await runCli(["attestation", "verify", instanceId, "--receipt", receiptLink], {
        io: { stdout: () => {}, stderr: (s) => { err += s; } },
      });
      assert.equal(cLink, 2);
      assert.match(err, /symlink/i);

      let errDir = "";
      const cDir = await runCli(["attestation", "verify", instanceId, "--receipt", tmp], {
        io: { stdout: () => {}, stderr: (s) => { errDir += s; } },
      });
      assert.equal(cDir, 2);
      assert.match(errDir, /regular file/i);

      const hugeKeyPath = path.join(tmp, "huge.pem");
      fs.writeFileSync(hugeKeyPath, "A".repeat(70 * 1024));
      let errHuge = "";
      const cHuge = await runCli(
        ["audit", "verify", instanceId, "--log", validLogPath, "--guest-pubkey-file", hugeKeyPath],
        { io: { stdout: () => {}, stderr: (s) => { errHuge += s; } } },
      );
      assert.equal(cHuge, 2);
      assert.match(errHuge, /maximum allowed size/i);
    }

    // 9. Empty offline audit log fails closed and invalid guest key fails even on empty array
    {
      assert.equal(verifyAuditChain([], "not-a-valid-pem", instanceId).reason, "invalid_guest_key");
      const emptyLogPath = path.join(tmp, "audit-empty.json");
      fs.writeFileSync(emptyLogPath, JSON.stringify({ entries: [] }));
      let out = "";
      const c = await runCli(
        ["audit", "verify", instanceId, "--log", emptyLogPath, "--guest-pubkey-file", pubPath, "--json"],
        { io: { stdout: (s) => { out += s; }, stderr: () => {} } },
      );
      assert.equal(c, 1);
      const parsed = JSON.parse(out);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.reason, "empty_audit_chain");
    }

    // 10. Extra args on --version / --help rejected with exit 2 and redacted; access grant invalid scope/ttl -> exit 2; --json after -- ignored; help includes hivra.cloud
    {
      let err = "";
      const cVer = await runCli(["--version", "Bearer secret123456789"], {
        io: { stdout: () => {}, stderr: (s) => { err += s; } },
      });
      assert.equal(cVer, 2);
      assert.ok(!err.includes("secret123456789"));
      assert.match(err, /Bearer \[redacted\]/);

      let errHelp = "";
      const cHelp = await runCli(["help", "extra"], {
        io: { stdout: () => {}, stderr: (s) => { errHelp += s; } },
      });
      assert.equal(cHelp, 2);
      assert.match(errHelp, /Unexpected extra/);

      let errScope = "";
      const cScope = await runCli(
        ["access", "grant", instanceId, "--scope", "root:all", "--reason", "test"],
        { io: { stdout: () => {}, stderr: (s) => { errScope += s; } } },
      );
      assert.equal(cScope, 2);
      assert.match(errScope, /Invalid scope/);

      let outDash = "";
      let errDash = "";
      const cDash = await runCli(["providers", "--", "--json"], {
        io: { stdout: (s) => { outDash += s; }, stderr: (s) => { errDash += s; } },
      });
      assert.equal(cDash, 2);
      assert.equal(outDash, "");
      assert.match(errDash, /Unexpected extra/);

      let helpOut = "";
      assert.equal(await runCli(["--help"], { io: { stdout: (s) => { helpOut += s; }, stderr: () => {} } }), 0);
      assert.match(helpOut, /https:\/\/hivra\.cloud/);

      // Subcommand --help works cleanly (exit 0)
      let subHelpOut = "";
      assert.equal(
        await runCli(["providers", "--help"], { io: { stdout: (s) => { subHelpOut += s; }, stderr: () => {} } }),
        0,
      );
      assert.match(subHelpOut, /Usage:/);
    }

    // 11. access grant --ttl enforces 300s..14400s finite integer bounds (exit 2)
    for (const badTtl of ["0s", "299s", "5h", `${"9".repeat(400)}s`]) {
      let errTtl = "";
      const cTtl = await runCli(
        ["access", "grant", instanceId, "--scope", "logs:read", "--ttl", badTtl, "--reason", "check"],
        { io: { stdout: () => {}, stderr: (s) => { errTtl += s; } } },
      );
      assert.equal(cTtl, 2, `expected exit 2 for --ttl ${badTtl}, got ${cTtl}`);
      assert.ok(errTtl.trim().length > 0);
    }

    // 12. Duplicate value flags and malformed JSON files return exit 2; untrusted JSON type coercion fails closed without throwing
    {
      let dupErr = "";
      const cDup = await runCli(
        [
          "attestation",
          "verify",
          instanceId,
          "--receipt",
          lockdownPath,
          "--guest-pubkey-sha256",
          "a".repeat(64),
          "--guest-pubkey-sha256",
          "b".repeat(64),
        ],
        { io: { stdout: () => {}, stderr: (s) => { dupErr += s; } } },
      );
      assert.equal(cDup, 2);
      assert.match(dupErr, /Duplicate flag/);

      const brokenJsonPath = path.join(tmp, "broken.json");
      fs.writeFileSync(brokenJsonPath, "{not valid json");
      let badJsonErr = "";
      const cBadReceipt = await runCli(["attestation", "verify", instanceId, "--receipt", brokenJsonPath], {
        io: { stdout: () => {}, stderr: (s) => { badJsonErr += s; } },
      });
      assert.equal(cBadReceipt, 2);
      assert.match(badJsonErr, /Invalid JSON/);

      const cBadLog = await runCli(
        ["audit", "verify", instanceId, "--log", brokenJsonPath, "--guest-pubkey-file", pubPath],
        { io: { stdout: () => {}, stderr: () => {} } },
      );
      assert.equal(cBadLog, 2);

      // Untrusted JSON type coercion checks (arrays / hostile toString objects)
      assert.equal(verifyAuditChain([{ ...e1, guestSig: [e1.guestSig] }], guestPub, instanceId).valid, false);
      assert.equal(verifyAuditChain([{ ...e1, guestSig: { toString: 1 } }], guestPub, instanceId).valid, false);
      assert.equal(
        verifySignedLockdownReceipt(
          { ...lockdownSigned.receipt, payload: { ...lockdownSigned.receipt.payload, accessdSha256: ["a".repeat(64)] } },
          guestPub,
          { instanceId },
        ).reason,
        "invalid_accessd_digest",
      );
      assert.equal(
        verifyConfidentialReceipt({
          receipt: { hardware: "amd-sev-snp", instanceId: 123, debugDisabled: true, rawQuoteBase64: { toString: 1 } },
          expectedInstanceId: instanceId,
        }).valid,
        false,
      );

      // Non-string guestPublicKeyPem in receipt JSON fails closed with invalid_guest_key
      const objKeyReceiptPath = path.join(tmp, "obj-key-receipt.json");
      fs.writeFileSync(objKeyReceiptPath, JSON.stringify({ ...lockdownSigned, guestPublicKeyPem: { key: "bad" } }));
      let objOut = "";
      const cObj = await runCli(["attestation", "verify", instanceId, "--receipt", objKeyReceiptPath, "--json"], {
        io: { stdout: (s) => { objOut += s; }, stderr: () => {} },
      });
      assert.equal(cObj, 1);
      assert.equal(JSON.parse(objOut).reason, "invalid_guest_key");

      // hwo_ tokens are redacted
      const fakeWorkloadToken = `${"hwo"}_${"a".repeat(16)}`;
      assert.equal(redactSecrets(`token=${fakeWorkloadToken}`), "token=[redacted]");

      // 13. Strict boolean lockdown invariants (no truthy string/array/object coercion), non-empty instanceId, and uppercase accessdSha256 pin
      const truthyPayload = {
        ...lockdownSigned.receipt.payload,
        luksActive: "false",
        sshKeysPurged: "no",
        cloudInitDisabled: "0",
        qgaExecDisabled: [],
        serialConsoleDisabled: {},
      };
      const truthySig = cryptoSign(
        null,
        Buffer.from(`hivra-lockdown-receipt-v1\0${canonicalJson(truthyPayload)}`, "utf8"),
        guest.privateKey,
      ).toString("base64url");
      assert.equal(
        verifySignedLockdownReceipt({ payload: truthyPayload, guestSig: truthySig }, guestPub, { instanceId }).reason,
        "lockdown_incomplete",
      );

      const blankIdPayload = { ...lockdownSigned.receipt.payload, instanceId: "   " };
      const blankIdSig = cryptoSign(
        null,
        Buffer.from(`hivra-lockdown-receipt-v1\0${canonicalJson(blankIdPayload)}`, "utf8"),
        guest.privateKey,
      ).toString("base64url");
      assert.equal(
        verifySignedLockdownReceipt({ payload: blankIdPayload, guestSig: blankIdSig }, guestPub).reason,
        "instance_mismatch",
      );

      assert.equal(
        verifySignedLockdownReceipt(lockdownSigned.receipt, guestPub, {
          instanceId,
          accessdSha256: "A".repeat(64),
        }).valid,
        true,
      );

      // 14. Strict extra-positional validation on --help (valid subcommand --help succeeds; bogus/extra args exit 2)
      assert.equal(await runCli(["access", "grant", "--help"], { io: { stdout: () => {}, stderr: () => {} } }), 0);
      for (const badHelpArgs of [
        ["--help", "extra"],
        ["providers", "extra", "--help"],
        ["access", "bogus", "--help"],
        ["access", "grant", "extra", "--help"],
      ]) {
        let badHelpErr = "";
        const cBadHelp = await runCli(badHelpArgs, {
          io: { stdout: () => {}, stderr: (s) => { badHelpErr += s; } },
        });
        assert.equal(cBadHelp, 2, `expected exit 2 for [${badHelpArgs.join(" ")}], got ${cBadHelp}`);
        assert.match(badHelpErr, /Unexpected extra/);
      }

      // 15. Offline audit verify accepts Hivra Cloud events[] shape (newest-first + host_audit) and fails closed on hostile seq
      const cloudEventsPath = path.join(tmp, "audit-cloud-events.json");
      fs.writeFileSync(
        cloudEventsPath,
        JSON.stringify({
          instanceId,
          events: [
            { source: "guest_audit_chain", ...e2 },
            { source: "host_audit", eventAt: "2026-12-29T08:02:00.000Z", channel: "host_status" },
            { source: "guest_audit_chain", ...e1 },
          ],
        }),
      );
      let cloudEventsOut = "";
      const cCloudEvents = await runCli(
        ["audit", "verify", instanceId, "--log", cloudEventsPath, "--guest-pubkey-file", pubPath, "--json"],
        { io: { stdout: (s) => { cloudEventsOut += s; }, stderr: () => {} } },
      );
      assert.equal(cCloudEvents, 0);
      assert.equal(JSON.parse(cloudEventsOut).valid, true);
      assert.equal(JSON.parse(cloudEventsOut).entryCount, 2);

      const hostileEventsPath = path.join(tmp, "audit-hostile-events.json");
      fs.writeFileSync(
        hostileEventsPath,
        JSON.stringify({
          instanceId,
          events: [
            { source: "guest_audit_chain", seq: { toString: 1, valueOf: 1 } },
            { source: "guest_audit_chain", ...e1 },
          ],
        }),
      );
      let hostileEventsOut = "";
      const cHostileEvents = await runCli(
        ["audit", "verify", instanceId, "--log", hostileEventsPath, "--guest-pubkey-file", pubPath, "--json"],
        { io: { stdout: (s) => { hostileEventsOut += s; }, stderr: () => {} } },
      );
      assert.equal(cHostileEvents, 1);
      assert.equal(JSON.parse(hostileEventsOut).valid, false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
