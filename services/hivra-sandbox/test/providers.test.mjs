import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import {
  createAwsDriver,
  createDigitalOceanDriver,
  createGcpDriver,
  createHetznerDriver,
  createHivraCloudDriver,
  createProxmoxDriver,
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
    "https://[::ffff:169.254.169.254]",
    "https://[::ffff:127.0.0.1]",
    "https://[::ffff:0.0.0.0]",
    "https://[fd00:ec2::254]",
    "https://[fe90::1]",
    "https://metadata.google.internal./",
    "https://localhost./",
  ]) {
    const { fetchImpl } = makeMockFetch(async () => ({ body: { instanceId: "i-ssrf", accessdUrl: blockedUrl } }));
    const d = createAwsDriver({ authHeader: "AWS4-HMAC-SHA256 mock", fetchImpl });
    await assert.rejects(() => d.create(BASE_SPEC), { code: "ssrf_blocked" }, `Expected ssrf_blocked for ${blockedUrl}`);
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
