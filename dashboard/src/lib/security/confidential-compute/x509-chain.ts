import { X509Certificate } from "node:crypto";

const PEM_BEGIN = "-----BEGIN CERTIFICATE-----";
const PEM_END = "-----END CERTIFICATE-----";
const MAX_CERT_CHAIN_DEPTH = 6;
const MAX_PEM_BUNDLE_BYTES = 65_536;

function encodeAsn1DerInteger(bigEndianUnsigned: Buffer): Buffer {
  let start = 0;
  while (start < bigEndianUnsigned.length - 1 && bigEndianUnsigned[start] === 0x00) {
    start += 1;
  }
  let slice = bigEndianUnsigned.subarray(start);
  if (slice[0] & 0x80) {
    slice = Buffer.concat([Buffer.from([0x00]), slice]);
  }
  return Buffer.concat([Buffer.from([0x02, slice.length]), slice]);
}

export function sevSnpRawSignatureToDer(signatureBlock: Buffer): Buffer {
  if (signatureBlock.length < 144) {
    throw new Error("SEV-SNP signature block too short.");
  }
  const rLe = signatureBlock.subarray(0, 72);
  const sLe = signatureBlock.subarray(72, 144);
  for (let i = 48; i < 72; i += 1) {
    if (rLe[i] !== 0 || sLe[i] !== 0) {
      throw new Error("SEV-SNP ECDSA P-384 signature padding bytes must be zero.");
    }
  }
  const rBe = Buffer.from(rLe.subarray(0, 48)).reverse();
  const sBe = Buffer.from(sLe.subarray(0, 48)).reverse();
  const rDer = encodeAsn1DerInteger(rBe);
  const sDer = encodeAsn1DerInteger(sBe);
  const body = Buffer.concat([rDer, sDer]);
  if (body.length < 128) {
    return Buffer.concat([Buffer.from([0x30, body.length]), body]);
  }
  return Buffer.concat([Buffer.from([0x30, 0x81, body.length]), body]);
}

export function p256RawSignatureToDer(rawSig: Buffer): Buffer {
  if (rawSig.length !== 64) {
    throw new Error("ECDSA P-256 raw signature must be 64 bytes.");
  }
  const rDer = encodeAsn1DerInteger(rawSig.subarray(0, 32));
  const sDer = encodeAsn1DerInteger(rawSig.subarray(32, 64));
  const body = Buffer.concat([rDer, sDer]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

export function extractPemCertificates(pemBundle: string): X509Certificate[] {
  if (typeof pemBundle !== "string" || pemBundle.length === 0 || pemBundle.length > MAX_PEM_BUNDLE_BYTES) {
    throw new Error("PEM certificate bundle is empty or exceeds size limit.");
  }
  const certs: X509Certificate[] = [];
  let cursor = 0;
  while (cursor < pemBundle.length) {
    const start = pemBundle.indexOf(PEM_BEGIN, cursor);
    if (start === -1) break;
    const end = pemBundle.indexOf(PEM_END, start + PEM_BEGIN.length);
    if (end === -1) {
      throw new Error("Unterminated PEM certificate block.");
    }
    if (certs.length >= MAX_CERT_CHAIN_DEPTH) {
      throw new Error(`Certificate chain exceeds maximum depth of ${MAX_CERT_CHAIN_DEPTH}.`);
    }
    const block = pemBundle.slice(start, end + PEM_END.length);
    certs.push(new X509Certificate(block));
    cursor = end + PEM_END.length;
  }
  if (certs.length === 0) {
    throw new Error(`Expected 1..${MAX_CERT_CHAIN_DEPTH} PEM certificates in chain.`);
  }
  return certs;
}

function isCertValidAt(cert: X509Certificate, now: Date): boolean {
  const notBefore = Date.parse(cert.validFrom);
  const notAfter = Date.parse(cert.validTo);
  const nowMs = now.getTime();
  return Number.isFinite(notBefore) && Number.isFinite(notAfter) && nowMs >= notBefore && nowMs <= notAfter;
}

interface Asn1Tlv {
  tag: number;
  headerEnd: number;
  end: number;
  value: Buffer;
}

function readAsn1Tlv(buf: Buffer, offset: number, limit: number): Asn1Tlv {
  if (offset + 2 > limit) {
    throw new Error("Truncated ASN.1 TLV header.");
  }
  const tag = buf[offset];
  const lenByte = buf[offset + 1];
  let len = 0;
  let headerEnd = offset + 2;
  if ((lenByte & 0x80) === 0) {
    len = lenByte;
  } else {
    const numOctets = lenByte & 0x7f;
    if (numOctets === 0 || numOctets > 4 || headerEnd + numOctets > limit) {
      throw new Error("Unsupported or truncated ASN.1 definite length.");
    }
    for (let i = 0; i < numOctets; i += 1) {
      len = (len << 8) | buf[headerEnd + i];
    }
    headerEnd += numOctets;
  }
  const end = headerEnd + len;
  if (len < 0 || end > limit) {
    throw new Error("ASN.1 TLV length exceeds enclosing bounds.");
  }
  return { tag, headerEnd, end, value: buf.subarray(headerEnd, end) };
}

const OID_BASIC_CONSTRAINTS = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x13]);

/**
 * Parses X.509 BasicConstraints pathLenConstraint strictly from TBSCertificate -> [3] Extensions
 * via full ASN.1 DER TLV walking (immune to Subject-DN/SPKI byte spoofing).
 * Returns null when unbounded; throws on malformed DER/BasicConstraints.
 */
function parseBasicConstraintsPathLen(cert: X509Certificate): number | null {
  const der = cert.raw;
  const rootSeq = readAsn1Tlv(der, 0, der.length);
  if (rootSeq.tag !== 0x30 || rootSeq.end !== der.length) {
    throw new Error("Certificate root is not a single ASN.1 SEQUENCE.");
  }
  const tbsSeq = readAsn1Tlv(der, rootSeq.headerEnd, rootSeq.end);
  if (tbsSeq.tag !== 0x30) {
    throw new Error("TBSCertificate is not an ASN.1 SEQUENCE.");
  }

  // Walk TBSCertificate children until context-specific [3] (0xa3) Extensions
  let pos = tbsSeq.headerEnd;
  let extWrapper: Asn1Tlv | null = null;
  while (pos < tbsSeq.end) {
    const field = readAsn1Tlv(der, pos, tbsSeq.end);
    if (field.tag === 0xa3) {
      extWrapper = field;
      break;
    }
    pos = field.end;
  }
  if (!extWrapper) {
    return null;
  }

  const extSeq = readAsn1Tlv(der, extWrapper.headerEnd, extWrapper.end);
  if (extSeq.tag !== 0x30 || extSeq.end !== extWrapper.end) {
    throw new Error("TBSCertificate [3] Extensions wrapper is malformed.");
  }

  let extPos = extSeq.headerEnd;
  while (extPos < extSeq.end) {
    const ext = readAsn1Tlv(der, extPos, extSeq.end);
    if (ext.tag !== 0x30) {
      throw new Error("X.509 Extension entry is not an ASN.1 SEQUENCE.");
    }
    const oidTlv = readAsn1Tlv(der, ext.headerEnd, ext.end);
    const oidFull = der.subarray(ext.headerEnd, oidTlv.end);
    if (oidFull.equals(OID_BASIC_CONSTRAINTS)) {
      let innerPos = oidTlv.end;
      let nextTlv = readAsn1Tlv(der, innerPos, ext.end);
      // Optional BOOLEAN critical
      if (nextTlv.tag === 0x01) {
        innerPos = nextTlv.end;
        nextTlv = readAsn1Tlv(der, innerPos, ext.end);
      }
      if (nextTlv.tag !== 0x04 || nextTlv.end !== ext.end) {
        throw new Error("BasicConstraints extension value is not an OCTET STRING.");
      }
      const bcSeq = readAsn1Tlv(der, nextTlv.headerEnd, nextTlv.end);
      if (bcSeq.tag !== 0x30 || bcSeq.end !== nextTlv.end) {
        throw new Error("BasicConstraints content is not an ASN.1 SEQUENCE.");
      }
      let bcPos = bcSeq.headerEnd;
      if (bcPos < bcSeq.end) {
        const first = readAsn1Tlv(der, bcPos, bcSeq.end);
        if (first.tag === 0x01) {
          bcPos = first.end;
        }
      }
      if (bcPos < bcSeq.end) {
        const pathLenTlv = readAsn1Tlv(der, bcPos, bcSeq.end);
        if (pathLenTlv.tag !== 0x02 || pathLenTlv.value.length === 0 || pathLenTlv.value.length > 2) {
          throw new Error("Malformed BasicConstraints pathLenConstraint INTEGER.");
        }
        if ((pathLenTlv.value[0] & 0x80) !== 0) {
          throw new Error("Negative BasicConstraints pathLenConstraint.");
        }
        let val = 0;
        for (let i = 0; i < pathLenTlv.value.length; i += 1) {
          val = (val << 8) | pathLenTlv.value[i];
        }
        return val;
      }
      return null;
    }
    extPos = ext.end;
  }
  return null;
}

/**
 * Verifies an X.509 certificate chain (leaf -> intermediate... -> pinned trusted root),
 * enforcing validity windows, non-CA leaf, duplicate rejection, pathLenConstraint, and
 * exact leaf EC curve (`secp384r1` for SEV-SNP, `prime256v1` for TDX).
 */
export function verifyCertificateChainAgainstRoots(
  certChainPem: string,
  trustedRootCAsPem: readonly string[],
  now: Date = new Date(),
  expectedLeafCurve?: "secp384r1" | "prime256v1",
): { valid: true; leafCert: X509Certificate; chain: X509Certificate[] } | { valid: false; detail: string } {
  if (!Array.isArray(trustedRootCAsPem) || trustedRootCAsPem.length === 0) {
    return { valid: false, detail: "No trusted hardware root CA certificates configured." };
  }
  let chain: X509Certificate[];
  let roots: X509Certificate[];
  try {
    chain = extractPemCertificates(certChainPem);
    roots = trustedRootCAsPem.flatMap((pem) => extractPemCertificates(pem));
  } catch (err) {
    return {
      valid: false,
      detail: err instanceof Error ? err.message : "Failed to parse certificate chain.",
    };
  }

  const seenFingerprints = new Set<string>();
  for (const cert of chain) {
    if (seenFingerprints.has(cert.fingerprint256)) {
      return { valid: false, detail: "Duplicate certificate detected in attestation chain." };
    }
    seenFingerprints.add(cert.fingerprint256);
    if (!isCertValidAt(cert, now)) {
      return { valid: false, detail: `Certificate "${cert.subject}" is outside its validity window.` };
    }
  }

  if (chain[0].ca) {
    return { valid: false, detail: "Attestation leaf signing certificate must not be a CA certificate." };
  }

  if (expectedLeafCurve) {
    const leafKey = chain[0].publicKey;
    const keyDetails = leafKey.asymmetricKeyDetails;
    if (leafKey.asymmetricKeyType !== "ec" || keyDetails?.namedCurve !== expectedLeafCurve) {
      return {
        valid: false,
        detail: `Attestation leaf key must be EC ${expectedLeafCurve} (got ${leafKey.asymmetricKeyType}/${keyDetails?.namedCurve ?? "unknown"}).`,
      };
    }
  }

  for (let i = 0; i < chain.length - 1; i += 1) {
    const child = chain[i];
    const issuer = chain[i + 1];
    if (!issuer.ca) {
      return { valid: false, detail: `Intermediate certificate "${issuer.subject}" is not a CA.` };
    }
    let maxSubCaDepth: number | null;
    try {
      maxSubCaDepth = parseBasicConstraintsPathLen(issuer);
    } catch (err) {
      return {
        valid: false,
        detail: err instanceof Error ? err.message : "Malformed BasicConstraints extension.",
      };
    }
    if (maxSubCaDepth !== null && i > maxSubCaDepth) {
      return {
        valid: false,
        detail: `Certificate "${issuer.subject}" violated BasicConstraints pathLenConstraint=${maxSubCaDepth}.`,
      };
    }
    if (!child.checkIssued(issuer) || !child.verify(issuer.publicKey)) {
      return {
        valid: false,
        detail: `Certificate chain signature broken between "${child.subject}" and "${issuer.subject}".`,
      };
    }
  }

  const top = chain[chain.length - 1];
  const anchored = roots.some((root) => {
    if (!root.ca || !isCertValidAt(root, now)) return false;
    let rootPathLen: number | null;
    try {
      rootPathLen = parseBasicConstraintsPathLen(root);
    } catch {
      return false;
    }
    const intermediateCount = top.fingerprint256 === root.fingerprint256 ? chain.length - 2 : chain.length - 1;
    if (rootPathLen !== null && intermediateCount > rootPathLen) {
      return false;
    }
    if (top.fingerprint256 === root.fingerprint256) {
      return root.verify(root.publicKey);
    }
    return top.checkIssued(root) && top.verify(root.publicKey);
  });

  if (!anchored) {
    return {
      valid: false,
      detail: "Certificate chain does not anchor to any trusted AMD/Intel root CA.",
    };
  }

  return { valid: true, leafCert: chain[0], chain };
}
