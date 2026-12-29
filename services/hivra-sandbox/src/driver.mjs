export const SUPPORTED_PROVIDERS = Object.freeze([
  "hetzner",
  "aws",
  "gcp",
  "digitalocean",
  "proxmox",
  "hivra-cloud",
]);

export const CONFIDENTIAL_MODES = Object.freeze(["none", "amd-sev-snp", "intel-tdx"]);

export class SandboxError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "SandboxError";
    this.code = code;
    this.details = details;
  }
}

const REQUIRED_DRIVER_METHODS = Object.freeze([
  "preflight",
  "create",
  "verifyLockdown",
  "exec",
  "issueBreakGlass",
  "revokeBreakGlass",
  "readAuditLog",
  "stop",
  "destroy",
]);

/**
 * Validates that a provider driver satisfies the strict SandboxProviderDriver contract.
 */
export function assertValidDriver(driver) {
  if (!driver || typeof driver !== "object") {
    throw new SandboxError("invalid_driver", "Driver must be a non-null object.");
  }
  const caps = driver.capabilities;
  if (!caps || typeof caps !== "object") {
    throw new SandboxError("invalid_driver", "Driver missing capabilities declaration.");
  }
  if (!SUPPORTED_PROVIDERS.includes(caps.provider) && caps.provider !== "baremetal") {
    throw new SandboxError("invalid_driver", `Unknown provider capability "${String(caps.provider)}".`);
  }
  if (caps.encryptionAtRest !== "luks2-volume") {
    throw new SandboxError("invalid_driver", `Provider "${caps.provider}" must declare encryptionAtRest="luks2-volume".`);
  }
  if (caps.zeroStandingAccess !== true) {
    throw new SandboxError("invalid_driver", `Provider "${caps.provider}" must declare zeroStandingAccess=true.`);
  }
  if (
    !Array.isArray(caps.confidentialModes) ||
    caps.confidentialModes.length === 0 ||
    !caps.confidentialModes.every((mode) => CONFIDENTIAL_MODES.includes(mode))
  ) {
    throw new SandboxError("invalid_driver", `Provider "${caps.provider}" has invalid confidentialModes.`);
  }
  if (typeof caps.supportsEphemeralShred !== "boolean" || typeof caps.supportsByokKms !== "boolean") {
    throw new SandboxError("invalid_driver", `Provider "${caps.provider}" missing boolean feature flags.`);
  }
  for (const method of REQUIRED_DRIVER_METHODS) {
    if (typeof driver[method] !== "function") {
      throw new SandboxError("invalid_driver", `Provider "${caps.provider}" missing method "${method}()".`);
    }
  }
  const supportsConfidential = caps.confidentialModes.some((m) => m !== "none");
  if (supportsConfidential && typeof driver.verifyAttestation !== "function") {
    throw new SandboxError(
      "invalid_driver",
      `Provider "${caps.provider}" declares confidential compute support without verifyAttestation().`,
    );
  }
  return driver;
}

/**
 * Normalizes CLI/API confidential flags ("sev-snp" -> "amd-sev-snp", "tdx" -> "intel-tdx").
 */
export function normalizeConfidentialMode(raw) {
  if (raw == null || raw === "" || raw === "none" || raw === false) return "none";
  const value = String(raw).trim().toLowerCase();
  if (value === "sev-snp" || value === "amd-sev-snp") return "amd-sev-snp";
  if (value === "tdx" || value === "intel-tdx") return "intel-tdx";
  throw new SandboxError(
    "capability_unsupported",
    `Unsupported confidential compute mode "${String(raw)}". Expected "sev-snp", "amd-sev-snp", "tdx", or "intel-tdx".`,
  );
}

/**
 * Enforces fail-closed confidential compute capability checks against a provider driver.
 */
export function assertConfidentialSupported(driver, requestedMode) {
  const mode = normalizeConfidentialMode(requestedMode);
  if (mode === "none") return "none";
  if (!driver.capabilities.confidentialModes.includes(mode)) {
    throw new SandboxError(
      "capability_unsupported",
      `Provider "${driver.capabilities.provider}" does not support confidential mode "${mode}". Supported confidential providers: aws (amd-sev-snp), gcp (amd-sev-snp, intel-tdx), proxmox (SEV-SNP/TDX hosts), hivra-cloud.`,
      { provider: driver.capabilities.provider, requestedMode: mode },
    );
  }
  return mode;
}

export function createProviderRegistry(drivers) {
  const map = new Map();
  for (const driver of drivers) {
    assertValidDriver(driver);
    map.set(driver.capabilities.provider, driver);
  }
  return {
    list() {
      return [...map.values()].map((d) => ({ ...d.capabilities }));
    },
    get(providerName) {
      const normalized = String(providerName || "").trim().toLowerCase();
      const alias = normalized === "baremetal" ? "proxmox" : normalized;
      const found = map.get(alias);
      if (!found) {
        throw new SandboxError(
          "unknown_provider",
          `Unknown provider "${String(providerName)}". Available: ${[...map.keys()].join(", ")}.`,
        );
      }
      return found;
    },
  };
}
