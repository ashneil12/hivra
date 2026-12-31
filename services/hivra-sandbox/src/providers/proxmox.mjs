import { randomUUID } from "node:crypto";
import { assertConfidentialSupported, SandboxError } from "../driver.mjs";
import { buildEncryptedCloudInit } from "../guest/cloud-init.mjs";
import { verifyConfidentialReceipt } from "../crypto/attestation.mjs";
import { createGuestAccessdOperations, encodePathSegment, providerJsonRequest, validateProviderBaseUrl } from "./http.mjs";

const PVE_TOKEN_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+![A-Za-z0-9._-]+=.{8,}$/;
const PVE_NODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function createProxmoxDriver(config = {}) {
  const baseUrl = config.baseUrl || "https://127.0.0.1:8006/api2/json";
  const node = String(config.node || "pve").trim();
  if (!PVE_NODE_RE.test(node)) {
    throw new SandboxError("invalid_config", `Invalid Proxmox node name "${node}".`);
  }
  const fetchImpl = config.fetchImpl || globalThis.fetch;
  const allowInsecureLoopback = Boolean(config.allowInsecureLoopback);
  const accessd = createGuestAccessdOperations({ provider: "proxmox", fetchImpl, allowInsecureLoopback });

  const authHeaders = (cfg) => {
    const token = String(cfg?.apiToken || config.apiToken || "").trim();
    if (!PVE_TOKEN_RE.test(token)) {
      throw new SandboxError(
        "unauthorized",
        "Proxmox API token must be formatted as user@realm!tokenid=secret (set PROXMOX_API_TOKEN).",
      );
    }
    return { authorization: `PVEAPIToken=${token}` };
  };

  const resolveNode = (override) => {
    const target = String(override || node).trim();
    if (!PVE_NODE_RE.test(target)) {
      throw new SandboxError("invalid_request", `Invalid Proxmox node name "${target}".`);
    }
    return target;
  };

  const driver = {
    capabilities: Object.freeze({
      provider: "proxmox",
      encryptionAtRest: "luks2-volume",
      zeroStandingAccess: true,
      confidentialModes: Object.freeze(["none", "amd-sev-snp", "intel-tdx"]),
      supportsEphemeralShred: true,
      supportsByokKms: true,
    }),

    async preflight(rawCfg = {}) {
      const cfg = rawCfg && typeof rawCfg === "object" ? rawCfg : {};
      const targetNode = resolveNode(cfg.node);
      const resp = await providerJsonRequest({
        provider: "proxmox",
        baseUrl,
        path: `/nodes/${encodePathSegment(targetNode, "node")}/status`,
        headers: authHeaders(cfg),
        fetchImpl,
        allowInsecureLoopback,
      });
      return { ok: true, provider: "proxmox", node: targetNode, status: resp?.data || {} };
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

      const vmid = Number(spec.vmid || 2000);
      const targetNode = resolveNode(spec.node);
      await providerJsonRequest({
        provider: "proxmox",
        baseUrl,
        path: `/nodes/${encodePathSegment(targetNode, "node")}/qemu`,
        method: "POST",
        headers,
        body: {
          vmid,
          name: spec.name || `hivra-sbx-${instanceId.slice(0, 8)}`,
          cores: spec.cores || 2,
          memory: spec.memoryMb || 2048,
          vga: "none",
          scsi1: `${spec.storage || "local-lvm"}:${spec.workspaceGb || 20}`,
          confidentialMode: confMode,
          userDataSha256: cloudInit.userDataSha256,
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
        provider: "proxmox",
        node: targetNode,
        instanceId,
        providerResourceId: String(vmid),
        encryptionTier: tier,
        confidentialMode: confMode,
        ephemeralShred: Boolean(spec.ephemeralShred),
        accessdUrl: safeAccessdUrl,
        expectedAccessdSha256: spec.accessdSha256,
        userDataSha256: cloudInit.userDataSha256,
      };
    },

    verifyLockdown: accessd.verifyLockdown,

    async verifyAttestation(handle, opts = {}) {
      if (handle.encryptionTier === "standard-encrypted") {
        throw new SandboxError("capability_unsupported", "Proxmox VM was not configured for SEV-SNP/TDX confidential compute.");
      }
      const expectedHardware =
        handle.encryptionTier === "confidential-tdx" ? "intel-tdx" : "amd-sev-snp";
      const receipt = opts.receipt || (await providerJsonRequest({
        provider: "proxmox:accessd",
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
        throw new SandboxError("attestation_failed", `Proxmox confidential attestation failed: ${result.reason}`, result);
      }
      return result;
    },

    exec: accessd.exec,
    issueBreakGlass: accessd.issueBreakGlass,
    listBreakGlass: accessd.listBreakGlass,
    revokeBreakGlass: accessd.revokeBreakGlass,
    readAuditLog: accessd.readAuditLog,

    async stop(handle) {
      const targetNode = resolveNode(handle?.node);
      await providerJsonRequest({
        provider: "proxmox",
        baseUrl,
        path: `/nodes/${encodePathSegment(targetNode, "node")}/qemu/${encodePathSegment(handle?.providerResourceId, "providerResourceId")}/status/stop`,
        method: "POST",
        headers: authHeaders(handle),
        fetchImpl,
        allowInsecureLoopback,
      });
    },

    async destroy(handle, opts = {}) {
      const targetNode = resolveNode(handle?.node);
      await providerJsonRequest({
        provider: "proxmox",
        baseUrl,
        path: `/nodes/${encodePathSegment(targetNode, "node")}/qemu/${encodePathSegment(handle?.providerResourceId, "providerResourceId")}?purge=1&destroy-unreferenced-disks=1`,
        method: "DELETE",
        headers: authHeaders(handle),
        fetchImpl,
        allowInsecureLoopback,
      });
      return {
        provider: "proxmox",
        instanceId: handle.instanceId,
        providerResourceId: handle.providerResourceId,
        cryptoShredded: Boolean(handle.ephemeralShred),
        destroyedAt: new Date().toISOString(),
      };
    },
  };

  return driver;
}
