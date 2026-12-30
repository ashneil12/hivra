import { createHash, createPublicKey, timingSafeEqual, verify as cryptoVerify } from "node:crypto";
import {
  isConfidentialHardware,
  type AttestationVerificationResult,
  type ConfidentialHardware,
  type SevSnpReportParsed,
  type SignedReferenceMeasurementsManifest,
} from "./types";
import {
  formatSevSnpTcb,
  isSevSnpTcbAtLeast,
  isTdxTcbSvnAtLeast,
  verifySignedReferenceMeasurementsManifest,
} from "./reference-measurements";
import {
  SEV_SNP_SIGNED_PREFIX_BYTES,
  STRICT_BASE64_RE,
  TDX_QUOTE_SIGNED_PREFIX_BYTES,
  computeConfidentialReportData,
  parseSevSnpReport,
  parseTdxQuote,
} from "./quote-parsers";
import {
  extractPemCertificates,
  p256RawSignatureToDer,
  sevSnpRawSignatureToDer,
  verifyCertificateChainAgainstRoots,
} from "./x509-chain";

export * from "./quote-parsers";
export * from "./x509-chain";

const SEV_SNP_SIGNATURE_ALGO_ECDSA_P384_SHA384 = 1;
const TDX_QUOTE_VERSION_4 = 4;
const TDX_ATT_KEY_TYPE_ECDSA_P256 = 2;
const TDX_TEE_TYPE = 0x00000081;
const MAX_RAW_QUOTE_BASE64_BYTES = 65_536;
const P256_SPKI_PREFIX = Buffer.from(
  "3059301306072a8648ce3d020106082a8648ce3d03010703420004",
  "hex",
);

export interface VerifyConfidentialAttestationOptions {
  hardware: ConfidentialHardware;
  instanceId: string;
  rawQuoteBase64: string;
  certChainPem: string;
  trustedHardwareRootCAsPem: readonly string[];
  signedReferenceManifest: SignedReferenceMeasurementsManifest;
  trustedReleasePublicKeysPem: readonly string[];
  expectedNonce: string;
  expectedTeeEphemPubDerBase64: string;
  expectedOwnerAuthPubkeyHash?: string | null;
  now?: Date;
}

function failResult(
  hardware: ConfidentialHardware | null,
  reason: AttestationVerificationResult["reason"],
  detail: string,
  parsedQuote: AttestationVerificationResult["parsedQuote"] = null,
): AttestationVerificationResult {
  return {
    valid: false,
    hardware,
    reason,
    detail,
    debugDisabled: parsedQuote ? !parsedQuote.debugEnabled : false,
    measurementDigest:
      parsedQuote?.hardware === "amd-sev-snp"
        ? parsedQuote.measurementHex
        : parsedQuote?.hardware === "intel-tdx"
          ? parsedQuote.mrtdHex
          : null,
    tcbVersion:
      parsedQuote?.hardware === "amd-sev-snp"
        ? formatSevSnpTcb(parsedQuote.currentTcb)
        : parsedQuote?.hardware === "intel-tdx"
          ? parsedQuote.teeTcbSvnHex
          : null,
    releaseId: null,
    parsedQuote,
  };
}

/**
 * Full cryptographic verification of an AMD SEV-SNP report (ABI v2/v3) or Intel TDX DCAP Quote v4.
 */
export function verifyConfidentialAttestation(
  options: VerifyConfidentialAttestationOptions,
): AttestationVerificationResult {
  if (!isConfidentialHardware(options.hardware)) {
    return failResult(null, "unsupported_hardware", `Unsupported confidential hardware: ${String(options.hardware)}`);
  }

  const now = options.now ?? new Date();

  // 1. Verify signed Reference Measurements manifest
  const manifestCheck = verifySignedReferenceMeasurementsManifest(
    options.signedReferenceManifest,
    options.trustedReleasePublicKeysPem,
    now,
  );
  if (!manifestCheck.valid) {
    return failResult(
      options.hardware,
      manifestCheck.reason,
      manifestCheck.detail ?? "Reference measurements manifest verification failed.",
    );
  }
  const manifest = options.signedReferenceManifest.manifest;

  // 2. Verify X.509 certificate chain with exact leaf curve pinning
  const expectedCurve = options.hardware === "amd-sev-snp" ? "secp384r1" : "prime256v1";
  const chainCheck = verifyCertificateChainAgainstRoots(
    options.certChainPem,
    options.trustedHardwareRootCAsPem,
    now,
    expectedCurve,
  );
  if (!chainCheck.valid) {
    return failResult(options.hardware, "cert_chain_invalid", chainCheck.detail);
  }

  // 3. Compute expected report_data binding (includes instanceId)
  let expectedReportData: Buffer;
  try {
    expectedReportData = computeConfidentialReportData({
      instanceId: options.instanceId,
      nonce: options.expectedNonce,
      teeEphemPubDerBase64: options.expectedTeeEphemPubDerBase64,
      ownerAuthPubkeyHash: options.expectedOwnerAuthPubkeyHash ?? null,
    });
  } catch (err) {
    return failResult(
      options.hardware,
      "report_data_mismatch",
      err instanceof Error ? err.message : "Failed to compute expected report_data.",
    );
  }

  if (
    typeof options.rawQuoteBase64 !== "string" ||
    options.rawQuoteBase64.length === 0 ||
    options.rawQuoteBase64.length > MAX_RAW_QUOTE_BASE64_BYTES ||
    !STRICT_BASE64_RE.test(options.rawQuoteBase64)
  ) {
    return failResult(
      options.hardware,
      "invalid_quote_format",
      "Quote payload is empty, malformed base64, or exceeds size limit.",
    );
  }
  const rawQuote = Buffer.from(options.rawQuoteBase64, "base64");

  if (options.hardware === "amd-sev-snp") {
    let parsed: SevSnpReportParsed;
    try {
      parsed = parseSevSnpReport(rawQuote);
    } catch (err) {
      return failResult(
        "amd-sev-snp",
        "invalid_quote_format",
        err instanceof Error ? err.message : "Malformed SEV-SNP report.",
      );
    }

    if (parsed.version !== 2 && parsed.version !== 3) {
      return failResult(
        "amd-sev-snp",
        "unsupported_version",
        `Unsupported SEV-SNP report ABI version ${parsed.version} (supported: 2, 3).`,
        parsed,
      );
    }
    if (parsed.signatureAlgo !== SEV_SNP_SIGNATURE_ALGO_ECDSA_P384_SHA384) {
      return failResult(
        "amd-sev-snp",
        "unsupported_signature_algo",
        `Unsupported SEV-SNP signature algorithm ${parsed.signatureAlgo}.`,
        parsed,
      );
    }
    if (parsed.signingKeyKind !== 0 && parsed.signingKeyKind !== 1) {
      return failResult(
        "amd-sev-snp",
        "policy_violation",
        `Unsupported SEV-SNP signing key kind ${parsed.signingKeyKind} (expected VCEK or VLEK).`,
        parsed,
      );
    }
    if (parsed.vmpl !== 0) {
      return failResult("amd-sev-snp", "invalid_vmpl", `SEV-SNP VMPL must be 0 (got ${parsed.vmpl}).`, parsed);
    }
    if (parsed.debugEnabled) {
      return failResult(
        "amd-sev-snp",
        "debug_enabled",
        "SEV-SNP guest policy has DEBUG enabled; refusing attestation.",
        parsed,
      );
    }
    if (parsed.migrationAllowed || !parsed.policyReservedBit17Set) {
      return failResult(
        "amd-sev-snp",
        "policy_violation",
        "SEV-SNP guest policy violates security requirements (MIGRATE_MA must be 0 and reserved bit 17 must be 1).",
        parsed,
      );
    }

    let sigDer: Buffer;
    try {
      sigDer = sevSnpRawSignatureToDer(
        rawQuote.subarray(SEV_SNP_SIGNED_PREFIX_BYTES, SEV_SNP_SIGNED_PREFIX_BYTES + 144),
      );
    } catch (err) {
      return failResult(
        "amd-sev-snp",
        "quote_signature_invalid",
        err instanceof Error ? err.message : "Malformed SEV-SNP ECDSA signature.",
        parsed,
      );
    }

    const sigValid = cryptoVerify(
      "sha384",
      rawQuote.subarray(0, SEV_SNP_SIGNED_PREFIX_BYTES),
      chainCheck.leafCert.publicKey,
      sigDer,
    );
    if (!sigValid) {
      return failResult(
        "amd-sev-snp",
        "quote_signature_invalid",
        "SEV-SNP ECDSA P-384 signature failed verification against VCEK leaf certificate.",
        parsed,
      );
    }

    const actualReportData = Buffer.from(parsed.reportDataHex, "hex");
    if (!timingSafeEqual(actualReportData, expectedReportData)) {
      return failResult(
        "amd-sev-snp",
        "report_data_mismatch",
        "SEV-SNP report_data does not match expected instanceId + nonce + ephemeral key + owner binding.",
        parsed,
      );
    }

    const matchingMeasurements = manifest.sevSnp.filter((entry) => {
      if (entry.launchDigest !== parsed.measurementHex) return false;
      if (entry.familyId != null && entry.familyId !== parsed.familyIdHex) return false;
      if (entry.imageId != null && entry.imageId !== parsed.imageIdHex) return false;
      return true;
    });
    if (matchingMeasurements.length === 0) {
      return failResult(
        "amd-sev-snp",
        "measurement_mismatch",
        "SEV-SNP launch measurement does not match any entry in the signed Reference Measurements manifest.",
        parsed,
      );
    }

    const tcbOk = matchingMeasurements.some(
      (entry) =>
        isSevSnpTcbAtLeast(parsed.currentTcb, entry.minTcb) &&
        isSevSnpTcbAtLeast(parsed.reportedTcb, entry.minTcb) &&
        isSevSnpTcbAtLeast(parsed.launchTcb, entry.minTcb),
    );
    if (!tcbOk) {
      return failResult(
        "amd-sev-snp",
        "tcb_below_minimum",
        `SEV-SNP TCB (current=${formatSevSnpTcb(parsed.currentTcb)}, reported=${formatSevSnpTcb(parsed.reportedTcb)}, launch=${formatSevSnpTcb(parsed.launchTcb)}) is below manifest minimum.`,
        parsed,
      );
    }

    return {
      valid: true,
      hardware: "amd-sev-snp",
      reason: null,
      detail: null,
      debugDisabled: true,
      measurementDigest: parsed.measurementHex,
      tcbVersion: formatSevSnpTcb(parsed.currentTcb),
      releaseId: manifest.releaseId,
      parsedQuote: parsed,
    };
  }

  // Intel TDX DCAP Quote v4 (authentic PCK -> QE_REPORT -> AK -> TD_QUOTE chain)
  let tdx: ReturnType<typeof parseTdxQuote>;
  try {
    tdx = parseTdxQuote(rawQuote);
  } catch (err) {
    return failResult(
      "intel-tdx",
      "invalid_quote_format",
      err instanceof Error ? err.message : "Malformed Intel TDX DCAP v4 quote.",
    );
  }
  const parsed = tdx.parsed;

  if (parsed.version !== TDX_QUOTE_VERSION_4 || parsed.teeType !== TDX_TEE_TYPE) {
    return failResult(
      "intel-tdx",
      "unsupported_version",
      `Unsupported Intel TDX quote header (version=${parsed.version}, teeType=0x${parsed.teeType.toString(16)}).`,
      parsed,
    );
  }
  if (parsed.attKeyType !== TDX_ATT_KEY_TYPE_ECDSA_P256) {
    return failResult(
      "intel-tdx",
      "unsupported_signature_algo",
      `Unsupported Intel TDX attestation key type ${parsed.attKeyType}.`,
      parsed,
    );
  }
  if (parsed.debugEnabled || parsed.qeDebugEnabled) {
    return failResult(
      "intel-tdx",
      "debug_enabled",
      "Intel TDX TD or Quoting Enclave has DEBUG enabled; refusing attestation.",
      parsed,
    );
  }
  if (parsed.migratable || parsed.perfmonEnabled) {
    return failResult(
      "intel-tdx",
      "policy_violation",
      "Intel TDX td_attributes violates security policy (MIGRATABLE and PERFMON must be 0).",
      parsed,
    );
  }

  if (tdx.embeddedPckCertChainPem) {
    let embeddedCerts;
    try {
      embeddedCerts = extractPemCertificates(tdx.embeddedPckCertChainPem);
    } catch {
      return failResult(
        "intel-tdx",
        "cert_chain_invalid",
        "Intel TDX quote embedded PCK certificate chain is malformed.",
        parsed,
      );
    }
    if (embeddedCerts[0].fingerprint256 !== chainCheck.leafCert.fingerprint256) {
      return failResult(
        "intel-tdx",
        "cert_chain_invalid",
        "Intel TDX quote embedded PCK leaf certificate does not match verified certChainPem leaf.",
        parsed,
      );
    }
  }

  const qeSigDer = p256RawSignatureToDer(tdx.qeReportSignatureRaw);
  const qeSigValid = cryptoVerify("sha256", tdx.qeReportBody, chainCheck.leafCert.publicKey, qeSigDer);
  if (!qeSigValid) {
    return failResult(
      "intel-tdx",
      "quote_signature_invalid",
      "Intel TDX QE_REPORT_SIGNATURE failed verification against Intel PCK leaf certificate.",
      parsed,
    );
  }

  const expectedQeHash = createHash("sha256")
    .update(tdx.attestationKeyRaw64)
    .update(tdx.qeAuthData)
    .digest();
  const actualQeReportData = tdx.qeReportBody.subarray(320, 384);
  if (!timingSafeEqual(actualQeReportData.subarray(0, 32), expectedQeHash)) {
    return failResult(
      "intel-tdx",
      "quote_signature_invalid",
      "Intel TDX QE_REPORT_BODY.report_data does not bind Attestation Key (AK) and QE auth data.",
      parsed,
    );
  }
  for (let i = 32; i < 64; i += 1) {
    if (actualQeReportData[i] !== 0) {
      return failResult(
        "intel-tdx",
        "quote_signature_invalid",
        "Intel TDX QE_REPORT_BODY.report_data trailing bytes 32..64 must be zero.",
        parsed,
      );
    }
  }

  let akPublicKey;
  try {
    akPublicKey = createPublicKey({
      key: Buffer.concat([P256_SPKI_PREFIX, tdx.attestationKeyRaw64]),
      format: "der",
      type: "spki",
    });
  } catch {
    return failResult("intel-tdx", "quote_signature_invalid", "Malformed Intel TDX ECDSA P-256 Attestation Key.", parsed);
  }
  const tdSigDer = p256RawSignatureToDer(tdx.tdQuoteSignatureRaw);
  const tdSigValid = cryptoVerify("sha256", rawQuote.subarray(0, TDX_QUOTE_SIGNED_PREFIX_BYTES), akPublicKey, tdSigDer);
  if (!tdSigValid) {
    return failResult(
      "intel-tdx",
      "quote_signature_invalid",
      "Intel TDX TD Quote signature failed verification against authenticated Quoting Enclave AK.",
      parsed,
    );
  }

  const actualReportData = Buffer.from(parsed.reportDataHex, "hex");
  if (!timingSafeEqual(actualReportData, expectedReportData)) {
    return failResult(
      "intel-tdx",
      "report_data_mismatch",
      "Intel TDX report_data does not match expected instanceId + nonce + ephemeral key + owner binding.",
      parsed,
    );
  }

  const matchingMeasurements = manifest.tdx.filter((entry) => {
    if (entry.mrtd !== parsed.mrtdHex) return false;
    if (entry.rtmr1 !== parsed.rtmr1Hex) return false;
    if (entry.rtmr2 !== parsed.rtmr2Hex) return false;
    if (entry.mrseam != null && entry.mrseam !== parsed.mrseamHex) return false;
    if (entry.rtmr0 != null && entry.rtmr0 !== parsed.rtmr0Hex) return false;
    if (entry.rtmr3 != null && entry.rtmr3 !== parsed.rtmr3Hex) return false;
    if (entry.expectedQeMrSignerHex !== parsed.qeMrSignerHex) return false;
    if (entry.expectedQeIsvProdId !== parsed.qeIsvProdId) return false;
    return true;
  });
  if (matchingMeasurements.length === 0) {
    return failResult(
      "intel-tdx",
      "measurement_mismatch",
      "Intel TDX MRTD/RTMR measurements or Quoting Enclave identity (MRSIGNER/ISVPRODID) do not match any entry in the signed Reference Measurements manifest.",
      parsed,
    );
  }

  const tcbOk = matchingMeasurements.some(
    (entry) =>
      isTdxTcbSvnAtLeast(parsed.teeTcbSvnHex, entry.minTeeTcbSvnHex) &&
      parsed.qeIsvSvn >= entry.minQeIsvSvn,
  );
  if (!tcbOk) {
    return failResult(
      "intel-tdx",
      "tcb_below_minimum",
      `Intel TDX tee_tcb_svn (${parsed.teeTcbSvnHex}) or QE ISVSVN (${parsed.qeIsvSvn}) is below the manifest minimum.`,
      parsed,
    );
  }

  return {
    valid: true,
    hardware: "intel-tdx",
    reason: null,
    detail: null,
    debugDisabled: true,
    measurementDigest: parsed.mrtdHex,
    tcbVersion: parsed.teeTcbSvnHex,
    releaseId: manifest.releaseId,
    parsedQuote: parsed,
  };
}
