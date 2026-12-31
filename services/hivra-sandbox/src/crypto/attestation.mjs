import {
  X509Certificate,
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import { canonicalJson } from "./audit-chain.mjs";

export const SEV_SNP_REPORT_BYTES = 1184;
export const SEV_SNP_SIGNED_PREFIX_BYTES = 672;
export const TDX_QUOTE_HEADER_BYTES = 48;
export const TDX_TD_REPORT_BODY_BYTES = 584;
export const TDX_QUOTE_SIGNED_PREFIX_BYTES = TDX_QUOTE_HEADER_BYTES + TDX_TD_REPORT_BODY_BYTES;
export const TDX_QE_REPORT_BODY_BYTES = 384;
export const TDX_QE_CERT_DATA_TYPE_QE_REPORT = 6;
export const TDX_QE_CERT_DATA_TYPE_PCK_CERT_CHAIN = 5;

const REPORT_DATA_DOMAIN = "hivra-confidential-attest-v1";
const MANIFEST_DOMAIN = "hivra-confidential-measurements-v1\0";
const P256_SPKI_PREFIX = Buffer.from(
  "3059301306072a8648ce3d020106082a8648ce3d03010703420004",
  "hex",
);
const OID_BASIC_CONSTRAINTS = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x13]);
const PEM_BEGIN = "-----BEGIN CERTIFICATE-----";
const PEM_END = "-----END CERTIFICATE-----";
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SHA384_HEX_RE = /^[0-9a-f]{96}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function lp(bytes) {
  const h = Buffer.alloc(4);
  h.writeUInt32BE(bytes.length, 0);
  return Buffer.concat([h, bytes]);
}

export function computeConfidentialReportData({ instanceId, nonce, teeEphemPubDerBase64, ownerAuthPubkeyHash = null }) {
  if (typeof instanceId !== "string") throw new Error("Invalid instanceId (UUID required).");
  const cleanId = instanceId.trim().toLowerCase();
  if (!UUID_RE.test(cleanId)) throw new Error("Invalid instanceId (UUID required).");
  if (typeof nonce !== "string") throw new Error("Invalid attestation nonce.");
  const cleanNonce = nonce.trim();
  if (!cleanNonce || cleanNonce.length < 16 || cleanNonce.length > 128 || cleanNonce.includes("\0")) {
    throw new Error("Invalid attestation nonce.");
  }
  if (typeof teeEphemPubDerBase64 !== "string" || !STRICT_BASE64_RE.test(teeEphemPubDerBase64)) {
    throw new Error("Invalid teeEphemPubDerBase64.");
  }
  const pubKey = createPublicKey({
    key: Buffer.from(teeEphemPubDerBase64, "base64"),
    format: "der",
    type: "spki",
  });
  if (pubKey.asymmetricKeyType !== "x25519") {
    throw new Error("teeEphemPubDerBase64 must be an X25519 SPKI key.");
  }
  const canonicalPubDer = pubKey.export({ type: "spki", format: "der" });
  if (ownerAuthPubkeyHash !== null && ownerAuthPubkeyHash !== undefined && typeof ownerAuthPubkeyHash !== "string") {
    throw new Error("Invalid ownerAuthPubkeyHash.");
  }
  const ownerHash = typeof ownerAuthPubkeyHash === "string" ? ownerAuthPubkeyHash.trim().toLowerCase() : "";
  if (ownerHash && !SHA256_HEX_RE.test(ownerHash)) {
    throw new Error("Invalid ownerAuthPubkeyHash.");
  }
  return createHash("sha512")
    .update(
      Buffer.concat([
        lp(Buffer.from(REPORT_DATA_DOMAIN, "utf8")),
        lp(Buffer.from(cleanId, "utf8")),
        lp(Buffer.from(cleanNonce, "utf8")),
        lp(canonicalPubDer),
        lp(Buffer.from(ownerHash, "utf8")),
      ]),
    )
    .digest();
}

function encodeDerInt(be) {
  let start = 0;
  while (start < be.length - 1 && be[start] === 0x00) start += 1;
  let slice = be.subarray(start);
  if (slice[0] & 0x80) slice = Buffer.concat([Buffer.from([0x00]), slice]);
  return Buffer.concat([Buffer.from([0x02, slice.length]), slice]);
}

function sevSnpSigToDer(block) {
  const rLe = block.subarray(0, 72);
  const sLe = block.subarray(72, 144);
  for (let i = 48; i < 72; i += 1) {
    if (rLe[i] !== 0 || sLe[i] !== 0) throw new Error("SEV-SNP signature padding must be zero.");
  }
  const body = Buffer.concat([
    encodeDerInt(Buffer.from(rLe.subarray(0, 48)).reverse()),
    encodeDerInt(Buffer.from(sLe.subarray(0, 48)).reverse()),
  ]);
  return body.length < 128
    ? Buffer.concat([Buffer.from([0x30, body.length]), body])
    : Buffer.concat([Buffer.from([0x30, 0x81, body.length]), body]);
}

function p256SigToDer(raw64) {
  const body = Buffer.concat([encodeDerInt(raw64.subarray(0, 32)), encodeDerInt(raw64.subarray(32, 64))]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

function readAsn1Tlv(buf, offset, limit) {
  if (offset + 2 > limit) throw new Error("Truncated ASN.1 TLV.");
  const tag = buf[offset];
  const lenByte = buf[offset + 1];
  let len = 0;
  let headerEnd = offset + 2;
  if ((lenByte & 0x80) === 0) {
    len = lenByte;
  } else {
    const n = lenByte & 0x7f;
    if (n === 0 || n > 4 || headerEnd + n > limit) throw new Error("Invalid ASN.1 length.");
    for (let i = 0; i < n; i += 1) len = (len << 8) | buf[headerEnd + i];
    headerEnd += n;
  }
  const end = headerEnd + len;
  if (len < 0 || end > limit) throw new Error("ASN.1 length out of bounds.");
  return { tag, headerEnd, end, value: buf.subarray(headerEnd, end) };
}

function parseBasicConstraintsPathLen(cert) {
  const der = cert.raw;
  const root = readAsn1Tlv(der, 0, der.length);
  if (root.tag !== 0x30 || root.end !== der.length) throw new Error("Invalid DER cert.");
  const tbs = readAsn1Tlv(der, root.headerEnd, root.end);
  let pos = tbs.headerEnd;
  let extWrapper = null;
  while (pos < tbs.end) {
    const field = readAsn1Tlv(der, pos, tbs.end);
    if (field.tag === 0xa3) {
      extWrapper = field;
      break;
    }
    pos = field.end;
  }
  if (!extWrapper) return null;
  const extSeq = readAsn1Tlv(der, extWrapper.headerEnd, extWrapper.end);
  let extPos = extSeq.headerEnd;
  while (extPos < extSeq.end) {
    const ext = readAsn1Tlv(der, extPos, extSeq.end);
    const oidTlv = readAsn1Tlv(der, ext.headerEnd, ext.end);
    if (der.subarray(ext.headerEnd, oidTlv.end).equals(OID_BASIC_CONSTRAINTS)) {
      let next = readAsn1Tlv(der, oidTlv.end, ext.end);
      if (next.tag === 0x01) next = readAsn1Tlv(der, next.end, ext.end);
      if (next.tag !== 0x04 || next.end !== ext.end) throw new Error("Malformed BasicConstraints.");
      const bc = readAsn1Tlv(der, next.headerEnd, next.end);
      let bcPos = bc.headerEnd;
      if (bcPos < bc.end) {
        const first = readAsn1Tlv(der, bcPos, bc.end);
        if (first.tag === 0x01) bcPos = first.end;
      }
      if (bcPos < bc.end) {
        const pl = readAsn1Tlv(der, bcPos, bc.end);
        if (pl.tag !== 0x02 || pl.value.length === 0 || pl.value.length > 2 || (pl.value[0] & 0x80) !== 0) {
          throw new Error("Invalid BasicConstraints pathLenConstraint.");
        }
        let val = 0;
        for (let i = 0; i < pl.value.length; i += 1) val = (val << 8) | pl.value[i];
        return val;
      }
      return null;
    }
    extPos = ext.end;
  }
  return null;
}

export function extractPemCertificates(pemBundle) {
  if (typeof pemBundle !== "string" || pemBundle.length === 0 || pemBundle.length > 65536) {
    throw new Error("Empty or oversized PEM certificate bundle.");
  }
  const certs = [];
  let cursor = 0;
  while (cursor < pemBundle.length) {
    const start = pemBundle.indexOf(PEM_BEGIN, cursor);
    if (start === -1) break;
    const end = pemBundle.indexOf(PEM_END, start + PEM_BEGIN.length);
    if (end === -1) throw new Error("Unterminated PEM certificate.");
    if (certs.length >= 6) throw new Error("Certificate chain too deep.");
    certs.push(new X509Certificate(pemBundle.slice(start, end + PEM_END.length)));
    cursor = end + PEM_END.length;
  }
  if (certs.length === 0) throw new Error("No PEM certificates found.");
  return certs;
}

export function verifyX509Chain(certChainPem, trustedRootsPem, expectedLeafCurve, now = new Date()) {
  let chain;
  let roots;
  try {
    chain = extractPemCertificates(certChainPem);
    roots = trustedRootsPem.flatMap((p) => extractPemCertificates(p));
  } catch (err) {
    return { valid: false, detail: err instanceof Error ? err.message : "Invalid PEM certificate chain." };
  }
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return { valid: false, detail: "Invalid reference timestamp." };
  const seen = new Set();
  for (const cert of chain) {
    if (seen.has(cert.fingerprint256)) return { valid: false, detail: "Duplicate certificate in chain." };
    seen.add(cert.fingerprint256);
    const vf = Date.parse(cert.validFrom);
    const vt = Date.parse(cert.validTo);
    if (!Number.isFinite(vf) || !Number.isFinite(vt) || nowMs < vf || nowMs > vt) {
      return { valid: false, detail: "Certificate outside validity window." };
    }
  }
  if (chain[0].ca) return { valid: false, detail: "Leaf cert must not be a CA." };
  if (
    chain[0].publicKey.asymmetricKeyType !== "ec" ||
    chain[0].publicKey.asymmetricKeyDetails?.namedCurve !== expectedLeafCurve
  ) {
    return { valid: false, detail: `Leaf key must be EC ${expectedLeafCurve}.` };
  }
  for (let i = 0; i < chain.length - 1; i += 1) {
    const child = chain[i];
    const issuer = chain[i + 1];
    if (!issuer.ca) return { valid: false, detail: "Intermediate is not a CA." };
    let pl;
    try {
      pl = parseBasicConstraintsPathLen(issuer);
    } catch {
      return { valid: false, detail: "Malformed BasicConstraints extension." };
    }
    if (pl !== null && i > pl) return { valid: false, detail: "pathLenConstraint violated." };
    if (!child.checkIssued(issuer) || !child.verify(issuer.publicKey)) {
      return { valid: false, detail: "Certificate chain signature broken." };
    }
  }
  const top = chain[chain.length - 1];
  const anchored = roots.some((root) => {
    const rvf = Date.parse(root.validFrom);
    const rvt = Date.parse(root.validTo);
    if (!root.ca || !Number.isFinite(rvf) || !Number.isFinite(rvt) || nowMs < rvf || nowMs > rvt) {
      return false;
    }
    let pl;
    try {
      pl = parseBasicConstraintsPathLen(root);
    } catch {
      return false;
    }
    const interCount = top.fingerprint256 === root.fingerprint256 ? chain.length - 2 : chain.length - 1;
    if (pl !== null && interCount > pl) return false;
    return top.fingerprint256 === root.fingerprint256
      ? root.verify(root.publicKey)
      : top.checkIssued(root) && top.verify(root.publicKey);
  });
  if (!anchored) return { valid: false, detail: "Chain not anchored to trusted root CA." };
  return { valid: true, leafCert: chain[0] };
}

export function signReferenceManifest(manifest, releasePrivateKeyPem) {
  const key = createPrivateKey(releasePrivateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Release key must be Ed25519.");
  const pubDer = createPublicKey(key).export({ type: "spki", format: "der" });
  const signerKeySha256 = createHash("sha256").update(pubDer).digest("hex");
  const releaseSig = cryptoSign(
    null,
    Buffer.from(`${MANIFEST_DOMAIN}${canonicalJson(manifest)}`, "utf8"),
    key,
  ).toString("base64url");
  return { manifest, releaseSig, signerKeySha256 };
}

export function verifyReferenceManifest(signed, trustedReleasePublicKeysPem, now = new Date()) {
  if (!signed?.manifest || typeof signed.releaseSig !== "string") {
    return { valid: false, reason: "manifest_signature_invalid" };
  }
  const input = Buffer.from(`${MANIFEST_DOMAIN}${canonicalJson(signed.manifest)}`, "utf8");
  const sig = Buffer.from(signed.releaseSig, "base64url");
  if (sig.length !== 64 || sig.toString("base64url") !== signed.releaseSig) {
    return { valid: false, reason: "manifest_signature_invalid" };
  }
  const matched = trustedReleasePublicKeysPem.some((pem) => {
    if (typeof pem !== "string" || /PRIVATE KEY/.test(pem)) return false;
    try {
      const pub = createPublicKey(pem);
      if (pub.asymmetricKeyType !== "ed25519") return false;
      const fp = createHash("sha256").update(pub.export({ type: "spki", format: "der" })).digest("hex");
      return fp === signed.signerKeySha256 && cryptoVerify(null, input, pub, sig);
    } catch {
      return false;
    }
  });
  if (!matched) return { valid: false, reason: "manifest_signature_invalid" };
  const nowMs = now.getTime();
  const expiresMs = Date.parse(signed.manifest.expiresAt);
  const publishedMs = Date.parse(signed.manifest.publishedAt);
  if (
    !Number.isFinite(nowMs) ||
    !Number.isFinite(expiresMs) ||
    !Number.isFinite(publishedMs) ||
    expiresMs <= publishedMs ||
    nowMs > expiresMs ||
    nowMs + 60000 < publishedMs
  ) {
    return { valid: false, reason: "manifest_expired" };
  }
  return { valid: true, reason: null };
}

export function verifyConfidentialReceipt({
  receipt,
  trustedAmdRootsPem = [],
  trustedIntelRootsPem = [],
  trustedReleasePublicKeysPem = [],
  expectedInstanceId,
  expectedHardware,
  expectedNonce,
  now = new Date(),
}) {
  if (!receipt || typeof receipt !== "object" || (receipt.hardware !== "amd-sev-snp" && receipt.hardware !== "intel-tdx")) {
    return { valid: false, reason: "unsupported_hardware" };
  }
  if (expectedHardware && receipt.hardware !== expectedHardware) {
    return { valid: false, reason: "hardware_mismatch" };
  }
  if (
    expectedInstanceId &&
    (typeof receipt.instanceId !== "string" || receipt.instanceId.toLowerCase() !== expectedInstanceId.toLowerCase())
  ) {
    return { valid: false, reason: "instance_mismatch" };
  }
  if (expectedNonce && (typeof receipt.nonce !== "string" || receipt.nonce !== expectedNonce)) {
    return { valid: false, reason: "nonce_mismatch" };
  }
  if (receipt.debugDisabled !== true) {
    return { valid: false, reason: "debug_enabled" };
  }
  const mCheck = verifyReferenceManifest(receipt.referenceManifest, trustedReleasePublicKeysPem, now);
  if (!mCheck.valid) return mCheck;

  const isSev = receipt.hardware === "amd-sev-snp";
  const chainCheck = verifyX509Chain(
    receipt.certChainPem,
    isSev ? trustedAmdRootsPem : trustedIntelRootsPem,
    isSev ? "secp384r1" : "prime256v1",
    now,
  );
  if (!chainCheck.valid) return { valid: false, reason: "cert_chain_invalid", detail: chainCheck.detail };

  let expectedRd;
  try {
    expectedRd = computeConfidentialReportData({
      instanceId: receipt.instanceId,
      nonce: receipt.nonce,
      teeEphemPubDerBase64: receipt.teeEphemPubDerBase64,
      ownerAuthPubkeyHash: receipt.ownerAuthPubkeyHash ?? null,
    });
  } catch {
    return { valid: false, reason: "invalid_report_data_inputs" };
  }

  if (typeof receipt.rawQuoteBase64 !== "string" || !STRICT_BASE64_RE.test(receipt.rawQuoteBase64)) {
    return { valid: false, reason: "invalid_quote_format" };
  }
  const raw = Buffer.from(receipt.rawQuoteBase64, "base64");

  if (isSev) {
    if (raw.length !== SEV_SNP_REPORT_BYTES) return { valid: false, reason: "invalid_quote_format" };
    const version = raw.readUInt32LE(0);
    const policy = raw.readBigUInt64LE(8);
    const vmpl = raw.readUInt32LE(48);
    const sigAlgo = raw.readUInt32LE(52);
    if (version !== 2 && version !== 3) return { valid: false, reason: "unsupported_version" };
    if (sigAlgo !== 1) return { valid: false, reason: "unsupported_signature_algo" };
    if (vmpl !== 0) return { valid: false, reason: "invalid_vmpl" };
    if ((policy & (1n << 19n)) !== 0n) return { valid: false, reason: "debug_enabled" };
    if ((policy & (1n << 18n)) !== 0n || (policy & (1n << 17n)) === 0n) {
      return { valid: false, reason: "policy_violation" };
    }
    let sigDer;
    try {
      sigDer = sevSnpSigToDer(raw.subarray(SEV_SNP_SIGNED_PREFIX_BYTES, SEV_SNP_SIGNED_PREFIX_BYTES + 144));
    } catch {
      return { valid: false, reason: "quote_signature_invalid" };
    }
    if (!cryptoVerify("sha384", raw.subarray(0, SEV_SNP_SIGNED_PREFIX_BYTES), chainCheck.leafCert.publicKey, sigDer)) {
      return { valid: false, reason: "quote_signature_invalid" };
    }
    if (!timingSafeEqual(raw.subarray(80, 144), expectedRd)) {
      return { valid: false, reason: "report_data_mismatch" };
    }
    const measurement = raw.subarray(144, 192).toString("hex");
    const matched = (Array.isArray(receipt.referenceManifest.manifest.sevSnp) ? receipt.referenceManifest.manifest.sevSnp : []).some(
      (e) => typeof e?.launchDigest === "string" && SHA384_HEX_RE.test(e.launchDigest) && e.launchDigest === measurement,
    );
    if (!matched) return { valid: false, reason: "measurement_mismatch" };
    return { valid: true, hardware: "amd-sev-snp", debugDisabled: true, measurementDigest: measurement, reason: null };
  }

  // Intel TDX DCAP Quote v4 (two-level PCK -> QE_REPORT -> AK -> TD_QUOTE)
  const minSigDataLen = 64 + 64 + 6 + TDX_QE_REPORT_BODY_BYTES + 64 + 2 + 6;
  if (raw.length < TDX_QUOTE_SIGNED_PREFIX_BYTES + 4 + minSigDataLen) {
    return { valid: false, reason: "invalid_quote_format" };
  }
  const version = raw.readUInt16LE(0);
  const attKeyType = raw.readUInt16LE(2);
  const teeType = raw.readUInt32LE(4);
  const sigDataLen = raw.readUInt32LE(TDX_QUOTE_SIGNED_PREFIX_BYTES);
  if (version !== 4 || teeType !== 0x00000081) return { valid: false, reason: "unsupported_version" };
  if (attKeyType !== 2) return { valid: false, reason: "unsupported_signature_algo" };
  if (TDX_QUOTE_SIGNED_PREFIX_BYTES + 4 + sigDataLen !== raw.length) {
    return { valid: false, reason: "invalid_quote_format" };
  }
  const body = raw.subarray(TDX_QUOTE_HEADER_BYTES, TDX_QUOTE_SIGNED_PREFIX_BYTES);
  const tdAttrs = body.readBigUInt64LE(120);
  if ((tdAttrs & 1n) !== 0n) return { valid: false, reason: "debug_enabled" };
  if ((tdAttrs & ((1n << 29n) | (1n << 63n))) !== 0n) return { valid: false, reason: "policy_violation" };

  let off = TDX_QUOTE_SIGNED_PREFIX_BYTES + 4;
  const tdSig = raw.subarray(off, off + 64);
  off += 64;
  const akRaw64 = raw.subarray(off, off + 64);
  off += 64;
  const qeCertType = raw.readUInt16LE(off);
  const qeCertSize = raw.readUInt32LE(off + 2);
  off += 6;
  if (
    qeCertType !== TDX_QE_CERT_DATA_TYPE_QE_REPORT ||
    qeCertSize < TDX_QE_REPORT_BODY_BYTES + 64 + 2 + 6 ||
    off + qeCertSize !== raw.length
  ) {
    return { valid: false, reason: "invalid_quote_format" };
  }
  const qeReportBody = raw.subarray(off, off + TDX_QE_REPORT_BODY_BYTES);
  off += TDX_QE_REPORT_BODY_BYTES;
  const qeReportSig = raw.subarray(off, off + 64);
  off += 64;
  const qeAuthLen = raw.readUInt16LE(off);
  off += 2;
  if (off + qeAuthLen + 6 > raw.length) {
    return { valid: false, reason: "invalid_quote_format" };
  }
  const qeAuthData = raw.subarray(off, off + qeAuthLen);
  off += qeAuthLen;

  const innerCertType = raw.readUInt16LE(off);
  const innerCertSize = raw.readUInt32LE(off + 2);
  off += 6;
  if (
    innerCertType !== TDX_QE_CERT_DATA_TYPE_PCK_CERT_CHAIN ||
    innerCertSize === 0 ||
    off + innerCertSize !== raw.length
  ) {
    return { valid: false, reason: "invalid_quote_format" };
  }
  const innerPckPem = raw.subarray(off, off + innerCertSize).toString("utf8");
  const innerChainCheck = verifyX509Chain(innerPckPem, trustedIntelRootsPem, "prime256v1", now);
  if (
    !innerChainCheck.valid ||
    innerChainCheck.leafCert.fingerprint256 !== chainCheck.leafCert.fingerprint256
  ) {
    return { valid: false, reason: "cert_chain_invalid", detail: "Inner PCK certificate chain mismatch." };
  }

  if ((qeReportBody.readBigUInt64LE(48) & (1n << 1n)) !== 0n) {
    return { valid: false, reason: "debug_enabled" };
  }
  // Trailing 32 bytes of QE_REPORT.reportdata (offsets 352..384) must be zero
  for (let i = 352; i < 384; i += 1) {
    if (qeReportBody[i] !== 0) {
      return { valid: false, reason: "quote_signature_invalid" };
    }
  }
  if (!cryptoVerify("sha256", qeReportBody, chainCheck.leafCert.publicKey, p256SigToDer(qeReportSig))) {
    return { valid: false, reason: "quote_signature_invalid" };
  }
  const expectedAkHash = createHash("sha256").update(akRaw64).update(qeAuthData).digest();
  if (!timingSafeEqual(qeReportBody.subarray(320, 352), expectedAkHash)) {
    return { valid: false, reason: "quote_signature_invalid" };
  }
  let akPub;
  try {
    akPub = createPublicKey({ key: Buffer.concat([P256_SPKI_PREFIX, akRaw64]), format: "der", type: "spki" });
  } catch {
    return { valid: false, reason: "quote_signature_invalid" };
  }
  if (!cryptoVerify("sha256", raw.subarray(0, TDX_QUOTE_SIGNED_PREFIX_BYTES), akPub, p256SigToDer(tdSig))) {
    return { valid: false, reason: "quote_signature_invalid" };
  }
  if (!timingSafeEqual(body.subarray(520, 584), expectedRd)) {
    return { valid: false, reason: "report_data_mismatch" };
  }
  const mrtd = body.subarray(136, 184).toString("hex");
  const rtmr0 = body.subarray(328, 376).toString("hex");
  const rtmr1 = body.subarray(376, 424).toString("hex");
  const rtmr2 = body.subarray(424, 472).toString("hex");
  const matched = (Array.isArray(receipt.referenceManifest.manifest.tdx) ? receipt.referenceManifest.manifest.tdx : []).some(
    (e) =>
      typeof e?.mrtd === "string" &&
      typeof e?.rtmr1 === "string" &&
      typeof e?.rtmr2 === "string" &&
      SHA384_HEX_RE.test(e.mrtd) &&
      SHA384_HEX_RE.test(e.rtmr1) &&
      SHA384_HEX_RE.test(e.rtmr2) &&
      e.mrtd === mrtd &&
      e.rtmr1 === rtmr1 &&
      e.rtmr2 === rtmr2 &&
      (!e.rtmr0 || (typeof e.rtmr0 === "string" && SHA384_HEX_RE.test(e.rtmr0) && e.rtmr0 === rtmr0)),
  );
  if (!matched) return { valid: false, reason: "measurement_mismatch" };
  return { valid: true, hardware: "intel-tdx", debugDisabled: true, measurementDigest: mrtd, reason: null };
}

export function describeTierGuarantees(tier, { attested = false } = {}) {
  if (tier === "standard-encrypted") {
    return {
      tier,
      diskEncryptedAtRest: true,
      zeroStandingOperatorAccess: true,
      hardwareMemoryEncryption: false,
      protectsAgainstHostRootRamInspection: false,
    };
  }
  if (tier === "confidential-sev-snp" || tier === "confidential-tdx") {
    return {
      tier,
      diskEncryptedAtRest: true,
      zeroStandingOperatorAccess: true,
      hardwareMemoryEncryption: Boolean(attested),
      protectsAgainstHostRootRamInspection: Boolean(attested),
    };
  }
  throw new Error(`Unsupported tier "${String(tier)}".`);
}
