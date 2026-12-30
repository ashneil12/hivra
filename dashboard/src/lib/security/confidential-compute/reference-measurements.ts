import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import {
  INTEL_TDX_QE3_ISV_PROD_ID,
  REFERENCE_MEASUREMENTS_DOMAIN,
  type ReferenceMeasurementsManifest,
  type SevSnpReferenceMeasurement,
  type SevSnpTcbVersion,
  type SignedReferenceMeasurementsManifest,
  type TdxReferenceMeasurement,
} from "./types";

const HEX_16_BYTES_RE = /^[0-9a-f]{32}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SHA384_HEX_RE = /^[0-9a-f]{96}$/;
const TDX_SVN_HEX_RE = /^[0-9a-f]{32}$/;
const BASE64URL_SIG_RE = /^[A-Za-z0-9_-]{86}$/;
const RELEASE_ID_RE = /^[A-Za-z0-9._-]{3,80}$/;
const KERNEL_SEMVER_RE = /^(\d+)\.(\d+)(?:\.(\d+))?(?:[.-][A-Za-z0-9._-]+)?$/;
const CLOCK_SKEW_TOLERANCE_MS = 60_000;

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const sorted: Record<string, unknown> = {};
  for (const [key, entryValue] of entries) {
    sorted[key] = canonicalizeValue(entryValue);
  }
  return sorted;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

export function computePublicKeySpkiSha256(publicKeyPem: string): string {
  const pubKey = createPublicKey(publicKeyPem);
  if (pubKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Reference measurements release public key must be Ed25519.");
  }
  const der = pubKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex");
}

function isValidByte(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 255;
}

function isKernelAtLeast68(version: string): boolean {
  const m = KERNEL_SEMVER_RE.exec(version.trim());
  if (!m) return false;
  const major = Number.parseInt(m[1], 10);
  const minor = Number.parseInt(m[2], 10);
  return major > 6 || (major === 6 && minor >= 8);
}

function validateSevSnpTcb(tcb: SevSnpTcbVersion): string | null {
  if (
    !tcb ||
    !isValidByte(tcb.bootLoader) ||
    !isValidByte(tcb.tee) ||
    !isValidByte(tcb.snp) ||
    !isValidByte(tcb.microcode)
  ) {
    return "Invalid SEV-SNP minTcb tuple (each field must be uint8).";
  }
  return null;
}

function validateSevSnpEntry(entry: SevSnpReferenceMeasurement): string | null {
  if (!entry || !SHA384_HEX_RE.test(entry.launchDigest)) {
    return "SEV-SNP reference measurement launchDigest must be 96 lowercase hex chars (SHA-384).";
  }
  const tcbError = validateSevSnpTcb(entry.minTcb);
  if (tcbError) return tcbError;
  if (entry.familyId != null && !HEX_16_BYTES_RE.test(entry.familyId)) {
    return "SEV-SNP familyId must be 32 lowercase hex chars (16 bytes) when present.";
  }
  if (entry.imageId != null && !HEX_16_BYTES_RE.test(entry.imageId)) {
    return "SEV-SNP imageId must be 32 lowercase hex chars (16 bytes) when present.";
  }
  return null;
}

function validateTdxEntry(entry: TdxReferenceMeasurement): string | null {
  if (!entry || !SHA384_HEX_RE.test(entry.mrtd)) {
    return "TDX reference measurement mrtd must be 96 lowercase hex chars (SHA-384).";
  }
  if (!SHA384_HEX_RE.test(entry.rtmr1) || !SHA384_HEX_RE.test(entry.rtmr2)) {
    return "TDX reference measurement must pin both rtmr1 (kernel) and rtmr2 (initrd/dm-verity cmdline) as 96 lowercase hex chars.";
  }
  if (!TDX_SVN_HEX_RE.test(entry.minTeeTcbSvnHex)) {
    return "TDX minTeeTcbSvnHex must be 32 lowercase hex chars (16-byte TEE TCB SVN).";
  }
  for (const field of [entry.mrseam, entry.rtmr0, entry.rtmr3]) {
    if (field != null && !SHA384_HEX_RE.test(field)) {
      return "TDX MRSEAM/RTMR fields must be 96 lowercase hex chars when present.";
    }
  }
  if (typeof entry.expectedQeMrSignerHex !== "string" || !SHA256_HEX_RE.test(entry.expectedQeMrSignerHex)) {
    return "TDX reference measurement must pin expectedQeMrSignerHex as 64 lowercase hex chars.";
  }
  if (
    typeof entry.expectedQeIsvProdId !== "number" ||
    !Number.isInteger(entry.expectedQeIsvProdId) ||
    entry.expectedQeIsvProdId !== INTEL_TDX_QE3_ISV_PROD_ID
  ) {
    return `TDX reference measurement must pin expectedQeIsvProdId to ${INTEL_TDX_QE3_ISV_PROD_ID} (Intel TDX QE3).`;
  }
  if (
    typeof entry.minQeIsvSvn !== "number" ||
    !Number.isInteger(entry.minQeIsvSvn) ||
    entry.minQeIsvSvn < 1 ||
    entry.minQeIsvSvn > 65535
  ) {
    return "TDX reference measurement must pin minQeIsvSvn as an integer in 1..65535.";
  }
  return null;
}

export function validateReferenceMeasurementsManifest(
  manifest: ReferenceMeasurementsManifest,
): string | null {
  if (!manifest || manifest.schemaVersion !== 1) {
    return "Reference measurements manifest schemaVersion must be 1.";
  }
  if (!RELEASE_ID_RE.test(manifest.releaseId)) {
    return "Invalid releaseId.";
  }
  const publishedMs = Date.parse(manifest.publishedAt);
  const expiresMs = Date.parse(manifest.expiresAt);
  if (!Number.isFinite(publishedMs) || !Number.isFinite(expiresMs) || expiresMs <= publishedMs) {
    return "Reference measurements manifest publishedAt/expiresAt timestamps are invalid.";
  }
  if (!manifest.kernelVersion || manifest.kernelVersion.length > 128 || !isKernelAtLeast68(manifest.kernelVersion)) {
    return "Confidential guest kernelVersion must be >= 6.8.";
  }
  for (const [label, digest] of [
    ["ovmfSha256", manifest.ovmfSha256],
    ["kernelSha256", manifest.kernelSha256],
    ["initrdSha256", manifest.initrdSha256],
    ["dmVerityRootHash", manifest.dmVerityRootHash],
    ["accessdSha256", manifest.accessdSha256],
  ] as const) {
    if (!SHA256_HEX_RE.test(digest)) {
      return `Invalid ${label} (must be 64 lowercase hex chars).`;
    }
  }
  if (manifest.sshAuthorizedKeysAbsent !== true || manifest.qgaExecAbsent !== true) {
    return "Confidential guest manifest must assert sshAuthorizedKeysAbsent=true and qgaExecAbsent=true.";
  }
  if (!Array.isArray(manifest.sevSnp) || !Array.isArray(manifest.tdx)) {
    return "Manifest must include sevSnp and tdx measurement arrays.";
  }
  if (manifest.sevSnp.length === 0 && manifest.tdx.length === 0) {
    return "Manifest must declare at least one SEV-SNP or TDX reference measurement.";
  }
  for (const entry of manifest.sevSnp) {
    const err = validateSevSnpEntry(entry);
    if (err) return err;
  }
  for (const entry of manifest.tdx) {
    const err = validateTdxEntry(entry);
    if (err) return err;
  }
  return null;
}

export function signReferenceMeasurementsManifest(
  manifest: ReferenceMeasurementsManifest,
  releasePrivateKeyPem: string,
): SignedReferenceMeasurementsManifest {
  const validationError = validateReferenceMeasurementsManifest(manifest);
  if (validationError) {
    throw new Error(validationError);
  }
  const privateKey = createPrivateKey(releasePrivateKeyPem);
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Reference measurements signing key must be Ed25519.");
  }
  const publicKey = createPublicKey(privateKey);
  const signerKeySha256 = createHash("sha256")
    .update(publicKey.export({ type: "spki", format: "der" }))
    .digest("hex");
  const signingInput = Buffer.from(
    `${REFERENCE_MEASUREMENTS_DOMAIN}${canonicalJson(manifest)}`,
    "utf8",
  );
  const releaseSig = cryptoSign(null, signingInput, privateKey).toString("base64url");
  return {
    manifest,
    releaseSig,
    signerKeySha256,
  };
}

export interface ReferenceManifestVerificationResult {
  valid: boolean;
  reason: "manifest_signature_invalid" | "manifest_expired" | null;
  detail: string | null;
}

export function verifySignedReferenceMeasurementsManifest(
  signed: SignedReferenceMeasurementsManifest,
  trustedReleasePublicKeysPem: readonly string[],
  now: Date = new Date(),
): ReferenceManifestVerificationResult {
  if (!signed || !signed.manifest || !BASE64URL_SIG_RE.test(signed.releaseSig)) {
    return {
      valid: false,
      reason: "manifest_signature_invalid",
      detail: "Malformed signed reference measurements manifest.",
    };
  }
  const validationError = validateReferenceMeasurementsManifest(signed.manifest);
  if (validationError) {
    return {
      valid: false,
      reason: "manifest_signature_invalid",
      detail: validationError,
    };
  }
  if (!SHA256_HEX_RE.test(signed.signerKeySha256)) {
    return {
      valid: false,
      reason: "manifest_signature_invalid",
      detail: "Invalid signerKeySha256.",
    };
  }
  if (!Array.isArray(trustedReleasePublicKeysPem) || trustedReleasePublicKeysPem.length === 0) {
    return {
      valid: false,
      reason: "manifest_signature_invalid",
      detail: "No trusted release public keys configured.",
    };
  }

  const signingInput = Buffer.from(
    `${REFERENCE_MEASUREMENTS_DOMAIN}${canonicalJson(signed.manifest)}`,
    "utf8",
  );
  const sigBytes = Buffer.from(signed.releaseSig, "base64url");
  if (sigBytes.length !== 64) {
    return {
      valid: false,
      reason: "manifest_signature_invalid",
      detail: "Ed25519 signature must be 64 bytes.",
    };
  }

  let matchedKey = false;
  for (const pem of trustedReleasePublicKeysPem) {
    try {
      const pubKey = createPublicKey(pem);
      if (pubKey.asymmetricKeyType !== "ed25519") {
        continue;
      }
      const fingerprint = createHash("sha256")
        .update(pubKey.export({ type: "spki", format: "der" }))
        .digest("hex");
      if (fingerprint !== signed.signerKeySha256) {
        continue;
      }
      if (cryptoVerify(null, signingInput, pubKey, sigBytes)) {
        matchedKey = true;
        break;
      }
    } catch {
      continue;
    }
  }

  if (!matchedKey) {
    return {
      valid: false,
      reason: "manifest_signature_invalid",
      detail: "Reference measurements manifest signature failed verification against trusted release keys.",
    };
  }

  const nowMs = now.getTime();
  const publishedMs = Date.parse(signed.manifest.publishedAt);
  const expiresMs = Date.parse(signed.manifest.expiresAt);
  if (!Number.isFinite(nowMs) || nowMs > expiresMs || nowMs + CLOCK_SKEW_TOLERANCE_MS < publishedMs) {
    return {
      valid: false,
      reason: "manifest_expired",
      detail: `Reference measurements manifest is outside its validity window (${signed.manifest.publishedAt}..${signed.manifest.expiresAt}).`,
    };
  }

  return { valid: true, reason: null, detail: null };
}

export function isSevSnpTcbAtLeast(actual: SevSnpTcbVersion, min: SevSnpTcbVersion): boolean {
  return (
    actual.bootLoader >= min.bootLoader &&
    actual.tee >= min.tee &&
    actual.snp >= min.snp &&
    actual.microcode >= min.microcode
  );
}

export function isTdxTcbSvnAtLeast(actualHex: string, minHex: string): boolean {
  if (!TDX_SVN_HEX_RE.test(actualHex) || !TDX_SVN_HEX_RE.test(minHex)) {
    return false;
  }
  const actual = Buffer.from(actualHex, "hex");
  const min = Buffer.from(minHex, "hex");
  for (let i = 0; i < 16; i += 1) {
    if (actual[i] < min[i]) {
      return false;
    }
  }
  return true;
}

export function formatSevSnpTcb(tcb: SevSnpTcbVersion): string {
  return `bl=${tcb.bootLoader},tee=${tcb.tee},snp=${tcb.snp},ucode=${tcb.microcode}`;
}
