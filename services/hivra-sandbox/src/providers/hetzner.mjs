import { randomUUID } from "node:crypto";
import { assertConfidentialSupported, SandboxError } from "../driver.mjs";
import { buildEncryptedCloudInit } from "../guest/cloud-init.mjs";
import {
  createGuestAccessdOperations,
  encodePathSegment,
  isBlockedSsrfHost,
  isValidIpv4Address,
  providerJsonRequest,
  validateProviderBaseUrl,
} from "./http.mjs";

const DEFAULT_HETZNER_API = "https://api.hetzner.cloud/v1";

export function createHetznerDriver(config = {}) {
  const baseUrl = config.baseUrl || DEFAULT_HETZNER_API;
  const fetchImpl = config.fetchImpl || globalThis.fetch;
  const allowInsecureLoopback = Boolean(config.allowInsecureLoopback);
  const accessd = createGuestAccessdOperations({ provider: "hetzner", fetchImpl, allowInsecureLoopback });

  const authHeaders = (token) => {
    const clean = String(token || config.apiToken || "").trim();
    if (!clean) throw new SandboxError("unauthorized", "Hetzner Cloud apiToken is required (set HETZNER_API_TOKEN).");
    return { authorization: `Bearer ${clean}` };
  };

  const driver = {
    capabilities: Object.freeze({
      provider: "hetzner",
      encryptionAtRest: "luks2-volume",
      zeroStandingAccess: true,
      confidentialModes: Object.freeze(["none"]),
      supportsEphemeralShred: true,
      supportsByokKms: false,
    }),

    async preflight(cfg = {}) {
      const resp = await providerJsonRequest({
        provider: "hetzner",
        baseUrl,
        path: "/locations",
        headers: authHeaders(cfg?.apiToken),
        fetchImpl,
        allowInsecureLoopback,
      });
      return { ok: true, provider: "hetzner", locations: (resp?.locations || []).length };
    },

    async create(rawSpec = {}) {
      const spec = rawSpec && typeof rawSpec === "object" ? rawSpec : {};
      assertConfidentialSupported(driver, spec.confidentialMode);
      const headers = authHeaders(spec.apiToken);
      const instanceId = spec.instanceId || randomUUID();
      const cloudInit = buildEncryptedCloudInit({
        instanceId,
        workspaceDevice: spec.workspaceDevice || "/dev/sdb",
        accessdSha256: spec.accessdSha256,
        controlPlanePublicKeyPem: spec.controlPlanePublicKeyPem,
        enrollmentUrl: spec.enrollmentUrl,
        ephemeralShred: Boolean(spec.ephemeralShred),
      });

      const created = await providerJsonRequest({
        provider: "hetzner",
        baseUrl,
        path: "/servers",
        method: "POST",
        headers,
        body: {
          name: spec.name || `hivra-sbx-${instanceId.slice(0, 8)}`,
          server_type: spec.serverType || "cx22",
          image: spec.image || "ubuntu-24.04",
          location: spec.location || "nbg1",
          user_data: cloudInit.userData,
          labels: { "hivra.sandbox": "true", "hivra.instance_id": instanceId },
        },
        fetchImpl,
        allowInsecureLoopback,
      });

      const server = created?.server || {};
      let derivedAccessdUrl = null;
      if (spec.accessdUrl) {
        derivedAccessdUrl = validateProviderBaseUrl(spec.accessdUrl, { allowInsecureLoopback, blockSsrfTargets: true });
      } else if (
        typeof server.public_net?.ipv4?.ip === "string" &&
        isValidIpv4Address(server.public_net.ipv4.ip) &&
        !isBlockedSsrfHost(server.public_net.ipv4.ip, { allowLoopback: false })
      ) {
        derivedAccessdUrl = `https://${server.public_net.ipv4.ip.trim()}:9443`;
      }
      return {
        provider: "hetzner",
        instanceId,
        providerResourceId: String(server.id || ""),
        encryptionTier: "standard-encrypted",
        ephemeralShred: Boolean(spec.ephemeralShred),
        accessdUrl: derivedAccessdUrl,
        expectedAccessdSha256: spec.accessdSha256,
        userDataSha256: cloudInit.userDataSha256,
      };
    },

    verifyLockdown: accessd.verifyLockdown,
    exec: accessd.exec,
    issueBreakGlass: accessd.issueBreakGlass,
    listBreakGlass: accessd.listBreakGlass,
    revokeBreakGlass: accessd.revokeBreakGlass,
    readAuditLog: accessd.readAuditLog,

    async stop(handle) {
      await providerJsonRequest({
        provider: "hetzner",
        baseUrl,
        path: `/servers/${encodePathSegment(handle?.providerResourceId, "providerResourceId")}/actions/shutdown`,
        method: "POST",
        headers: authHeaders(handle.apiToken),
        fetchImpl,
        allowInsecureLoopback,
      });
    },

    async destroy(handle, opts = {}) {
      await providerJsonRequest({
        provider: "hetzner",
        baseUrl,
        path: `/servers/${encodePathSegment(handle?.providerResourceId, "providerResourceId")}`,
        method: "DELETE",
        headers: authHeaders(handle.apiToken),
        fetchImpl,
        allowInsecureLoopback,
      });
      return {
        provider: "hetzner",
        instanceId: handle.instanceId,
        providerResourceId: handle.providerResourceId,
        cryptoShredded: Boolean(handle.ephemeralShred),
        destroyedAt: new Date().toISOString(),
      };
    },
  };

  return driver;
}
