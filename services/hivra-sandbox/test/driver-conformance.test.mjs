import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { test } from "node:test";
import { readBoundedRegularFile } from "../src/cli.mjs";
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

test("CLI create validates BYO-cloud flags cleanly, rejects SSRF/bad PEMs/contradictory flags, reports env vars on unauthorized, and formats bare subcommands/help", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-sbx-create-dx-"));
  try {
    const cpKeys = generateKeyPairSync("ed25519");
    const cpPubPem = cpKeys.publicKey.export({ type: "spki", format: "pem" }).toString();
    const cpPrivPem = cpKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const rsaPubPem = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .publicKey.export({ type: "spki", format: "pem" })
      .toString();
    const cpPubPath = path.join(tmp, "cp.pub.pem");
    const cpPrivPath = path.join(tmp, "cp.priv.pem");
    const rsaPubPath = path.join(tmp, "rsa.pub.pem");
    const multiPubPath = path.join(tmp, "multi.pub.pem");
    const crlfPubPath = path.join(tmp, "crlf.pub.pem");
    fs.writeFileSync(cpPubPath, cpPubPem);
    fs.writeFileSync(cpPrivPath, cpPrivPem);
    fs.writeFileSync(rsaPubPath, rsaPubPem);
    fs.writeFileSync(multiPubPath, `${cpPubPem}\n${cpPubPem}`);
    fs.writeFileSync(crlfPubPath, `${cpPubPem.trim()}\r\n`);

    const pinnedAccessdSha = "b".repeat(64);
    const upperAccessdSha = "B".repeat(64);

    // 1. Bare BYO create fails closed with exit 2 (invalid_request) instead of internal buildEncryptedCloudInit cli_error
    for (const provider of ["hetzner", "aws", "gcp", "digitalocean", "proxmox"]) {
      let err = "";
      const code = await runCli(["create", "--provider", provider], {
        env: {},
        io: { stdout: () => {}, stderr: (s) => { err += s; } },
      });
      assert.equal(code, 2, `expected exit 2 for create --provider ${provider}, got ${code}: ${err}`);
      assert.match(err, /invalid_request:.*--accessd-sha256/);
      assert.ok(!err.includes("buildEncryptedCloudInit"), `leaked internal error: ${err}`);
    }

    // 2. Missing --cp-pubkey-file, missing --enrollment-url/--ephemeral-shred, and contradictory --ephemeral-shred + --enrollment-url all return exit 2
    {
      let errMissingKey = "";
      assert.equal(
        await runCli(["create", "--provider", "hetzner", "--accessd-sha256", pinnedAccessdSha], {
          env: {},
          io: { stdout: () => {}, stderr: (s) => { errMissingKey += s; } },
        }),
        2,
      );
      assert.match(errMissingKey, /invalid_request:.*--cp-pubkey-file/);

      let errMissingMode = "";
      assert.equal(
        await runCli(
          ["create", "--provider", "hetzner", "--accessd-sha256", pinnedAccessdSha, "--cp-pubkey-file", cpPubPath],
          {
            env: {},
            io: { stdout: () => {}, stderr: (s) => { errMissingMode += s; } },
          },
        ),
        2,
      );
      assert.match(errMissingMode, /invalid_request:.*--enrollment-url.*--ephemeral-shred/);

      let errConflict = "";
      assert.equal(
        await runCli(
          [
            "create",
            "--provider",
            "hetzner",
            "--accessd-sha256",
            pinnedAccessdSha,
            "--cp-pubkey-file",
            cpPubPath,
            "--ephemeral-shred",
            "--enrollment-url",
            "https://enroll.example.com/v1/dek",
          ],
          {
            env: {},
            io: { stdout: () => {}, stderr: (s) => { errConflict += s; } },
          },
        ),
        2,
      );
      assert.match(errConflict, /Cannot pass both --ephemeral-shred and --enrollment-url/);
    }

    // 3. Rejects private key PEM, RSA PEM, multi-key bundle, CRLF PEM, SSRF/non-https/fragment/cred enrollment URLs, bad --accessd-sha256, and duplicate cp-pubkey flags (exit 2)
    for (const [badPath, pattern] of [
      [cpPrivPath, /not a private key/],
      [rsaPubPath, /Ed25519/],
      [multiPubPath, /single Ed25519 SPKI/],
      [crlfPubPath, /LF-only/],
    ]) {
      let errPem = "";
      assert.equal(
        await runCli(
          [
            "create",
            "--provider",
            "hetzner",
            "--accessd-sha256",
            pinnedAccessdSha,
            "--cp-pubkey-file",
            badPath,
            "--ephemeral-shred",
          ],
          {
            env: {},
            io: { stdout: () => {}, stderr: (s) => { errPem += s; } },
          },
        ),
        2,
      );
      assert.match(errPem, pattern);
    }

    for (const badUrl of [
      "http://example.com/dek",
      "https://169.254.169.254/latest/meta-data",
      "https://metadata.google.internal/v1",
      "https://metadata.goog/computeMetadata/v1/",
      "https://metadata/computeMetadata/v1/",
      "https://[::169.254.169.254]/dek",
      "https://[::a9fe:a9fe]/dek",
      "https://[::ffff:169.254.169.254]/dek",
      "https://[64:ff9b::169.254.169.254]/dek",
      "https://[64:ff9b::a9fe:a9fe]/dek",
      "https://[64:ff9b:1::169.254.169.254]/dek",
      "https://100.100.100.200/latest/meta-data/",
      "https://127.0.0.1/dek",
      "https://enroll.example.com/dek#",
      "https://user:pass@enroll.example.com/dek",
      "https://enroll.example.com/v1/';id;'",
    ]) {
      let errUrl = "";
      assert.equal(
        await runCli(
          [
            "create",
            "--provider",
            "hetzner",
            "--accessd-sha256",
            pinnedAccessdSha,
            "--cp-pubkey-file",
            cpPubPath,
            "--enrollment-url",
            badUrl,
          ],
          {
            env: {},
            io: { stdout: () => {}, stderr: (s) => { errUrl += s; } },
          },
        ),
        2,
        `expected exit 2 for bad enrollment URL: ${badUrl}`,
      );
      assert.match(errUrl, /invalid_request:/);
    }

    {
      let errSha = "";
      assert.equal(
        await runCli(
          ["create", "--provider", "hetzner", "--cp-pubkey-file", cpPubPath, "--ephemeral-shred", "--accessd-sha256", "nothex"],
          {
            env: {},
            io: { stdout: () => {}, stderr: (s) => { errSha += s; } },
          },
        ),
        2,
      );
      assert.match(errSha, /64-character hex/);

      let errBoth = "";
      assert.equal(
        await runCli(
          [
            "create",
            "--provider",
            "hetzner",
            "--accessd-sha256",
            pinnedAccessdSha,
            "--cp-pubkey-file",
            cpPubPath,
            "--control-plane-pubkey-file",
            cpPubPath,
            "--ephemeral-shred",
          ],
          {
            env: {},
            io: { stdout: () => {}, stderr: (s) => { errBoth += s; } },
          },
        ),
        2,
      );
      assert.match(errBoth, /Cannot pass both/);
    }

    // 4. Valid BYO flags with --control-plane-pubkey-file alias reach provider auth check with exact env var name
    for (const [provider, envVar] of [
      ["hetzner", "HETZNER_API_TOKEN"],
      ["aws", "AWS_AUTH_HEADER"],
      ["gcp", "GCP_ACCESS_TOKEN"],
      ["digitalocean", "DIGITALOCEAN_API_TOKEN"],
      ["proxmox", "PROXMOX_API_TOKEN"],
    ]) {
      let err = "";
      const code = await runCli(
        [
          "create",
          "--provider",
          provider,
          "--accessd-sha256",
          pinnedAccessdSha,
          "--control-plane-pubkey-file",
          cpPubPath,
          "--ephemeral-shred",
        ],
        {
          env: {},
          io: { stdout: () => {}, stderr: (s) => { err += s; } },
        },
      );
      assert.equal(code, 1, `expected exit 1 unauthorized for ${provider}, got ${code}: ${err}`);
      assert.match(err, new RegExp(`unauthorized:.*${envVar}`));
    }

    // 5. End-to-end CLI -> real Hetzner driver -> buildEncryptedCloudInit for both persistent (--enrollment-url) and ephemeral-shred (with uppercase --accessd-sha256 normalization)
    {
      const seenBodies = [];
      const mockFetch = async (_url, init = {}) => {
        seenBodies.push(JSON.parse(init.body));
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ server: { id: 99 } }),
        };
      };
      const realRegistry = createDefaultProviderRegistry({
        hetzner: { apiToken: "hetz-e2e-token", fetchImpl: mockFetch },
      });

      let outPersist = "";
      const cPersist = await runCli(
        [
          "create",
          "--provider",
          "hetzner",
          "--accessd-sha256",
          upperAccessdSha,
          "--cp-pubkey-file",
          cpPubPath,
          "--enrollment-url",
          "https://enroll.example.com/v1/dek",
          "--json",
        ],
        {
          env: {},
          registry: realRegistry,
          io: { stdout: (s) => { outPersist += s; }, stderr: () => {} },
        },
      );
      assert.equal(cPersist, 0);
      const parsedPersist = JSON.parse(outPersist);
      assert.equal(parsedPersist.ok, true);
      assert.equal(parsedPersist.sandbox.ephemeralShred, false);
      assert.equal(parsedPersist.sandbox.expectedAccessdSha256, pinnedAccessdSha);
      const enrollMatch = seenBodies[0].user_data.match(/--enrollment-url '([^']+)'/);
      assert.ok(enrollMatch, "expected --enrollment-url argument in cloud-init user_data");
      assert.equal(new URL(enrollMatch[1]).href, "https://enroll.example.com/v1/dek");
      assert.ok(seenBodies[0].user_data.includes(`ACCESSD_SHA256='${pinnedAccessdSha}'`));

      let outEph = "";
      const cEph = await runCli(
        [
          "create",
          "--provider",
          "hetzner",
          "--accessd-sha256",
          pinnedAccessdSha,
          "--control-plane-pubkey-file",
          cpPubPath,
          "--ephemeral-shred",
          "--json",
        ],
        {
          env: {},
          registry: realRegistry,
          io: { stdout: (s) => { outEph += s; }, stderr: () => {} },
        },
      );
      assert.equal(cEph, 0);
      const parsedEph = JSON.parse(outEph);
      assert.equal(parsedEph.ok, true);
      assert.equal(parsedEph.sandbox.ephemeralShred, true);
      assert.ok(seenBodies[1].user_data.includes('EPH_KEY="/dev/shm/.hivra-ephemeral-dek"'));
    }

    // 6. Default hivra-cloud create reports HIVRA_API_KEY and rejects all 4 BYO-only flags cleanly (exit 2)
    {
      let errCloud = "";
      assert.equal(
        await runCli(["create"], {
          env: {},
          io: { stdout: () => {}, stderr: (s) => { errCloud += s; } },
        }),
        1,
      );
      assert.match(errCloud, /unauthorized:.*HIVRA_API_KEY/);

      for (const [flag, val] of [
        ["--cp-pubkey-file", cpPubPath],
        ["--control-plane-pubkey-file", cpPubPath],
        ["--enrollment-url", "https://enroll.example.com/v1/dek"],
        ["--accessd-sha256", pinnedAccessdSha],
      ]) {
        let errByoFlag = "";
        assert.equal(
          await runCli(["create", flag, val], {
            env: {},
            io: { stdout: () => {}, stderr: (s) => { errByoFlag += s; } },
          }),
          2,
        );
        assert.match(errByoFlag, /only supported for BYO-cloud providers/);
      }
    }

    // 7. Direct driver.create() (including omitted spec) checks credentials BEFORE buildEncryptedCloudInit across all 6 providers
    {
      const registry = createDefaultProviderRegistry({});
      for (const [provider, envVar] of [
        ["hetzner", "HETZNER_API_TOKEN"],
        ["aws", "AWS_AUTH_HEADER"],
        ["gcp", "GCP_ACCESS_TOKEN"],
        ["digitalocean", "DIGITALOCEAN_API_TOKEN"],
        ["proxmox", "PROXMOX_API_TOKEN"],
        ["hivra-cloud", "HIVRA_API_KEY"],
      ]) {
        await assert.rejects(
          () => registry.get(provider).create(),
          (err) => err.code === "unauthorized" && err.message.includes(envVar),
        );
        await assert.rejects(
          () => registry.get(provider).create(null),
          (err) => err.code === "unauthorized" && err.message.includes(envVar),
        );
      }

      // Mock registry driver omitting capabilities does not throw TypeError / cli_error (case-insensitive hivra-cloud)
      let mockErr = "";
      let mockOut = "";
      const mockCode = await runCli(["create", "--provider", "HIVRA-CLOUD", "--json"], {
        env: {},
        registry: {
          get: () => ({
            create: async () => ({ provider: "hivra-cloud", instanceId: "sbx-mock" }),
          }),
        },
        io: { stdout: (s) => { mockOut += s; }, stderr: (s) => { mockErr += s; } },
      });
      assert.equal(mockCode, 0, `unexpected error for mock driver without capabilities: ${mockErr}`);
      assert.equal(JSON.parse(mockOut).sandbox.instanceId, "sbx-mock");
    }

    // 7b. Non-POSIX / Windows fallback in readBoundedRegularFile (O_NOFOLLOW === 0 or undefined)
    {
      const regFile = path.join(tmp, "regular-key.pem");
      fs.writeFileSync(regFile, cpPubPem);
      const subDir = path.join(tmp, "subdir");
      fs.mkdirSync(subDir);
      const symLink = path.join(tmp, "symlink-key.pem");
      fs.symlinkSync(regFile, symLink);

      for (const noFollowVal of [0, undefined]) {
        let openCalls = 0;
        const winFs = {
          constants: { O_RDONLY: fs.constants.O_RDONLY, O_NOFOLLOW: noFollowVal },
          lstatSync: (...a) => fs.lstatSync(...a),
          openSync: (...a) => {
            openCalls += 1;
            return fs.openSync(...a);
          },
          fstatSync: (...a) => fs.fstatSync(...a),
          readSync: (...a) => fs.readSync(...a),
          closeSync: (...a) => fs.closeSync(...a),
        };

        // Regular file reads cleanly
        assert.equal(readBoundedRegularFile(regFile, { label: "--cp-pubkey-file", fsImpl: winFs }), cpPubPem);
        assert.equal(openCalls, 1);

        // Symlink refused BEFORE openSync
        openCalls = 0;
        assert.throws(
          () => readBoundedRegularFile(symLink, { label: "--cp-pubkey-file", fsImpl: winFs }),
          /Refusing symlink/,
        );
        assert.equal(openCalls, 0);

        // Directory refused with "must be a regular file" BEFORE openSync (prevents Windows EISDIR/EPERM and blocking pipes)
        openCalls = 0;
        assert.throws(
          () => readBoundedRegularFile(subDir, { label: "--cp-pubkey-file", fsImpl: winFs }),
          /must be a regular file/,
        );
        assert.equal(openCalls, 0);

        // Simulated TOCTOU dev/ino swap between lstatSync and fstatSync is rejected
        const raceFs = {
          ...winFs,
          fstatSync: (fd, opts) => {
            const st = fs.fstatSync(fd, opts);
            return {
              isFile: () => true,
              dev: st.dev,
              ino: st.ino + 1n,
              size: st.size,
            };
          },
        };
        assert.throws(
          () => readBoundedRegularFile(regFile, { label: "--cp-pubkey-file", fsImpl: raceFs }),
          /changed during open/,
        );
      }
    }

    // 8. Bare subcommands report "Missing <cmd> subcommand" without literal "undefined"
    for (const cmd of ["access", "audit", "attestation"]) {
      let err = "";
      const code = await runCli([cmd], {
        env: {},
        io: { stdout: () => {}, stderr: (s) => { err += s; } },
      });
      assert.equal(code, 2);
      assert.match(err, new RegExp(`Missing ${cmd} subcommand`));
      assert.ok(!err.includes("undefined"), `printed literal undefined: ${err}`);
    }

    // 9. version --help and create --provider hetzner --help exit 0; invalid flag with --help still exits 2
    for (const okHelpArgs of [
      ["version", "--help"],
      ["create", "--provider", "hetzner", "--help"],
      ["access", "grant", "--provider", "hivra-cloud", "--help"],
    ]) {
      let out = "";
      const code = await runCli(okHelpArgs, {
        io: { stdout: (s) => { out += s; }, stderr: () => {} },
      });
      assert.equal(code, 0, `expected exit 0 for [${okHelpArgs.join(" ")}]`);
      assert.match(out, /Usage:/);
    }
    assert.equal(
      await runCli(["providers", "--provider", "hetzner", "--help"], {
        io: { stdout: () => {}, stderr: () => {} },
      }),
      2,
    );
    assert.equal(
      await runCli(["--version", "--help"], {
        io: { stdout: () => {}, stderr: () => {} },
      }),
      2,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
