import { randomUUID } from "node:crypto";
import { assertConfidentialSupported, SandboxError } from "../driver.mjs";
import { buildEncryptedCloudInit } from "../guest/cloud-init.mjs";
import { verifyConfidentialReceipt } from "../crypto/attestation.mjs";
import { createGuestAccessdOperations, encodePathSegment, providerJsonRequest, validateProviderBaseUrl } from "./http.mjs";

const GCP_PROJECT_RE = /^[a-z][a-z0-9-]{4,29}$/;
const GCP_ZONE_RE = /^[a-z]+-[a-z]+\d+-[a-z]$/;

export function createGcpDriver(config = {}) {
  const project = String(config.project || "hivra-project").trim();
  const zone = String(config.zone || "us-central1-a").trim();
  if (!GCP_PROJECT_RE.test(project)) {
    throw new SandboxError("invalid_config", `Invalid GCP project "${project}".`);
  }
  if (!GCP_ZONE_RE.test(zone)) {
    throw new SandboxError("invalid_config", `Invalid GCP zone "${zone}".`);
  }
  const baseUrl =
    config.baseUrl ||
    `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(project)}/zones/${encodeURIComponent(zone)}`;
  const fetchImpl = config.fetchImpl || globalThis.fetch;
  const allowInsecureLoopback = Boolean(config.allowInsecureLoopback);
  const accessd = createGuestAccessdOperations({ provider: "gcp", fetchImpl, allowInsecureLoopback });

  const authHeaders = (cfg) => {
    const token = String(cfg?.accessToken || config.accessToken || "").trim();
    if (!token) throw new SandboxError("unauthorized", "GCP OAuth2 accessToken is required (set GCP_ACCESS_TOKEN).");
    return { authorization: `Bearer ${token}` };
  };

  const driver = {
    capabilities: Object.freeze({
      provider: "gcp",
      encryptionAtRest: "luks2-volume",
      zeroStandingAccess: true,
      confidentialModes: Object.freeze(["none", "amd-sev-snp", "intel-tdx"]),
      supportsEphemeralShred: true,
      supportsByokKms: true,
    }),

    async preflight(cfg = {}) {
      await providerJsonRequest({
        provider: "gcp",
        baseUrl,
        path: "/instances?maxResults=1",
        method: "GET",
        headers: authHeaders(cfg),
        fetchImpl,
        allowInsecureLoopback,
      });
      return { ok: true, provider: "gcp", project, zone };
    },

    async create(rawSpec = {}) {
      const spec = rawSpec && typeof rawSpec === "object" ? rawSpec : {};
      const confMode = assertConfidentialSupported(driver, spec.confidentialMode);
      const headers = authHeaders(spec);
      const instanceId = spec.instanceId || randomUUID();
      const cloudInit = buildEncryptedCloudInit({
        instanceId,
        workspaceDevice: spec.workspaceDevice || "/dev/sdb",
        accessdSha256: spec.accessdSha256,
        controlPlanePublicKeyPem: spec.controlPlanePublicKeyPem,
        enrollmentUrl: spec.enrollmentUrl,
        ephemeralShred: Boolean(spec.ephemeralShred),
      });

      const confidentialInstanceConfig =
        confMode === "amd-sev-snp"
          ? { enableConfidentialCompute: true, confidentialInstanceType: "SEV_SNP" }
          : confMode === "intel-tdx"
            ? { enableConfidentialCompute: true, confidentialInstanceType: "TDX" }
            : undefined;

      const defaultMachine =
        confMode === "intel-tdx" ? "c3-standard-4" : confMode === "amd-sev-snp" ? "n2d-standard-2" : "e2-standard-2";

      const created = await providerJsonRequest({
        provider: "gcp",
        baseUrl,
        path: "/instances",
        method: "POST",
        headers,
        body: {
          name: spec.name || `hivra-sbx-${instanceId.slice(0, 8)}`,
          machineType: `zones/${zone}/machineTypes/${spec.machineType || defaultMachine}`,
          confidentialInstanceConfig,
          shieldedInstanceConfig: { enableSecureBoot: true, enableVtpm: true, enableIntegrityMonitoring: true },
          diskEncryptionKey: spec.kmsKeyName ? { kmsKeyName: spec.kmsKeyName } : undefined,
          metadata: { items: [{ key: "user-data", value: cloudInit.userData }] },
        },
        fetchImpl,
        allowInsecureLoopback,
      });

      const tier =
        confMode === "amd-sev-snp"
          ? "confidential-sev-snp"
          : confMode === "intel-tdx"
            ? "confidential-tdx"
            : "standard-encrypted";

      const safeAccessdUrl = spec.accessdUrl
        ? validateProviderBaseUrl(spec.accessdUrl, { allowInsecureLoopback, blockSsrfTargets: true })
        : null;

      return {
        provider: "gcp",
        instanceId,
        providerResourceId: String(created?.targetId || created?.name || ""),
        encryptionTier: tier,
        confidentialMode: confMode,
        kmsKeyName: spec.kmsKeyName || null,
        ephemeralShred: Boolean(spec.ephemeralShred),
        accessdUrl: safeAccessdUrl,
        expectedAccessdSha256: spec.accessdSha256,
        userDataSha256: cloudInit.userDataSha256,
      };
    },

    verifyLockdown: accessd.verifyLockdown,

    async verifyAttestation(handle, opts = {}) {
      if (handle.encryptionTier === "standard-encrypted") {
        throw new SandboxError("capability_unsupported", "Instance was not launched with GCP Confidential Compute.");
      }
      const expectedHardware =
        handle.encryptionTier === "confidential-tdx" ? "intel-tdx" : "amd-sev-snp";
      const receipt = opts.receipt || (await providerJsonRequest({
        provider: "gcp:accessd",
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
        trustedIntelRootsPem: opts.trustedIntelRootsPem || [],
        trustedReleasePublicKeysPem: opts.trustedReleasePublicKeysPem || [],
        expectedInstanceId: handle.instanceId,
        expectedHardware,
        expectedNonce: opts.expectedNonce,
        now: opts.now,
      });
      if (!result.valid) {
        throw new SandboxError("attestation_failed", `GCP confidential attestation failed: ${result.reason}`, result);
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
        provider: "gcp",
        baseUrl,
        path: `/instances/${encodePathSegment(handle?.providerResourceId, "providerResourceId")}/stop`,
        method: "POST",
        headers: authHeaders(handle),
        fetchImpl,
        allowInsecureLoopback,
      });
    },

    async destroy(handle, opts = {}) {
      await providerJsonRequest({
        provider: "gcp",
        baseUrl,
        path: `/instances/${encodePathSegment(handle?.providerResourceId, "providerResourceId")}`,
        method: "DELETE",
        headers: authHeaders(handle),
        fetchImpl,
        allowInsecureLoopback,
      });
      return {
        provider: "gcp",
        instanceId: handle.instanceId,
        providerResourceId: handle.providerResourceId,
        cryptoShredded: Boolean(handle.ephemeralShred),
        destroyedAt: new Date().toISOString(),
      };
    },
  };

  return driver;
}
