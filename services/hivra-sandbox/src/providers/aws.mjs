import { randomUUID } from "node:crypto";
import { assertConfidentialSupported, SandboxError } from "../driver.mjs";
import { buildEncryptedCloudInit } from "../guest/cloud-init.mjs";
import { verifyConfidentialReceipt } from "../crypto/attestation.mjs";
import { createGuestAccessdOperations, encodePathSegment, providerJsonRequest, validateProviderBaseUrl } from "./http.mjs";

const AWS_REGION_RE = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;

export function createAwsDriver(config = {}) {
  const region = String(config.region || "us-east-1").trim();
  if (!AWS_REGION_RE.test(region)) {
    throw new SandboxError("invalid_config", `Invalid AWS region "${region}".`);
  }
  const baseUrl = config.baseUrl || `https://ec2.${region}.amazonaws.com`;
  const fetchImpl = config.fetchImpl || globalThis.fetch;
  const allowInsecureLoopback = Boolean(config.allowInsecureLoopback);
  const accessd = createGuestAccessdOperations({ provider: "aws", fetchImpl, allowInsecureLoopback });

  const authHeaders = (cfg) => {
    const token = String(cfg?.authHeader || config.authHeader || "").trim();
    if (!token) {
      throw new SandboxError(
        "unauthorized",
        "AWS SigV4 authHeader or signed proxy credential is required (set AWS_AUTH_HEADER).",
      );
    }
    return { authorization: token };
  };

  const driver = {
    capabilities: Object.freeze({
      provider: "aws",
      encryptionAtRest: "luks2-volume",
      zeroStandingAccess: true,
      confidentialModes: Object.freeze(["none", "amd-sev-snp"]),
      supportsEphemeralShred: true,
      supportsByokKms: true,
    }),

    async preflight(cfg = {}) {
      await providerJsonRequest({
        provider: "aws",
        baseUrl,
        path: "/v1/preflight",
        method: "GET",
        headers: authHeaders(cfg),
        fetchImpl,
        allowInsecureLoopback,
      });
      return { ok: true, provider: "aws", region };
    },

    async create(rawSpec = {}) {
      const spec = rawSpec && typeof rawSpec === "object" ? rawSpec : {};
      const confMode = assertConfidentialSupported(driver, spec.confidentialMode);
      const headers = authHeaders(spec);
      const instanceId = spec.instanceId || randomUUID();
      const cloudInit = buildEncryptedCloudInit({
        instanceId,
        workspaceDevice: spec.workspaceDevice || "/dev/nvme1n1",
        accessdSha256: spec.accessdSha256,
        controlPlanePublicKeyPem: spec.controlPlanePublicKeyPem,
        enrollmentUrl: spec.enrollmentUrl,
        ephemeralShred: Boolean(spec.ephemeralShred),
      });

      const body = {
        instanceType: spec.instanceType || (confMode === "amd-sev-snp" ? "c6a.large" : "t3.medium"),
        imageId: spec.imageId || "ami-hivra-encrypted",
        userDataBase64: Buffer.from(cloudInit.userData, "utf8").toString("base64"),
        ebsEncrypted: true,
        kmsKeyArn: spec.kmsKeyArn || null,
        cpuOptions: confMode === "amd-sev-snp" ? { AmdSevSnp: "enabled" } : undefined,
        tags: { "hivra:instance-id": instanceId },
      };

      const created = await providerJsonRequest({
        provider: "aws",
        baseUrl,
        path: "/v1/instances",
        method: "POST",
        headers,
        body,
        fetchImpl,
        allowInsecureLoopback,
      });

      const rawAccessdUrl = spec.accessdUrl || created?.accessdUrl || null;
      const safeAccessdUrl = rawAccessdUrl
        ? validateProviderBaseUrl(rawAccessdUrl, { allowInsecureLoopback, blockSsrfTargets: true })
        : null;

      return {
        provider: "aws",
        instanceId,
        providerResourceId: String(created?.instanceId || ""),
        encryptionTier: confMode === "amd-sev-snp" ? "confidential-sev-snp" : "standard-encrypted",
        confidentialMode: confMode,
        kmsKeyArn: spec.kmsKeyArn || null,
        ephemeralShred: Boolean(spec.ephemeralShred),
        accessdUrl: safeAccessdUrl,
        expectedAccessdSha256: spec.accessdSha256,
        userDataSha256: cloudInit.userDataSha256,
      };
    },

    verifyLockdown: accessd.verifyLockdown,

    async verifyAttestation(handle, opts = {}) {
      if (handle.encryptionTier !== "confidential-sev-snp") {
        throw new SandboxError("capability_unsupported", "Instance was not launched with AMD SEV-SNP confidential compute.");
      }
      const receipt = opts.receipt || (await providerJsonRequest({
        provider: "aws:accessd",
        baseUrl: handle.accessdUrl,
        path: "/v1/attestation",
        method: "GET",
        fetchImpl,
        allowInsecureLoopback,
        blockSsrfTargets: true,
      }));
      const result = verifyConfidentialReceipt({
        receipt,
        trustedAmdRootsPem: opts.trustedAmdRootsPem || [],
        trustedReleasePublicKeysPem: opts.trustedReleasePublicKeysPem || [],
        expectedInstanceId: handle.instanceId,
        expectedHardware: "amd-sev-snp",
        expectedNonce: opts.expectedNonce,
        now: opts.now,
      });
      if (!result.valid) {
        throw new SandboxError("attestation_failed", `AWS SEV-SNP attestation failed: ${result.reason}`, result);
      }
      return result;
    },

    exec: accessd.exec,
    issueBreakGlass: accessd.issueBreakGlass,
    listBreakGlass: accessd.listBreakGlass,
    revokeBreakGlass: accessd.revokeBreakGlass,
    readAuditLog: accessd.readAuditLog,

    async stop(handle) {
      await providerJsonRequest({
        provider: "aws",
        baseUrl,
        path: `/v1/instances/${encodePathSegment(handle?.providerResourceId, "providerResourceId")}/stop`,
        method: "POST",
        headers: authHeaders(handle),
        fetchImpl,
        allowInsecureLoopback,
      });
    },

    async destroy(handle, opts = {}) {
      await providerJsonRequest({
        provider: "aws",
        baseUrl,
        path: `/v1/instances/${encodePathSegment(handle?.providerResourceId, "providerResourceId")}`,
        method: "DELETE",
        headers: authHeaders(handle),
        fetchImpl,
        allowInsecureLoopback,
      });
      return {
        provider: "aws",
        instanceId: handle.instanceId,
        providerResourceId: handle.providerResourceId,
        cryptoShredded: Boolean(handle.ephemeralShred),
        destroyedAt: new Date().toISOString(),
      };
    },
  };

  return driver;
}
