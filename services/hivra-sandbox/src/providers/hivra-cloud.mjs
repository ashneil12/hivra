import { assertConfidentialSupported, SandboxError } from "../driver.mjs";
import { verifyConfidentialReceipt } from "../crypto/attestation.mjs";
import { computePublicKeySha256, verifyAuditChain } from "../crypto/audit-chain.mjs";
import { verifySignedLockdownReceipt } from "../guest/accessd-bundle.mjs";
import { providerJsonRequest } from "./http.mjs";

const DEFAULT_HIVRA_API = "https://hivra.cloud";

function posixSingleQuote(arg) {
  return `'${String(arg).replaceAll("'", "'\\''")}'`;
}

export function createHivraCloudDriver(config = {}) {
  const baseUrl = config.baseUrl || DEFAULT_HIVRA_API;
  const fetchImpl = config.fetchImpl || globalThis.fetch;
  const allowInsecureLoopback = Boolean(config.allowInsecureLoopback);

  const authHeaders = (cfg = {}) => {
    const key = String(cfg.apiKey || config.apiKey || "").trim();
    if (!key) throw new SandboxError("unauthorized", "Hivra Cloud API key is required.");
    return { authorization: `Bearer ${key}` };
  };

  const driver = {
    capabilities: Object.freeze({
      provider: "hivra-cloud",
      encryptionAtRest: "luks2-volume",
      zeroStandingAccess: true,
      confidentialModes: Object.freeze(["none", "amd-sev-snp", "intel-tdx"]),
      supportsEphemeralShred: true,
      supportsByokKms: true,
    }),

    async preflight(cfg = {}) {
      const resp = await providerJsonRequest({
        provider: "hivra-cloud",
        baseUrl,
        path: "/api/v1/sandboxes?limit=1",
        headers: authHeaders(cfg),
        fetchImpl,
        allowInsecureLoopback,
      });
      return { ok: true, provider: "hivra-cloud", reachable: Boolean(resp) };
    },

    async create(spec) {
      const confMode = assertConfidentialSupported(driver, spec?.confidentialMode);
      const security = {
        encryptionTier: confMode === "none" ? "standard" : "confidential",
        ...(confMode !== "none" ? { confidentialHardware: confMode } : {}),
        storageMode: spec.ephemeralShred ? "ephemeral-shred" : "persistent",
        ...(spec.ownerAuthPubkey ? { ownerAuthPubkey: spec.ownerAuthPubkey } : {}),
      };
      const created = await providerJsonRequest({
        provider: "hivra-cloud",
        baseUrl,
        path: "/api/v1/sandboxes",
        method: "POST",
        headers: authHeaders(spec),
        body: {
          name: spec.name,
          preset: spec.preset || "ubuntu-dev",
          size: spec.size || "small",
          security,
        },
        fetchImpl,
        allowInsecureLoopback,
      });
      const id = String(created?.id || created?.sandbox?.id || "");
      return {
        provider: "hivra-cloud",
        instanceId: id,
        providerResourceId: id,
        encryptionTier:
          confMode === "amd-sev-snp"
            ? "confidential-sev-snp"
            : confMode === "intel-tdx"
              ? "confidential-tdx"
              : "standard-encrypted",
        confidentialMode: confMode,
        ephemeralShred: Boolean(spec.ephemeralShred),
      };
    },

    async verifyLockdown(handle) {
      const resp = await providerJsonRequest({
        provider: "hivra-cloud",
        baseUrl,
        path: `/api/v1/sandboxes/${encodeURIComponent(handle.instanceId)}/attestation`,
        headers: authHeaders(handle),
        fetchImpl,
        allowInsecureLoopback,
      });
      if (!resp?.lockdownReceipt || typeof resp?.guestPublicKeyPem !== "string" || !resp.guestPublicKeyPem.trim()) {
        throw new SandboxError(
          "lockdown_unverified",
          "Hivra Cloud attestation response missing signed lockdown receipt or guest public key.",
        );
      }
      if (handle.guestPubkeySha256 || handle.guestPublicKeyPem) {
        let actualSha;
        try {
          actualSha = computePublicKeySha256(resp.guestPublicKeyPem);
        } catch {
          throw new SandboxError("lockdown_unverified", "Hivra Cloud attestation response contains invalid public key.");
        }
        if (handle.guestPubkeySha256 && actualSha !== String(handle.guestPubkeySha256).trim().toLowerCase()) {
          throw new SandboxError("lockdown_unverified", "Guest public key does not match pinned guestPubkeySha256.");
        }
        if (handle.guestPublicKeyPem) {
          let expectedSha;
          try {
            expectedSha = computePublicKeySha256(handle.guestPublicKeyPem);
          } catch {
            throw new SandboxError("lockdown_unverified", "Pinned handle.guestPublicKeyPem is invalid.");
          }
          if (actualSha !== expectedSha) {
            throw new SandboxError("lockdown_unverified", "Guest public key does not match pinned guestPublicKeyPem.");
          }
        }
      }
      const check = verifySignedLockdownReceipt(resp.lockdownReceipt, resp.guestPublicKeyPem, {
        instanceId: handle.instanceId,
        accessdSha256: handle.expectedAccessdSha256,
      });
      if (!check.valid) {
        throw new SandboxError("lockdown_unverified", `Lockdown receipt verification failed: ${check.reason}`);
      }
      return { verified: true, ...resp };
    },

    async verifyAttestation(handle, opts = {}) {
      const resp = opts.receipt
        ? { receipt: opts.receipt }
        : await providerJsonRequest({
            provider: "hivra-cloud",
            baseUrl,
            path: `/api/v1/sandboxes/${encodeURIComponent(handle.instanceId)}/attestation`,
            headers: authHeaders(handle),
            fetchImpl,
            allowInsecureLoopback,
          });
      if (!resp?.receipt) {
        throw new SandboxError(
          "attestation_failed",
          "Hivra Cloud attestation response missing hardware confidential attestation receipt.",
        );
      }
      const expectedHardware =
        handle.encryptionTier === "confidential-sev-snp"
          ? "amd-sev-snp"
          : handle.encryptionTier === "confidential-tdx"
            ? "intel-tdx"
            : opts.expectedHardware;
      const result = verifyConfidentialReceipt({
        receipt: resp.receipt,
        trustedAmdRootsPem: opts.trustedAmdRootsPem || [],
        trustedIntelRootsPem: opts.trustedIntelRootsPem || [],
        trustedReleasePublicKeysPem: opts.trustedReleasePublicKeysPem || [],
        expectedInstanceId: handle.instanceId,
        expectedHardware,
        expectedNonce: opts.expectedNonce,
        now: opts.now,
      });
      if (!result.valid) {
        throw new SandboxError("attestation_failed", `Hivra Cloud attestation failed: ${result.reason}`, result);
      }
      return result;
    },

    async exec(handle, req) {
      let command = "";
      if (typeof req?.command === "string" && req.command.trim()) {
        command = req.command;
      } else if (Array.isArray(req?.argv) && req.argv.length > 0) {
        command = req.argv.map(posixSingleQuote).join(" ");
      } else {
        throw new SandboxError("invalid_request", "exec requires non-empty command or argv[].");
      }
      return providerJsonRequest({
        provider: "hivra-cloud",
        baseUrl,
        path: `/api/v1/sandboxes/${encodeURIComponent(handle.instanceId)}/exec`,
        method: "POST",
        headers: authHeaders(handle),
        body: { command },
        fetchImpl,
        allowInsecureLoopback,
      });
    },

    async issueBreakGlass(handle, req) {
      return providerJsonRequest({
        provider: "hivra-cloud",
        baseUrl,
        path: `/api/v1/sandboxes/${encodeURIComponent(handle.instanceId)}/access-grants`,
        method: "POST",
        headers: authHeaders(handle),
        body: {
          mode: req.mode || "pending_approval",
          scopes: req.scopes,
          ttlSeconds: req.ttlSeconds,
          granteeLabel: req.granteeLabel,
          reason: req.reason,
        },
        fetchImpl,
        allowInsecureLoopback,
      });
    },

    async listBreakGlass(handle, opts = {}) {
      const qs = Number.isInteger(opts.limit) ? `?limit=${opts.limit}` : "";
      return providerJsonRequest({
        provider: "hivra-cloud",
        baseUrl,
        path: `/api/v1/sandboxes/${encodeURIComponent(handle.instanceId)}/access-grants${qs}`,
        method: "GET",
        headers: authHeaders(handle),
        fetchImpl,
        allowInsecureLoopback,
      });
    },

    async revokeBreakGlass(handle, grantId) {
      return providerJsonRequest({
        provider: "hivra-cloud",
        baseUrl,
        path: `/api/v1/access-grants/${encodeURIComponent(grantId)}`,
        method: "DELETE",
        headers: authHeaders(handle),
        fetchImpl,
        allowInsecureLoopback,
      });
    },

    async readAuditLog(handle, opts = {}) {
      const qs = opts.verify ? "?verify=true" : "";
      const resp = await providerJsonRequest({
        provider: "hivra-cloud",
        baseUrl,
        path: `/api/v1/sandboxes/${encodeURIComponent(handle.instanceId)}/access-log${qs}`,
        headers: authHeaders(handle),
        fetchImpl,
        allowInsecureLoopback,
      });
      if (opts.verify) {
        const pinnedKey = handle.guestPublicKeyPem || opts.guestPublicKeyPem;
        if (!pinnedKey) {
          throw new SandboxError(
            "audit_chain_invalid",
            "Pinned guestPublicKeyPem is required to verify the audit chain offline (refusing unpinned server key).",
          );
        }
        let entries = null;
        if (Array.isArray(resp?.entries)) {
          entries = resp.entries;
        } else if (Array.isArray(resp?.events)) {
          entries = resp.events
            .filter((e) => e && typeof e === "object" && e.source === "guest_audit_chain")
            .map((e) => ({
              instanceId: e.instanceId ?? resp.instanceId ?? handle.instanceId,
              seq: e.seq,
              eventAt: e.eventAt,
              actorClass: e.actorClass,
              grantId: e.grantId ?? null,
              channel: e.channel,
              summary: e.summary ?? {},
              prevHash: e.prevHash,
              entryHash: e.entryHash,
              guestSig: e.guestSig,
            }))
            .sort((a, b) => Number(a.seq) - Number(b.seq));
        }
        if (!entries) {
          throw new SandboxError(
            "audit_chain_invalid",
            "Access log response missing entries or events array for verification.",
          );
        }
        const check = verifyAuditChain(entries, pinnedKey, handle.instanceId);
        if (!check.valid) {
          throw new SandboxError("audit_chain_invalid", `Audit chain invalid: ${check.reason}`, check);
        }
        return { ...resp, entries, verified: true, verification: check };
      }
      return resp;
    },

    async stop(handle) {
      await providerJsonRequest({
        provider: "hivra-cloud",
        baseUrl,
        path: `/api/v1/sandboxes/${encodeURIComponent(handle.instanceId)}/stop`,
        method: "POST",
        headers: authHeaders(handle),
        fetchImpl,
        allowInsecureLoopback,
      });
    },

    async destroy(handle, opts = {}) {
      const requestShred = opts.cryptoShred !== false;
      const resp = await providerJsonRequest({
        provider: "hivra-cloud",
        baseUrl,
        path: `/api/v1/sandboxes/${encodeURIComponent(handle.instanceId)}?cryptoShred=${requestShred ? "true" : "false"}`,
        method: "DELETE",
        headers: authHeaders(handle),
        fetchImpl,
        allowInsecureLoopback,
      });
      return {
        provider: "hivra-cloud",
        instanceId: handle.instanceId,
        providerResourceId: handle.providerResourceId,
        cryptoShredded: Boolean(resp?.cryptoShredded ?? handle.ephemeralShred),
        destroyedAt: new Date().toISOString(),
      };
    },
  };

  return driver;
}
