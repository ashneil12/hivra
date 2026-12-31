import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, verify as cryptoVerify } from "node:crypto";
import { test } from "node:test";
import {
  AUDIT_CHAIN_GENESIS_PREV_HASH,
  canonicalJson,
  createSignedAuditEntry,
  createSignedLockdownReceipt,
  signBreakGlassRevocationNotice,
} from "../src/index.mjs";
import {
  createAwsDriver,
  createDigitalOceanDriver,
  createGcpDriver,
  createHetznerDriver,
  createHivraCloudDriver,
  createProxmoxDriver,
  isBlockedSsrfHost,
} from "../src/providers/index.mjs";

function makeMockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method || "GET", headers: init.headers || {}, body });
    const res = await handler(url, init.method || "GET", body);
    return {
      ok: (res.status || 200) >= 200 && (res.status || 200) < 300,
      status: res.status || 200,
      text: async () => (res.body !== undefined ? JSON.stringify(res.body) : ""),
    };
  };
  return { fetchImpl, calls };
}

const cpPubPem = generateKeyPairSync("ed25519")
  .publicKey.export({ type: "spki", format: "pem" })
  .toString();
const BASE_SPEC = {
  instanceId: "11111111-1111-4111-8111-111111111111",
  accessdSha256: "a".repeat(64),
  controlPlanePublicKeyPem: cpPubPem,
  enrollmentUrl: "https://enroll.example.com/v1/dek",
};

test("Hetzner, AWS, GCP, DigitalOcean, Proxmox, and Hivra Cloud provider HTTP contracts", async () => {
  // 1. Hetzner: Tier 1 create + destroy, rejects confidential
  {
    const { fetchImpl, calls } = makeMockFetch(async (_url, method) =>
      method === "POST" ? { body: { server: { id: 42 } } } : { body: { locations: [1] } },
    );
    const d = createHetznerDriver({ apiToken: "hetz-test-token", fetchImpl });
    const pre = await d.preflight();
    assert.equal(pre.ok, true);
    const h = await d.create(BASE_SPEC);
    assert.equal(h.providerResourceId, "42");
    assert.equal(h.encryptionTier, "standard-encrypted");
    assert.ok(calls.some((c) => c.url.endsWith("/servers") && c.body.user_data.includes("#cloud-config")));
    await assert.rejects(() => d.create({ ...BASE_SPEC, confidentialMode: "sev-snp" }), {
      code: "capability_unsupported",
    });
    const dest = await d.destroy(h);
    assert.equal(dest.cryptoShredded, false);
    const eph = await d.create({ ...BASE_SPEC, ephemeralShred: true });
    assert.equal((await d.destroy(eph)).cryptoShredded, true);
  }

  // Negative URL/SSRF guards across AWS, GCP, and accessdUrl (incl. IPv6-mapped hex, AWS IMDSv2 IPv6, fe80::/10, trailing DNS dots)
  assert.throws(() => createAwsDriver({ region: "evil.com#" }), { code: "invalid_config" });
  assert.throws(() => createGcpDriver({ project: "../evil" }), { code: "invalid_config" });
  assert.throws(() => createGcpDriver({ zone: "us-central1-a/../../evil" }), { code: "invalid_config" });
  for (const blockedUrl of [
    "https://169.254.169.254",
    "https://100.100.100.200",
    "https://[::169.254.169.254]",
    "https://[::a9fe:a9fe]",
    "https://[::ffff:169.254.169.254]",
    "https://[::ffff:127.0.0.1]",
    "https://[::ffff:0.0.0.0]",
    "https://[64:ff9b::169.254.169.254]",
    "https://[64:ff9b::a9fe:a9fe]",
    "https://[64:ff9b:1::a9fe:a9fe]",
    "https://[2002:a9fe:a9fe::1]",
    "https://[2001:0:4136:e378:8000:63bf:5601:5601]",
    "https://[fec0::1]",
    "https://[fd00:ec2::254]",
    "https://[fd00:ec2::253]",
    "https://[fe90::1]",
    "https://metadata.google.internal./",
    "https://metadata.goog/computeMetadata/v1",
    "https://metadata/computeMetadata/v1",
    "https://metadata.tencentyun.com/latest/meta-data/",
    "https://metadata.platformequinix.com/metadata",
    "https://metadata.packet.net/metadata",
    "https://ip6-localhost:9443",
    "https://ip6-loopback:9443",
    "https://localhost.localdomain:9443",
    "https://0xa9fea9fe../",
    "https://0251.0376.0251.0376../",
    "https://127.1../",
    "https://localhost./",
  ]) {
    const { fetchImpl } = makeMockFetch(async () => ({ body: { instanceId: "i-ssrf", accessdUrl: blockedUrl } }));
    const d = createAwsDriver({ authHeader: "AWS4-HMAC-SHA256 mock", fetchImpl });
    await assert.rejects(() => d.create(BASE_SPEC), { code: "ssrf_blocked" }, `Expected ssrf_blocked for ${blockedUrl}`);
  }
  // Direct isBlockedSsrfHost edge cases: non-canonical IPv4 and malformed bracketed/whitespace IPv6 fail closed
  for (const badHost of [
    "0251.0376.0251.0376",
    "0xa9fea9fe",
    "2852039166",
    "169.254.43518",
    "0x7f000001",
    "0177.0.0.1",
    "127.1",
    "0",
    "2001:db8:: 203.0.113.4",
    "[2001:db8::203.0.113.4 ]",
    "[203.0.113.10]",
    "[localhost]",
  ]) {
    assert.equal(isBlockedSsrfHost(badHost, { allowLoopback: false }), true, `expected blocked for ${badHost}`);
  }
  assert.equal(isBlockedSsrfHost("[localhost]", { allowLoopback: true }), true);
  assert.equal(isBlockedSsrfHost("203.0.113.10"), false);
  assert.equal(isBlockedSsrfHost("enroll.example.com"), false);
  // Public unicast IPv6 accessdUrl is allowed
  {
    const { fetchImpl } = makeMockFetch(async () => ({
      body: { instanceId: "i-ipv6-ok", accessdUrl: "https://[2001:db8::1]:9443" },
    }));
    const d = createAwsDriver({ authHeader: "AWS4-HMAC-SHA256 mock", fetchImpl });
    const h = await d.create(BASE_SPEC);
    assert.equal(h.accessdUrl, "https://[2001:db8::1]:9443");
  }

  // 2. AWS: supports AMD SEV-SNP (AmdSevSnp=enabled) + BYOK KMS ARN
  {
    const { fetchImpl, calls } = makeMockFetch(async () => ({ body: { instanceId: "i-01234567" } }));
    const d = createAwsDriver({ authHeader: "AWS4-HMAC-SHA256 mock", fetchImpl });
    const h = await d.create({
      ...BASE_SPEC,
      confidentialMode: "sev-snp",
      kmsKeyArn: "arn:aws:kms:us-east-1:123456789012:key/test",
    });
    assert.equal(h.encryptionTier, "confidential-sev-snp");
    assert.equal(calls[0].body.cpuOptions.AmdSevSnp, "enabled");
    assert.equal(calls[0].body.ebsEncrypted, true);
  }

  // 3. GCP: supports SEV_SNP and TDX + Shielded VM + CMEK
  {
    const { fetchImpl, calls } = makeMockFetch(async () => ({ body: { targetId: "gcp-vm-1" } }));
    const d = createGcpDriver({ accessToken: "gcp-oauth-mock", fetchImpl });
    const h = await d.create({ ...BASE_SPEC, confidentialMode: "tdx" });
    assert.equal(h.encryptionTier, "confidential-tdx");
    assert.equal(calls[0].body.confidentialInstanceConfig.confidentialInstanceType, "TDX");
    assert.equal(calls[0].body.shieldedInstanceConfig.enableVtpm, true);
  }

  // 4. DigitalOcean: Tier 1 create, rejects confidential
  {
    const { fetchImpl } = makeMockFetch(async () => ({ body: { droplet: { id: 99 } } }));
    const d = createDigitalOceanDriver({ apiToken: "do-test-token", fetchImpl });
    const h = await d.create(BASE_SPEC);
    assert.equal(h.providerResourceId, "99");
    await assert.rejects(() => d.create({ ...BASE_SPEC, confidentialMode: "sev-snp" }), {
      code: "capability_unsupported",
    });
  }

  // 5. Proxmox: PVEAPIToken format check + scsi1 + vga=none
  {
    const { fetchImpl, calls } = makeMockFetch(async () => ({ body: { data: "UPID:ok" } }));
    const d = createProxmoxDriver({
      baseUrl: "https://pve.example.com:8006/api2/json",
      apiToken: "hivra@pve!sandbox=supersecretvalue",
      fetchImpl,
    });
    const h = await d.create({ ...BASE_SPEC, vmid: 2100 });
    assert.equal(h.providerResourceId, "2100");
    assert.equal(calls[0].body.vga, "none");
    assert.ok(calls[0].headers.authorization.startsWith("PVEAPIToken="));
  }

  // 6. Hivra Cloud: sends security contract, quotes argv, fails closed on unverified lockdown/audit, supports listBreakGlass
  {
    const { fetchImpl, calls } = makeMockFetch(async (url, method) => {
      if (url.endsWith("/api/v1/sandboxes") && method === "POST") return { body: { id: BASE_SPEC.instanceId } };
      if (url.endsWith("/access-grants") && method === "GET") return { body: { grants: [] } };
      if (url.endsWith("/attestation")) return { body: { lockdownVerified: true } };
      if (url.includes("/access-log")) return { body: { entries: [] } };
      if (url.endsWith("/exec")) return { body: { exitCode: 0 } };
      return { body: { status: "pending_approval", grantId: "bg_1" } };
    });
    const d = createHivraCloudDriver({ apiKey: "mock-cloud-key", fetchImpl });
    const h = await d.create({ name: "ci-box", ephemeralShred: true });
    assert.equal(h.encryptionTier, "standard-encrypted");
    assert.equal(calls[0].body.security.storageMode, "ephemeral-shred");
    const grant = await d.issueBreakGlass(h, {
      scopes: ["logs:read"],
      ttlSeconds: 900,
      granteeLabel: "Support",
      reason: "Check logs",
    });
    assert.equal(grant.status, "pending_approval");
    const listed = await d.listBreakGlass(h);
    assert.deepEqual(listed.grants, []);
    await d.exec(h, { argv: ["echo", "a; rm -rf /"] });
    assert.equal(calls.at(-1).body.command, "'echo' 'a; rm -rf /'");
    // Fail-closed when lockdownReceipt/guestPublicKeyPem or pinned audit key is missing
    await assert.rejects(() => d.verifyLockdown(h), { code: "lockdown_unverified" });
    await assert.rejects(() => d.verifyAttestation(h), { code: "attestation_failed" });
    await assert.rejects(() => d.readAuditLog(h, { verify: true }), { code: "audit_chain_invalid" });
  }
});

test("hivra-accessd revocation/audit-log wire protocol and Hivra Cloud events[] audit verification", async () => {
  const cpKeys = generateKeyPairSync("ed25519");
  const cpPrivPem = cpKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const cpPublicKey = createPublicKey(cpKeys.publicKey.export({ type: "spki", format: "pem" }).toString());

  const guestKeys = generateKeyPairSync("ed25519");
  const guestPrivPem = guestKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const guestPubPem = guestKeys.publicKey.export({ type: "spki", format: "pem" }).toString();

  const instanceId = BASE_SPEC.instanceId;
  const grantId = "33333333-3333-4333-8333-333333333333";
  const jti = "44444444-4444-4444-8444-444444444444";
  const revokedAt = "2026-12-29T08:30:00.000Z";

  // 1. Revocation notice signs { grantId, instanceId, jti, revokedAt } under hivra-break-glass-revoke-v1\0
  //    and returns flat { grantId, jti, revokedAt, signature } matching hivra-accessd POST /v1/revocations.
  const notice = signBreakGlassRevocationNotice({ instanceId, grantId, jti, revokedAt }, cpPrivPem);
  assert.deepEqual(Object.keys(notice).sort(), ["grantId", "jti", "revokedAt", "signature"]);
  const sigBytes = Buffer.from(notice.signature, "base64url");
  assert.equal(sigBytes.length, 64);
  assert.equal(sigBytes.toString("base64url"), notice.signature);
  const expectedMsg = Buffer.from(
    `hivra-break-glass-revoke-v1\0${canonicalJson({ grantId, instanceId, jti, revokedAt })}`,
    "utf8",
  );
  assert.equal(cryptoVerify(null, expectedMsg, cpPublicKey, sigBytes), true);

  // Build valid 2-entry signed guest audit chain
  const e1 = createSignedAuditEntry({
    instanceId,
    seq: 1,
    eventAt: "2026-12-29T08:00:00.000Z",
    actorClass: "owner",
    grantId: null,
    channel: "accessd_exec",
    summary: { argv0: "echo" },
    prevHash: AUDIT_CHAIN_GENESIS_PREV_HASH,
    guestPrivateKeyPem: guestPrivPem,
  });
  const e2 = createSignedAuditEntry({
    instanceId,
    seq: 2,
    eventAt: "2026-12-29T08:05:00.000Z",
    actorClass: "break_glass",
    grantId,
    channel: "logs_read",
    summary: { bytes: 128 },
    prevHash: e1.entryHash,
    guestPrivateKeyPem: guestPrivPem,
  });

  // 2. BYO accessd operations: POST /v1/revocations (reads killedPids) + GET /v1/audit-log with Bearer token
  {
    const { fetchImpl, calls } = makeMockFetch(async (url, method) => {
      if (url.endsWith("/v1/revocations") && method === "POST") {
        return { body: { status: "revoked", grantId, jti, killedPids: 2 } };
      }
      if (url.includes("/v1/audit-log") && method === "GET") {
        return { body: { entries: [e1, e2], hasMore: false } };
      }
      return { status: 404, body: { error: "not_found" } };
    });
    const d = createHetznerDriver({ apiToken: "hetz-test-token", fetchImpl });
    const handle = {
      instanceId,
      providerResourceId: "42",
      accessdUrl: "https://sandbox.example.com:8443",
      guestPublicKeyPem: guestPubPem,
    };

    // Missing or mismatched revocation notice fails closed
    await assert.rejects(() => d.revokeBreakGlass(handle, grantId), { code: "invalid_request" });
    await assert.rejects(() => d.revokeBreakGlass(handle, "other-grant", notice), { code: "invalid_request" });

    const rev = await d.revokeBreakGlass(handle, grantId, notice);
    assert.equal(rev.status, "revoked");
    assert.equal(rev.sessionsTerminated, 2);
    assert.equal(calls[0].url, "https://sandbox.example.com:8443/v1/revocations");
    assert.deepEqual(calls[0].body, notice);

    // Missing signedToken on GET /v1/audit-log fails closed with unauthorized
    await assert.rejects(() => d.readAuditLog(handle, { verify: true }), { code: "unauthorized" });

    const logRes = await d.readAuditLog(handle, {
      signedToken: "mock-audit-bearer-token",
      verify: true,
    });
    assert.equal(logRes.verified, true);
    assert.equal(logRes.entries.length, 2);
    assert.equal(calls[1].headers.authorization, "Bearer mock-audit-bearer-token");
  }

  // 3. Hivra Cloud /api/v1/sandboxes/[id]/access-log events[] shape (newest-first, mixed with host_audit)
  {
    const { fetchImpl } = makeMockFetch(async (url) => {
      if (url.includes("/access-log")) {
        return {
          body: {
            instanceId,
            targetType: "sandbox",
            encryptionTier: "standard-encrypted",
            events: [
              // Newest-first + interleaved host_audit event without guest chain fields
              {
                source: "guest_audit_chain",
                eventAt: e2.eventAt,
                actorClass: e2.actorClass,
                channel: e2.channel,
                grantId: e2.grantId,
                seq: e2.seq,
                summary: e2.summary,
                prevHash: e2.prevHash,
                entryHash: e2.entryHash,
                guestSig: e2.guestSig,
              },
              {
                source: "host_audit",
                eventAt: "2026-12-29T08:02:00.000Z",
                actorClass: "system",
                channel: "host_status",
                grantId: null,
                seq: null,
                summary: { count: 1 },
                prevHash: null,
                entryHash: null,
                guestSig: null,
              },
              {
                source: "guest_audit_chain",
                eventAt: e1.eventAt,
                actorClass: e1.actorClass,
                channel: e1.channel,
                grantId: e1.grantId,
                seq: e1.seq,
                summary: e1.summary,
                prevHash: e1.prevHash,
                entryHash: e1.entryHash,
                guestSig: e1.guestSig,
              },
            ],
          },
        };
      }
      return { status: 404, body: { error: "not_found" } };
    });
    const d = createHivraCloudDriver({ apiKey: "mock-cloud-key", fetchImpl });
    const h = { instanceId, providerResourceId: instanceId, guestPublicKeyPem: guestPubPem };
    const logRes = await d.readAuditLog(h, { verify: true });
    assert.equal(logRes.verified, true);
    assert.equal(logRes.entries.length, 2);
    assert.equal(logRes.entries[0].seq, 1);
    assert.equal(logRes.entries[1].seq, 2);
  }

  // 4. Empty or stripped audit chains fail closed across both BYO accessd and Hivra Cloud
  {
    const { fetchImpl: byoMissing } = makeMockFetch(async () => ({ body: {} }));
    const dMissing = createHetznerDriver({ apiToken: "hetz-test-token", fetchImpl: byoMissing });
    await assert.rejects(
      () =>
        dMissing.readAuditLog(
          { instanceId, providerResourceId: "42", accessdUrl: "https://sandbox.example.com:8443", guestPublicKeyPem: guestPubPem },
          { signedToken: "mock-token", verify: true },
        ),
      { code: "audit_chain_invalid" },
    );

    const { fetchImpl: byoEmpty } = makeMockFetch(async () => ({ body: { entries: [] } }));
    const dEmpty = createHetznerDriver({ apiToken: "hetz-test-token", fetchImpl: byoEmpty });
    await assert.rejects(
      () =>
        dEmpty.readAuditLog(
          { instanceId, providerResourceId: "42", accessdUrl: "https://sandbox.example.com:8443", guestPublicKeyPem: guestPubPem },
          { signedToken: "mock-token", verify: true },
        ),
      { code: "audit_chain_invalid" },
    );

    const { fetchImpl: cloudStripped } = makeMockFetch(async () => ({
      body: { instanceId, events: [{ source: "host_audit", eventAt: "2026-12-29T08:00:00.000Z" }] },
    }));
    const dCloudStripped = createHivraCloudDriver({ apiKey: "mock-cloud-key", fetchImpl: cloudStripped });
    await assert.rejects(
      () => dCloudStripped.readAuditLog({ instanceId, providerResourceId: instanceId, guestPublicKeyPem: guestPubPem }, { verify: true }),
      { code: "audit_chain_invalid" },
    );
  }

  // 5. BYO verifyLockdown and Hivra Cloud verifyLockdown enforce guestPubkeySha256 / guestPublicKeyPem pinning fail-closed
  {
    const rogueKeys = generateKeyPairSync("ed25519");
    const rogueSigned = createSignedLockdownReceipt(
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
      rogueKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    );
    const { fetchImpl: rogueFetch } = makeMockFetch(async () => ({
      body: { receipt: rogueSigned.receipt, guestPublicKeyPem: rogueSigned.guestPublicKeyPem },
    }));
    const dByo = createHetznerDriver({ apiToken: "hetz-test-token", fetchImpl: rogueFetch });
    await assert.rejects(
      () =>
        dByo.verifyLockdown({
          instanceId,
          providerResourceId: "42",
          accessdUrl: "https://sandbox.example.com:8443",
          guestPubkeySha256: "f".repeat(64),
        }),
      { code: "lockdown_unverified" },
    );
    await assert.rejects(
      () =>
        dByo.verifyLockdown({
          instanceId,
          providerResourceId: "42",
          accessdUrl: "https://sandbox.example.com:8443",
          guestPublicKeyPem: guestPubPem,
        }),
      { code: "lockdown_unverified" },
    );
    const okByo = await dByo.verifyLockdown({
      instanceId,
      providerResourceId: "42",
      accessdUrl: "https://sandbox.example.com:8443",
      guestPubkeySha256: rogueSigned.guestPubkeySha256,
    });
    assert.equal(okByo.verified, true);

    const { fetchImpl: badKeyCloud } = makeMockFetch(async () => ({
      body: { lockdownReceipt: rogueSigned.receipt, guestPublicKeyPem: "not-a-valid-pem" },
    }));
    const dCloudBad = createHivraCloudDriver({ apiKey: "mock-cloud-key", fetchImpl: badKeyCloud });
    await assert.rejects(
      () => dCloudBad.verifyLockdown({ instanceId, providerResourceId: instanceId, guestPubkeySha256: rogueSigned.guestPubkeySha256 }),
      { code: "lockdown_unverified" },
    );

    // 6. Hivra Cloud verifyLockdown cannot be overwritten by server verified:false, and readAuditLog({ verify: false }) forces verified:false
    const { fetchImpl: spoofCloud } = makeMockFetch(async (url) => {
      if (url.endsWith("/attestation")) {
        return { body: { verified: false, lockdownReceipt: rogueSigned.receipt, guestPublicKeyPem: rogueSigned.guestPublicKeyPem } };
      }
      if (url.includes("/access-log")) {
        return { body: { verified: true, events: [] } };
      }
      return { status: 404, body: {} };
    });
    const dCloudSpoof = createHivraCloudDriver({ apiKey: "mock-cloud-key", fetchImpl: spoofCloud });
    const lockOk = await dCloudSpoof.verifyLockdown({
      instanceId,
      providerResourceId: instanceId,
      guestPubkeySha256: rogueSigned.guestPubkeySha256,
    });
    assert.equal(lockOk.verified, true);
    const unverifiedLog = await dCloudSpoof.readAuditLog({ instanceId, providerResourceId: instanceId }, { verify: false });
    assert.equal(unverifiedLog.verified, false);
    assert.equal(unverifiedLog.verification, null);

    // 7. Hostile untrusted server JSON in readAuditLog events[].seq, HTTP 500 error objects, PEM error bodies, and revokeBreakGlass sessionsTerminated
    const { fetchImpl: hostileSeqFetch } = makeMockFetch(async () => ({
      body: {
        instanceId,
        events: [
          { source: "guest_audit_chain", seq: { toString: 1, valueOf: 1 } },
          { source: "guest_audit_chain", seq: 1 },
        ],
      },
    }));
    const dHostileSeq = createHivraCloudDriver({ apiKey: "mock-cloud-key", fetchImpl: hostileSeqFetch });
    await assert.rejects(
      () => dHostileSeq.readAuditLog({ instanceId, providerResourceId: instanceId, guestPublicKeyPem: guestPubPem }, { verify: true }),
      { code: "audit_chain_invalid" },
    );

    const { fetchImpl: hostileErrFetch } = makeMockFetch(async () => ({
      status: 500,
      body: { error: { message: { toString: 1, valueOf: 1 } } },
    }));
    const dHostileErr = createHivraCloudDriver({ apiKey: "mock-cloud-key", fetchImpl: hostileErrFetch });
    await assert.rejects(() => dHostileErr.preflight(), { code: "provider_http_500" });

    // HTTP 500 returning a full 2048-bit RSA PEM private key redacts BEFORE truncating to 200 chars
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rsaPem = rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pemFetch = async () => ({
      ok: false,
      status: 500,
      text: async () => `boom ${rsaPem}`,
    });
    const dPemErr = createHivraCloudDriver({ apiKey: "mock-cloud-key", fetchImpl: pemFetch });
    await assert.rejects(
      () => dPemErr.preflight(),
      (err) => {
        assert.equal(err.code, "provider_http_500");
        assert.ok(!err.message.includes("PRIVATE KEY"), `leaked PEM header: ${err.message}`);
        assert.ok(err.message.includes("[redacted-private-key]"));
        return true;
      },
    );

    // Non-numeric / hostile sessionsTerminated in BYO revokeBreakGlass falls back to 0 without TypeError
    const { fetchImpl: hostileRevokeFetch } = makeMockFetch(async () => ({
      body: { status: "revoked", sessionsTerminated: { toString: 1, valueOf: 1 }, revokedAt: { toString: 1 } },
    }));
    const dHostileRevoke = createHetznerDriver({ apiToken: "hetz-test-token", fetchImpl: hostileRevokeFetch });
    const revSafe = await dHostileRevoke.revokeBreakGlass(
      { instanceId, providerResourceId: "42", accessdUrl: "https://sandbox.example.com:8443" },
      grantId,
      notice,
    );
    assert.equal(revSafe.sessionsTerminated, 0);
    assert.equal(revSafe.revokedAt, notice.revokedAt);

    // 8. Hivra Cloud readAuditLog handles raw-array responses cleanly (no numeric index spread; preserves entries when unverified)
    const { fetchImpl: rawArrayFetch } = makeMockFetch(async () => ({ body: [e1] }));
    const dRawArray = createHivraCloudDriver({ apiKey: "mock-cloud-key", fetchImpl: rawArrayFetch });
    const rawVerified = await dRawArray.readAuditLog(
      { instanceId, providerResourceId: instanceId, guestPublicKeyPem: guestPubPem },
      { verify: true },
    );
    assert.equal(rawVerified.verified, true);
    assert.equal(rawVerified.entries.length, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(rawVerified, "0"), false);

    const rawUnverified = await dRawArray.readAuditLog(
      { instanceId, providerResourceId: instanceId },
      { verify: false },
    );
    assert.equal(rawUnverified.verified, false);
    assert.equal(rawUnverified.entries.length, 1);

    // 9. Dot-segment, separator, and control-char path traversal IDs + Proxmox node overrides are rejected fail-closed
    for (const badId of [".", "..", "../admin", "id\\..\\other", "id\r\nX: 1"]) {
      await assert.rejects(
        () => dRawArray.stop({ instanceId: badId, providerResourceId: badId }),
        { code: "invalid_request" },
      );
      await assert.rejects(
        () => dHostileRevoke.stop({ instanceId, providerResourceId: badId }),
        { code: "invalid_request" },
      );
    }
    const dPve = createProxmoxDriver({
      baseUrl: "https://pve.example.com:8006/api2/json",
      apiToken: "hivra@pve!sandbox=supersecretvalue",
      fetchImpl: rawArrayFetch,
    });
    await assert.rejects(
      () => dPve.stop({ node: "../evil", instanceId, providerResourceId: "2000" }),
      { code: "invalid_request" },
    );
  }
});
