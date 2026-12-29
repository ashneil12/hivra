import { createHash, createPublicKey } from "node:crypto";
import {
  CONFIDENTIAL_REPORT_DATA_DOMAIN,
  type SevSnpReportParsed,
  type SevSnpTcbVersion,
  type TdxQuoteParsed,
} from "./types";

/** AMD SEV-SNP ABI Attestation Report fixed size (bytes, ABI v2/v3). */
export const SEV_SNP_REPORT_BYTES = 1184;
export const SEV_SNP_SIGNED_PREFIX_BYTES = 672;
const SEV_SNP_POLICY_SMT_BIT = 1n << 16n;
const SEV_SNP_POLICY_RESERVED_MUST_BE_1_BIT = 1n << 17n;
const SEV_SNP_POLICY_MIGRATE_MA_BIT = 1n << 18n;
const SEV_SNP_POLICY_DEBUG_BIT = 1n << 19n;

/** Intel TDX DCAP Quote v4 layout constants (Intel TDX DCAP Quoting Library Spec). */
export const TDX_QUOTE_HEADER_BYTES = 48;
export const TDX_TD_REPORT_BODY_BYTES = 584;
export const TDX_QUOTE_SIGNED_PREFIX_BYTES = TDX_QUOTE_HEADER_BYTES + TDX_TD_REPORT_BODY_BYTES; // 632
export const TDX_QE_REPORT_BODY_BYTES = 384;
export const TDX_QE_CERT_DATA_TYPE_QE_REPORT = 6;
export const TDX_QE_CERT_DATA_TYPE_PCK_CERT_CHAIN = 5;
const TDX_ATTRIBUTES_DEBUG_BIT = 1n << 0n;
const TDX_ATTRIBUTES_MIGRATABLE_BIT = 1n << 29n;
const TDX_ATTRIBUTES_PERFMON_BIT = 1n << 63n;
const SGX_QE_ATTRIBUTES_DEBUG_BIT = 1n << 1n;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function lengthPrefixed(bytes: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length, 0);
  return Buffer.concat([header, bytes]);
}

/**
 * Computes the deterministic 64-byte hardware report_data binding:
 * SHA-512(lp(domain) || lp(instanceId) || lp(nonce) || lp(canonicalX25519PubDer) || lp(ownerAuthPubkeyHashOrEmpty)).
 */
export function computeConfidentialReportData(params: {
  instanceId: string;
  nonce: string;
  teeEphemPubDerBase64: string;
  ownerAuthPubkeyHash?: string | null;
}): Buffer {
  const instanceId = params.instanceId.trim().toLowerCase();
  if (!UUID_RE.test(instanceId)) {
    throw new Error("Invalid instanceId (UUID required for report_data binding).");
  }
  const nonce = params.nonce.trim();
  if (!nonce || nonce.length < 16 || nonce.length > 128 || nonce.includes("\0")) {
    throw new Error("Invalid attestation nonce.");
  }
  if (
    typeof params.teeEphemPubDerBase64 !== "string" ||
    params.teeEphemPubDerBase64.length === 0 ||
    params.teeEphemPubDerBase64.length > 512 ||
    !STRICT_BASE64_RE.test(params.teeEphemPubDerBase64)
  ) {
    throw new Error("Invalid teeEphemPubDerBase64.");
  }
  const rawPubDer = Buffer.from(params.teeEphemPubDerBase64, "base64");
  const pubKey = createPublicKey({ key: rawPubDer, format: "der", type: "spki" });
  if (pubKey.asymmetricKeyType !== "x25519") {
    throw new Error("teeEphemPubDerBase64 must be an X25519 SPKI public key.");
  }
  const canonicalPubDer = pubKey.export({ type: "spki", format: "der" }) as Buffer;

  const ownerHash = params.ownerAuthPubkeyHash ? params.ownerAuthPubkeyHash.trim().toLowerCase() : "";
  if (ownerHash && !SHA256_HEX_RE.test(ownerHash)) {
    throw new Error("Invalid ownerAuthPubkeyHash (expected 64 lowercase hex chars).");
  }
  const payload = Buffer.concat([
    lengthPrefixed(Buffer.from(CONFIDENTIAL_REPORT_DATA_DOMAIN, "utf8")),
    lengthPrefixed(Buffer.from(instanceId, "utf8")),
    lengthPrefixed(Buffer.from(nonce, "utf8")),
    lengthPrefixed(canonicalPubDer),
    lengthPrefixed(Buffer.from(ownerHash, "utf8")),
  ]);
  return createHash("sha512").update(payload).digest();
}

function readSevSnpTcbAt(raw: Buffer, offset: number): SevSnpTcbVersion {
  return {
    bootLoader: raw[offset],
    tee: raw[offset + 1],
    snp: raw[offset + 6],
    microcode: raw[offset + 7],
  };
}

/**
 * Parses an AMD SEV-SNP Attestation Report (1,184 bytes, ABI v2/v3).
 */
export function parseSevSnpReport(raw: Buffer): SevSnpReportParsed {
  if (!Buffer.isBuffer(raw) || raw.length !== SEV_SNP_REPORT_BYTES) {
    throw new Error(`SEV-SNP report must be exactly ${SEV_SNP_REPORT_BYTES} bytes.`);
  }
  for (let i = SEV_SNP_SIGNED_PREFIX_BYTES + 144; i < SEV_SNP_REPORT_BYTES; i += 1) {
    if (raw[i] !== 0) {
      throw new Error("SEV-SNP signature reserved trailing bytes must be zero.");
    }
  }
  const version = raw.readUInt32LE(0);
  const guestSvn = raw.readUInt32LE(4);
  const policyRaw = raw.readBigUInt64LE(8);
  const familyIdHex = raw.subarray(16, 32).toString("hex");
  const imageIdHex = raw.subarray(32, 48).toString("hex");
  const vmpl = raw.readUInt32LE(48);
  const signatureAlgo = raw.readUInt32LE(52);
  const currentTcb = readSevSnpTcbAt(raw, 56);
  const flags = raw.readUInt32LE(72);
  const signingKeyKind = (flags >> 2) & 0x07;
  const reportDataHex = raw.subarray(80, 144).toString("hex");
  const measurementHex = raw.subarray(144, 192).toString("hex");
  const hostDataHex = raw.subarray(192, 224).toString("hex");
  const reportedTcb = readSevSnpTcbAt(raw, 384);
  const chipIdHex = raw.subarray(416, 480).toString("hex");
  const launchTcb = readSevSnpTcbAt(raw, 496);

  return {
    hardware: "amd-sev-snp",
    version,
    guestSvn,
    policyRaw,
    policyReservedBit17Set: (policyRaw & SEV_SNP_POLICY_RESERVED_MUST_BE_1_BIT) !== 0n,
    debugEnabled: (policyRaw & SEV_SNP_POLICY_DEBUG_BIT) !== 0n,
    smtAllowed: (policyRaw & SEV_SNP_POLICY_SMT_BIT) !== 0n,
    migrationAllowed: (policyRaw & SEV_SNP_POLICY_MIGRATE_MA_BIT) !== 0n,
    vmpl,
    signatureAlgo,
    signingKeyKind,
    currentTcb,
    reportedTcb,
    launchTcb,
    reportDataHex,
    measurementHex,
    familyIdHex,
    imageIdHex,
    hostDataHex,
    chipIdHex,
  };
}

export interface ParsedTdxQuoteEnvelope {
  parsed: TdxQuoteParsed;
  tdQuoteSignatureRaw: Buffer;
  attestationKeyRaw64: Buffer;
  qeReportBody: Buffer;
  qeReportSignatureRaw: Buffer;
  qeAuthData: Buffer;
  embeddedPckCertChainPem: string | null;
}

/**
 * Parses a full Intel TDX DCAP Quote v4 binary blob per the Intel TDX DCAP Quoting Library Spec.
 */
export function parseTdxQuote(raw: Buffer): ParsedTdxQuoteEnvelope {
  if (!Buffer.isBuffer(raw) || raw.length < TDX_QUOTE_SIGNED_PREFIX_BYTES + 4 + 64 + 64 + 6) {
    throw new Error("Intel TDX DCAP v4 quote buffer is truncated.");
  }
  const version = raw.readUInt16LE(0);
  const attKeyType = raw.readUInt16LE(2);
  const teeType = raw.readUInt32LE(4);
  const sigDataLen = raw.readUInt32LE(TDX_QUOTE_SIGNED_PREFIX_BYTES);
  if (TDX_QUOTE_SIGNED_PREFIX_BYTES + 4 + sigDataLen !== raw.length) {
    throw new Error("Intel TDX quote signature_data_len does not match exact quote length.");
  }

  let offset = TDX_QUOTE_SIGNED_PREFIX_BYTES + 4;
  const sigEnd = raw.length;
  if (offset + 64 + 64 + 6 > sigEnd) {
    throw new Error("Intel TDX quote_signature_data missing AK or QE certification header.");
  }
  const tdQuoteSignatureRaw = raw.subarray(offset, offset + 64);
  offset += 64;
  const attestationKeyRaw64 = raw.subarray(offset, offset + 64);
  offset += 64;

  const qeCertType = raw.readUInt16LE(offset);
  const qeCertSize = raw.readUInt32LE(offset + 2);
  offset += 6;
  if (qeCertType !== TDX_QE_CERT_DATA_TYPE_QE_REPORT) {
    throw new Error(`Unsupported TDX QE certification data type ${qeCertType} (expected 6).`);
  }
  if (offset + qeCertSize !== sigEnd) {
    throw new Error("Intel TDX QE certification data size does not match signature_data boundary.");
  }

  const qeEnd = offset + qeCertSize;
  if (offset + TDX_QE_REPORT_BODY_BYTES + 64 + 2 > qeEnd) {
    throw new Error("Intel TDX QE report certification data is truncated.");
  }
  const qeReportBody = raw.subarray(offset, offset + TDX_QE_REPORT_BODY_BYTES);
  offset += TDX_QE_REPORT_BODY_BYTES;
  const qeReportSignatureRaw = raw.subarray(offset, offset + 64);
  offset += 64;
  const qeAuthDataLen = raw.readUInt16LE(offset);
  offset += 2;
  if (offset + qeAuthDataLen + 6 > qeEnd) {
    throw new Error("Intel TDX QE authentication data or inner PCK cert data is truncated.");
  }
  const qeAuthData = raw.subarray(offset, offset + qeAuthDataLen);
  offset += qeAuthDataLen;

  const innerCertType = raw.readUInt16LE(offset);
  const innerCertSize = raw.readUInt32LE(offset + 2);
  offset += 6;
  if (offset + innerCertSize !== qeEnd) {
    throw new Error("Intel TDX inner PCK certification data size mismatch.");
  }
  if (innerCertType !== TDX_QE_CERT_DATA_TYPE_PCK_CERT_CHAIN) {
    throw new Error(`Unsupported TDX inner PCK cert data type ${innerCertType} (expected 5).`);
  }
  const embeddedPckCertChainPem =
    innerCertSize > 0 ? raw.subarray(offset, offset + innerCertSize).toString("utf8") : null;

  const qeAttributesLo = qeReportBody.readBigUInt64LE(48);
  const qeDebugEnabled = (qeAttributesLo & SGX_QE_ATTRIBUTES_DEBUG_BIT) !== 0n;
  const qeMrSignerHex = qeReportBody.subarray(128, 160).toString("hex");
  const qeIsvProdId = qeReportBody.readUInt16LE(256);
  const qeIsvSvn = qeReportBody.readUInt16LE(258);

  const body = raw.subarray(TDX_QUOTE_HEADER_BYTES, TDX_QUOTE_SIGNED_PREFIX_BYTES);
  const teeTcbSvnHex = body.subarray(0, 16).toString("hex");
  const mrseamHex = body.subarray(16, 64).toString("hex");
  const tdAttributesRaw = body.readBigUInt64LE(120);
  const mrtdHex = body.subarray(136, 184).toString("hex");
  const rtmr0Hex = body.subarray(328, 376).toString("hex");
  const rtmr1Hex = body.subarray(376, 424).toString("hex");
  const rtmr2Hex = body.subarray(424, 472).toString("hex");
  const rtmr3Hex = body.subarray(472, 520).toString("hex");
  const reportDataHex = body.subarray(520, 584).toString("hex");

  return {
    parsed: {
      hardware: "intel-tdx",
      version,
      attKeyType,
      teeType,
      teeTcbSvnHex,
      mrseamHex,
      tdAttributesRaw,
      debugEnabled: (tdAttributesRaw & TDX_ATTRIBUTES_DEBUG_BIT) !== 0n,
      migratable: (tdAttributesRaw & TDX_ATTRIBUTES_MIGRATABLE_BIT) !== 0n,
      perfmonEnabled: (tdAttributesRaw & TDX_ATTRIBUTES_PERFMON_BIT) !== 0n,
      mrtdHex,
      rtmr0Hex,
      rtmr1Hex,
      rtmr2Hex,
      rtmr3Hex,
      reportDataHex,
      qeMrSignerHex,
      qeDebugEnabled,
      qeIsvProdId,
      qeIsvSvn,
    },
    tdQuoteSignatureRaw,
    attestationKeyRaw64,
    qeReportBody,
    qeReportSignatureRaw,
    qeAuthData,
    embeddedPckCertChainPem,
  };
}
