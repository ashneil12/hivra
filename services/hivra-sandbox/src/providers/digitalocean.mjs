import { randomUUID } from "node:crypto";
import { assertConfidentialSupported, SandboxError } from "../driver.mjs";
import { buildEncryptedCloudInit } from "../guest/cloud-init.mjs";
import { createGuestAccessdOperations, encodePathSegment, providerJsonRequest, validateProviderBaseUrl } from "./http.mjs";

const DEFAULT_DO_API = "https://api.digitalocean.com/v2";

export function createDigitalOceanDriver(config = {}) {
  const baseUrl = config.baseUrl || DEFAULT_DO_API;
  const fetchImpl = config.fetchImpl || globalThis.fetch;
  const allowInsecureLoopback = Boolean(config.allowInsecureLoopback);
  const accessd = createGuestAccessdOperations({ provider: "digitalocean", fetchImpl, allowInsecureLoopback });

  const authHeaders = (token) => {
    const clean = String(token || config.apiToken || "").trim();
    if (!clean) {
      throw new SandboxError("unauthorized", "DigitalOcean apiToken is required (set DIGITALOCEAN_API_TOKEN).");
    }
    return { authorization: `Bearer ${clean}` };
  };

  const driver = {
    capabilities: Object.freeze({
      provider: "digitalocean",
      encryptionAtRest: "luks2-volume",
      zeroStandingAccess: true,
      confidentialModes: Object.freeze(["none"]),
      supportsEphemeralShred: true,
      supportsByokKms: false,
    }),

    async preflight(cfg = {}) {
      const resp = await providerJsonRequest({
        provider: "digitalocean",
        baseUrl,
        path: "/account",
        headers: authHeaders(cfg?.apiToken),
        fetchImpl,
        allowInsecureLoopback,
      });
      return { ok: true, provider: "digitalocean", status: resp?.account?.status || "active" };
    },

    async create(rawSpec = {}) {
      const spec = rawSpec && typeof rawSpec === "object" ? rawSpec : {};
      assertConfidentialSupported(driver, spec.confidentialMode);
      const headers = authHeaders(spec.apiToken);
      const instanceId = spec.instanceId || randomUUID();
      const cloudInit = buildEncryptedCloudInit({
        instanceId,
        workspaceDevice: spec.workspaceDevice || "/dev/vdb",
        accessdSha256: spec.accessdSha256,
        controlPlanePublicKeyPem: spec.controlPlanePublicKeyPem,
        enrollmentUrl: spec.enrollmentUrl,
        ephemeralShred: Boolean(spec.ephemeralShred),
      });

      const created = await providerJsonRequest({
        provider: "digitalocean",
        baseUrl,
        path: "/droplets",
        method: "POST",
        headers,
        body: {
          name: spec.name || `hivra-sbx-${instanceId.slice(0, 8)}`,
          region: spec.region || "nyc3",
          size: spec.size || "s-2vcpu-4gb",
          image: spec.image || "ubuntu-24-04-x64",
          user_data: cloudInit.userData,
          tags: ["hivra-sandbox", `hivra-id:${instanceId}`],
        },
        fetchImpl,
        allowInsecureLoopback,
      });

      const droplet = created?.droplet || {};
      const safeAccessdUrl = spec.accessdUrl
        ? validateProviderBaseUrl(spec.accessdUrl, { allowInsecureLoopback, blockSsrfTargets: true })
        : null;
      return {
        provider: "digitalocean",
        instanceId,
        providerResourceId: String(droplet.id || ""),
        encryptionTier: "standard-encrypted",
        ephemeralShred: Boolean(spec.ephemeralShred),
        accessdUrl: safeAccessdUrl,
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
        provider: "digitalocean",
        baseUrl,
        path: `/droplets/${encodePathSegment(handle?.providerResourceId, "providerResourceId")}/actions`,
        method: "POST",
        headers: authHeaders(handle.apiToken),
        body: { type: "shutdown" },
        fetchImpl,
        allowInsecureLoopback,
      });
    },

    async destroy(handle, opts = {}) {
      await providerJsonRequest({
        provider: "digitalocean",
        baseUrl,
        path: `/droplets/${encodePathSegment(handle?.providerResourceId, "providerResourceId")}`,
        method: "DELETE",
        headers: authHeaders(handle.apiToken),
        fetchImpl,
        allowInsecureLoopback,
      });
      return {
        provider: "digitalocean",
        instanceId: handle.instanceId,
        providerResourceId: handle.providerResourceId,
        cryptoShredded: Boolean(handle.ephemeralShred),
        destroyedAt: new Date().toISOString(),
      };
    },
  };

  return driver;
}
