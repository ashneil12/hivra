import { execFileSync } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  sign as cryptoSign,
} from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  KbsKeyBroker,
  SEV_SNP_REPORT_BYTES,
  SEV_SNP_SIGNED_PREFIX_BYTES,
  TDX_QE_CERT_DATA_TYPE_PCK_CERT_CHAIN,
  TDX_QE_CERT_DATA_TYPE_QE_REPORT,
  TDX_QE_REPORT_BODY_BYTES,
  TDX_QUOTE_HEADER_BYTES,
  TDX_QUOTE_SIGNED_PREFIX_BYTES,
  computeConfidentialReportData,
  describeEncryptionTierGuarantees,
  signReferenceMeasurementsManifest,
  verifyConfidentialAttestation,
  verifyOfflineAttestationReceipt,
  verifySignedReferenceMeasurementsManifest,
  type ConfidentialHardware,
  type ReferenceMeasurementsManifest,
} from "../confidential-compute";
import {
  generateEphemeralX25519Keypair,
  generateLuks2Dek,
  unsealDekInGuest,
} from "../encrypted-sandboxes/envelope";

/**
 * Generates a real 3-tier X.509 certificate chain (Root CA -> Intermediate CA [pathlen:0] -> Leaf)
 * using OpenSSL so tests verify authentic ECDSA P-384 (AMD ARK->ASK->VCEK) and
 * ECDSA P-256 (Intel Root->PCK CA->PCK Leaf) chains.
 */
function generateX509Chain(curve: "secp384r1" | "prime256v1", label: string): {
  rootCertPem: string;
  chainPem: string;
  leafPrivateKeyPem: string;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hivra-cvm-${label}-`));
  try {
    const run = (args: string[]) =>
      execFileSync("openssl", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });

    run(["ecparam", "-name", curve, "-genkey", "-noout", "-out", "root.key"]);
    fs.writeFileSync(
      path.join(dir, "inter.ext"),
      "basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n",
    );
    run([
      "req",
      "-x509",
      "-new",
      "-key",
      "root.key",
      "-sha384",
      "-days",
      "30",
      "-subj",
      `/CN=Hivra-Test-${label}-Root-CA`,
      "-addext",
      "basicConstraints=critical,CA:TRUE,pathlen:1",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
      "-out",
      "root.crt",
    ]);

    run(["ecparam", "-name", curve, "-genkey", "-noout", "-out", "inter.key"]);
    run([
      "req",
      "-new",
      "-key",
      "inter.key",
      "-subj",
      `/CN=Hivra-Test-${label}-Inter-CA`,
      "-out",
      "inter.csr",
    ]);
    run([
      "x509",
      "-req",
      "-in",
      "inter.csr",
      "-CA",
      "root.crt",
      "-CAkey",
      "root.key",
      "-CAcreateserial",
      "-days",
      "30",
      "-sha384",
      "-extfile",
      "inter.ext",
      "-out",
      "inter.crt",
    ]);

    run(["ecparam", "-name", curve, "-genkey", "-noout", "-out", "leaf.key"]);
    run([
      "req",
      "-new",
      "-key",
      "leaf.key",
      "-subj",
      `/CN=Hivra-Test-${label}-Leaf`,
      "-out",
      "leaf.csr",
    ]);
    fs.writeFileSync(
      path.join(dir, "leaf.ext"),
      "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n",
    );
    run([
      "x509",
      "-req",
      "-in",
      "leaf.csr",
      "-CA",
      "inter.crt",
      "-CAkey",
      "inter.key",
      "-CAcreateserial",
      "-days",
      "30",
      "-sha384",
      "-extfile",
      "leaf.ext",
      "-out",
      "leaf.crt",
    ]);

    const rootCertPem = fs.readFileSync(path.join(dir, "root.crt"), "utf8");
    const interCertPem = fs.readFileSync(path.join(dir, "inter.crt"), "utf8");
    const leafCertPem = fs.readFileSync(path.join(dir, "leaf.crt"), "utf8");
    const leafPrivateKeyPem = fs.readFileSync(path.join(dir, "leaf.key"), "utf8");

    return {
      rootCertPem,
      chainPem: `${leafCertPem}\n${interCertPem}`,
      leafPrivateKeyPem,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function derSigToRawRS(der: Buffer, componentBytes: number): { r: Buffer; s: Buffer } {
  let offset = 0;
  if (der[offset++] !== 0x30) throw new Error("Expected DER SEQUENCE");
  const seqLen = der[offset++];
  if (seqLen & 0x80) offset += seqLen & 0x7f;

  const readInt = (): Buffer => {
    if (der[offset++] !== 0x02) throw new Error("Expected DER INTEGER");
    const len = der[offset++];
    const slice = der.subarray(offset, offset + len);
    offset += len;
    const stripped = slice[0] === 0x00 ? slice.subarray(1) : slice;
    const out = Buffer.alloc(componentBytes);
    stripped.copy(out, componentBytes - stripped.length);
    return out;
  };
  return { r: readInt(), s: readInt() };
}

function writeTcbAt(
  buf: Buffer,
  offset: number,
  tcb: { bootLoader: number; tee: number; snp: number; microcode: number },
): void {
  buf[offset] = tcb.bootLoader;
  buf[offset + 1] = tcb.tee;
  buf[offset + 6] = tcb.snp;
  buf[offset + 7] = tcb.microcode;
}

function buildSignedSevSnpReport(params: {
  leafPrivateKeyPem: string;
  reportData: Buffer;
  measurementHex: string;
  policyRaw?: bigint;
  vmpl?: number;
  version?: number;
  currentTcb?: { bootLoader: number; tee: number; snp: number; microcode: number };
  reportedTcb?: { bootLoader: number; tee: number; snp: number; microcode: number };
  launchTcb?: { bootLoader: number; tee: number; snp: number; microcode: number };
}): Buffer {
  const buf = Buffer.alloc(SEV_SNP_REPORT_BYTES);
  buf.writeUInt32LE(params.version ?? 2, 0);
  buf.writeUInt32LE(1, 4);
  // Default policy: SMT=1 (bit 16), reserved bit 17=1, MIGRATE_MA=0 (bit 18), DEBUG=0 (bit 19)
  buf.writeBigUInt64LE(params.policyRaw ?? ((1n << 16n) | (1n << 17n)), 8);
  buf.writeUInt32LE(params.vmpl ?? 0, 48);
  buf.writeUInt32LE(1, 52); // ECDSA P-384 with SHA-384
  const defaultTcb = { bootLoader: 3, tee: 0, snp: 14, microcode: 115 };
  writeTcbAt(buf, 56, params.currentTcb ?? defaultTcb);
  writeTcbAt(buf, 384, params.reportedTcb ?? defaultTcb);
  writeTcbAt(buf, 496, params.launchTcb ?? defaultTcb);
  buf.writeUInt32LE(0, 72); // flags: SIGNING_KEY=0 (VCEK)
  params.reportData.copy(buf, 80);
  Buffer.from(params.measurementHex, "hex").copy(buf, 144);

  const derSig = cryptoSign(
    "sha384",
    buf.subarray(0, SEV_SNP_SIGNED_PREFIX_BYTES),
    createPrivateKey(params.leafPrivateKeyPem),
  );
  const { r, s } = derSigToRawRS(derSig, 48);
  Buffer.from(r).reverse().copy(buf, SEV_SNP_SIGNED_PREFIX_BYTES);
  Buffer.from(s).reverse().copy(buf, SEV_SNP_SIGNED_PREFIX_BYTES + 72);
  return buf;
}

/**
 * Builds an authentic Intel TDX DCAP Quote v4 binary blob with the full two-level
 * Intel trust chain: Intel PCK leaf signs QE_REPORT_BODY -> QE_REPORT_BODY binds
 * SHA-256(AK || QE_AUTH_DATA) -> AK signs Header || TD_Report_Body (0..632).
 */
function buildSignedTdxDcapV4Quote(params: {
  pckLeafPrivateKeyPem: string;
  pckCertChainPem: string;
  reportData: Buffer;
  mrtdHex: string;
  rtmr1Hex: string;
  rtmr2Hex: string;
  rtmr0Hex?: string;
  tdAttributesRaw?: bigint;
  teeTcbSvnHex?: string;
  qeDebugEnabled?: boolean;
  qeMrSignerHex?: string;
  qeIsvProdId?: number;
  qeIsvSvn?: number;
  corruptQeAkBinding?: boolean;
  trailingGarbageBytes?: number;
}): Buffer {
  // Generate ephemeral ECDSA P-256 Attestation Key (AK) held by Intel Quoting Enclave
  const akPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const akSpkiDer = akPair.publicKey.export({ type: "spki", format: "der" }) as Buffer;
  // Uncompressed P-256 point sits in last 65 bytes (0x04 || X[32] || Y[32])
  const akRaw64 = akSpkiDer.subarray(akSpkiDer.length - 64);

  // Build Header (48) + TD Report Body (584) = 632 bytes
  const prefix = Buffer.alloc(TDX_QUOTE_SIGNED_PREFIX_BYTES);
  prefix.writeUInt16LE(4, 0); // version 4
  prefix.writeUInt16LE(2, 2); // ECDSA-256-with-P-256
  prefix.writeUInt32LE(0x00000081, 4); // TEE_TYPE_TDX

  const body = prefix.subarray(TDX_QUOTE_HEADER_BYTES, TDX_QUOTE_SIGNED_PREFIX_BYTES);
  Buffer.from(params.teeTcbSvnHex ?? "04010000000000000000000000000000", "hex").copy(body, 0);
  body.writeBigUInt64LE(params.tdAttributesRaw ?? 0n, 120);
  Buffer.from(params.mrtdHex, "hex").copy(body, 136);
  if (params.rtmr0Hex) {
    Buffer.from(params.rtmr0Hex, "hex").copy(body, 328);
  }
  Buffer.from(params.rtmr1Hex, "hex").copy(body, 376);
  Buffer.from(params.rtmr2Hex, "hex").copy(body, 424);
  params.reportData.copy(body, 520);

  // Sign Header || TD_Report_Body with AK
  const tdSigDer = cryptoSign("sha256", prefix, akPair.privateKey);
  const tdRS = derSigToRawRS(tdSigDer, 32);
  const tdQuoteSig64 = Buffer.concat([tdRS.r, tdRS.s]);

  // Build SGX QE_REPORT_BODY (384 bytes) committing to SHA-256(AK || qeAuthData)
  const qeAuthData = Buffer.from("hivra-qe-auth-v4", "utf8");
  const qeReportBody = Buffer.alloc(TDX_QE_REPORT_BODY_BYTES);
  qeReportBody.writeBigUInt64LE(params.qeDebugEnabled ? (1n << 1n) : 0n, 48);
  Buffer.from(params.qeMrSignerHex ?? "7".repeat(64), "hex").copy(qeReportBody, 128);
  qeReportBody.writeUInt16LE(params.qeIsvProdId ?? 2, 256); // ISVPRODID (2 = Intel TDX QE3)
  qeReportBody.writeUInt16LE(params.qeIsvSvn ?? 1, 258); // ISVSVN
  const akHash = createHash("sha256").update(akRaw64).update(qeAuthData).digest();
  if (params.corruptQeAkBinding) {
    akHash[0] ^= 0xff;
  }
  akHash.copy(qeReportBody, 320);

  // Sign QE_REPORT_BODY with Intel PCK leaf certificate private key
  const qeSigDer = cryptoSign("sha256", qeReportBody, createPrivateKey(params.pckLeafPrivateKeyPem));
  const qeRS = derSigToRawRS(qeSigDer, 32);
  const qeReportSig64 = Buffer.concat([qeRS.r, qeRS.s]);

  // Inner PCK certification data (type 5: PEM chain)
  const innerPckBytes = Buffer.from(params.pckCertChainPem, "utf8");
  const innerCertHeader = Buffer.alloc(6);
  innerCertHeader.writeUInt16LE(TDX_QE_CERT_DATA_TYPE_PCK_CERT_CHAIN, 0);
  innerCertHeader.writeUInt32LE(innerPckBytes.length, 2);

  const qeAuthLenBuf = Buffer.alloc(2);
  qeAuthLenBuf.writeUInt16LE(qeAuthData.length, 0);

  const qeCertPayload = Buffer.concat([
    qeReportBody,
    qeReportSig64,
    qeAuthLenBuf,
    qeAuthData,
    innerCertHeader,
    innerPckBytes,
  ]);
  const qeCertHeader = Buffer.alloc(6);
  qeCertHeader.writeUInt16LE(TDX_QE_CERT_DATA_TYPE_QE_REPORT, 0);
  qeCertHeader.writeUInt32LE(qeCertPayload.length, 2);

  const sigData = Buffer.concat([tdQuoteSig64, akRaw64, qeCertHeader, qeCertPayload]);
  const sigDataLenBuf = Buffer.alloc(4);
  sigDataLenBuf.writeUInt32LE(sigData.length, 0);

  const fullQuote = Buffer.concat([prefix, sigDataLenBuf, sigData]);
  if (params.trailingGarbageBytes && params.trailingGarbageBytes > 0) {
    return Buffer.concat([fullQuote, Buffer.alloc(params.trailingGarbageBytes, 0xaa)]);
  }
  return fullQuote;
}

describe("Tier 2 Confidential Compute (AMD SEV-SNP & Intel TDX DCAP v4 attestation + KBS measured key release)", () => {
  const INSTANCE_A = "22222222-2222-4222-8222-222222222222";
  const INSTANCE_B = "99999999-9999-4999-8999-999999999999";
  const OWNER_HASH = "e".repeat(64);
  const OTHER_OWNER_HASH = "f".repeat(64);
  const SEV_MEASUREMENT = "a".repeat(96);
  const TDX_MRTD = "b".repeat(96);
  const TDX_RTMR0 = "c".repeat(96);
  const TDX_RTMR1 = "d".repeat(96);
  const TDX_RTMR2 = "e".repeat(96);
  const QE_MRSIGNER = "7".repeat(64);

  const releaseKeys = generateKeyPairSync("ed25519");
  const releasePrivatePem = releaseKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const releasePublicPem = releaseKeys.publicKey.export({ type: "spki", format: "pem" }).toString();

  const amdChain = generateX509Chain("secp384r1", "amd");
  const intelChain = generateX509Chain("prime256v1", "intel");
  const rogueChain = generateX509Chain("secp384r1", "rogue");

  const baseManifest: ReferenceMeasurementsManifest = {
    schemaVersion: 1,
    releaseId: "hivra-cvm-2026.12.29",
    publishedAt: "2026-12-20T00:00:00.000Z",
    expiresAt: "2030-01-01T00:00:00.000Z",
    kernelVersion: "6.8.12-hivra-cvm",
    ovmfSha256: "1".repeat(64),
    kernelSha256: "2".repeat(64),
    initrdSha256: "3".repeat(64),
    dmVerityRootHash: "4".repeat(64),
    accessdSha256: "5".repeat(64),
    sshAuthorizedKeysAbsent: true,
    qgaExecAbsent: true,
    sevSnp: [
      {
        launchDigest: SEV_MEASUREMENT,
        minTcb: { bootLoader: 3, tee: 0, snp: 14, microcode: 115 },
      },
    ],
    tdx: [
      {
        mrtd: TDX_MRTD,
        rtmr0: TDX_RTMR0,
        rtmr1: TDX_RTMR1,
        rtmr2: TDX_RTMR2,
        minTeeTcbSvnHex: "04010000000000000000000000000000",
        expectedQeMrSignerHex: QE_MRSIGNER,
        expectedQeIsvProdId: 2,
        minQeIsvSvn: 1,
      },
    ],
  };

  const signedManifest = signReferenceMeasurementsManifest(baseManifest, releasePrivatePem);

  it("verifies AMD SEV-SNP report, releases sealed DEK via KBS, unseals in guest RAM, and blocks cross-instance/owner/timestamp receipt forgery", async () => {
    const originalDek = generateLuks2Dek();
    const guestEphem = generateEphemeralX25519Keypair();

    const broker = new KbsKeyBroker({
      signedReferenceManifest: signedManifest,
      trustedReleasePublicKeysPem: [releasePublicPem],
      trustedAmdRootCAsPem: [amdChain.rootCertPem],
      dekUnwrapper: {
        unwrapInstanceDek: async () => Buffer.from(originalDek),
      },
    });

    const challenge = broker.issueChallenge(INSTANCE_A, "amd-sev-snp", {
      expectedOwnerAuthPubkeyHash: OWNER_HASH,
    });
    const reportData = computeConfidentialReportData({
      instanceId: INSTANCE_A,
      nonce: challenge.nonce,
      teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      ownerAuthPubkeyHash: OWNER_HASH,
    });
    const rawReport = buildSignedSevSnpReport({
      leafPrivateKeyPem: amdChain.leafPrivateKeyPem,
      reportData,
      measurementHex: SEV_MEASUREMENT,
    });

    const decision = await broker.releaseKey({
      challengeId: challenge.challengeId,
      instanceId: INSTANCE_A,
      hardware: "amd-sev-snp",
      rawQuoteBase64: rawReport.toString("base64"),
      certChainPem: amdChain.chainPem,
      teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
    });

    expect(decision.ok).toBe(true);
    if (!decision.ok) throw new Error(decision.detail);

    const unsealedDek = unsealDekInGuest(decision.sealedDek, guestEphem.privateKeyPem, {
      instanceId: INSTANCE_A,
      enrollmentNonce: challenge.nonce,
    });
    expect(unsealedDek.equals(originalDek)).toBe(true);

    // Valid offline verification
    const offline = verifyOfflineAttestationReceipt({
      receipt: decision.receipt,
      trustedAmdRootCAsPem: [amdChain.rootCertPem],
      trustedReleasePublicKeysPem: [releasePublicPem],
      expectedInstanceId: INSTANCE_A,
      expectedOwnerAuthPubkeyHash: OWNER_HASH,
    });
    expect(offline.valid).toBe(true);
    expect(offline.debugDisabled).toBe(true);

    // P0-2 regression: rewriting receipt.instanceId to Instance B MUST fail (report_data_mismatch)
    const transplanted = verifyOfflineAttestationReceipt({
      receipt: { ...decision.receipt, instanceId: INSTANCE_B },
      trustedAmdRootCAsPem: [amdChain.rootCertPem],
      trustedReleasePublicKeysPem: [releasePublicPem],
      expectedInstanceId: INSTANCE_B,
      expectedOwnerAuthPubkeyHash: OWNER_HASH,
    });
    expect(transplanted.valid).toBe(false);
    expect(transplanted.reason).toBe("report_data_mismatch");

    // P0-2 regression: wrong ownerAuthPubkeyHash MUST fail
    const wrongOwner = verifyOfflineAttestationReceipt({
      receipt: decision.receipt,
      trustedAmdRootCAsPem: [amdChain.rootCertPem],
      trustedReleasePublicKeysPem: [releasePublicPem],
      expectedInstanceId: INSTANCE_A,
      expectedOwnerAuthPubkeyHash: OTHER_OWNER_HASH,
    });
    expect(wrongOwner.valid).toBe(false);
    expect(wrongOwner.reason).toBe("owner_binding_mismatch");

    // P0-2 regression: future/forged verifiedAt MUST fail
    const forgedTime = verifyOfflineAttestationReceipt({
      receipt: { ...decision.receipt, verifiedAt: "2099-01-01T00:00:00.000Z" },
      trustedAmdRootCAsPem: [amdChain.rootCertPem],
      trustedReleasePublicKeysPem: [releasePublicPem],
      expectedInstanceId: INSTANCE_A,
    });
    expect(forgedTime.valid).toBe(false);
    expect(forgedTime.reason).toBe("receipt_timestamp_invalid");

    // Forged tcbVersion MUST fail
    const forgedTcb = verifyOfflineAttestationReceipt({
      receipt: { ...decision.receipt, tcbVersion: "bl=99,tee=99,snp=99,ucode=255" },
      trustedAmdRootCAsPem: [amdChain.rootCertPem],
      trustedReleasePublicKeysPem: [releasePublicPem],
      expectedInstanceId: INSTANCE_A,
    });
    expect(forgedTcb.valid).toBe(false);
    expect(forgedTcb.reason).toBe("tcb_below_minimum");

    // Anti-replay: reusing challenge fails closed
    const replay = await broker.releaseKey({
      challengeId: challenge.challengeId,
      instanceId: INSTANCE_A,
      hardware: "amd-sev-snp",
      rawQuoteBase64: rawReport.toString("base64"),
      certChainPem: amdChain.chainPem,
      teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
    });
    expect(replay).toMatchObject({ ok: false, code: "nonce_replayed_or_expired" });
  });

  it("verifies authentic Intel TDX DCAP v4 quote (PCK -> QE_REPORT -> AK -> TD_QUOTE) and rejects tampered AK binding, QE DEBUG, MIGRATABLE, and trailing bytes", async () => {
    const originalDek = generateLuks2Dek();
    const guestEphem = generateEphemeralX25519Keypair();

    const broker = new KbsKeyBroker({
      signedReferenceManifest: signedManifest,
      trustedReleasePublicKeysPem: [releasePublicPem],
      trustedIntelRootCAsPem: [intelChain.rootCertPem],
      dekUnwrapper: {
        unwrapInstanceDek: async () => Buffer.from(originalDek),
      },
    });

    const challenge = broker.issueChallenge(INSTANCE_A, "intel-tdx");
    const reportData = computeConfidentialReportData({
      instanceId: INSTANCE_A,
      nonce: challenge.nonce,
      teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
    });
    const rawQuote = buildSignedTdxDcapV4Quote({
      pckLeafPrivateKeyPem: intelChain.leafPrivateKeyPem,
      pckCertChainPem: intelChain.chainPem,
      reportData,
      mrtdHex: TDX_MRTD,
      rtmr0Hex: TDX_RTMR0,
      rtmr1Hex: TDX_RTMR1,
      rtmr2Hex: TDX_RTMR2,
      qeMrSignerHex: QE_MRSIGNER,
    });

    const decision = await broker.releaseKey({
      challengeId: challenge.challengeId,
      instanceId: INSTANCE_A,
      hardware: "intel-tdx",
      rawQuoteBase64: rawQuote.toString("base64"),
      certChainPem: intelChain.chainPem,
      teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
    });

    expect(decision.ok).toBe(true);
    if (!decision.ok) throw new Error(decision.detail);
    expect(decision.receipt.encryptionTier).toBe("confidential-tdx");

    const unsealedDek = unsealDekInGuest(decision.sealedDek, guestEphem.privateKeyPem, {
      instanceId: INSTANCE_A,
      enrollmentNonce: challenge.nonce,
    });
    expect(unsealedDek.equals(originalDek)).toBe(true);

    // Offline verification passes
    const offline = verifyOfflineAttestationReceipt({
      receipt: decision.receipt,
      trustedIntelRootCAsPem: [intelChain.rootCertPem],
      trustedReleasePublicKeysPem: [releasePublicPem],
      expectedInstanceId: INSTANCE_A,
    });
    expect(offline.valid).toBe(true);

    // Negative TDX tests: corrupted QE->AK binding, QE DEBUG=1, MIGRATABLE=1, trailing bytes, tampered RTMR1
    const badAkBinding = buildSignedTdxDcapV4Quote({
      pckLeafPrivateKeyPem: intelChain.leafPrivateKeyPem,
      pckCertChainPem: intelChain.chainPem,
      reportData,
      mrtdHex: TDX_MRTD,
      rtmr0Hex: TDX_RTMR0,
      rtmr1Hex: TDX_RTMR1,
      rtmr2Hex: TDX_RTMR2,
      corruptQeAkBinding: true,
    });
    expect(
      verifyConfidentialAttestation({
        hardware: "intel-tdx",
        instanceId: INSTANCE_A,
        rawQuoteBase64: badAkBinding.toString("base64"),
        certChainPem: intelChain.chainPem,
        trustedHardwareRootCAsPem: [intelChain.rootCertPem],
        signedReferenceManifest: signedManifest,
        trustedReleasePublicKeysPem: [releasePublicPem],
        expectedNonce: challenge.nonce,
        expectedTeeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ valid: false, reason: "quote_signature_invalid" });

    const qeDebugQuote = buildSignedTdxDcapV4Quote({
      pckLeafPrivateKeyPem: intelChain.leafPrivateKeyPem,
      pckCertChainPem: intelChain.chainPem,
      reportData,
      mrtdHex: TDX_MRTD,
      rtmr0Hex: TDX_RTMR0,
      rtmr1Hex: TDX_RTMR1,
      rtmr2Hex: TDX_RTMR2,
      qeDebugEnabled: true,
    });
    expect(
      verifyConfidentialAttestation({
        hardware: "intel-tdx",
        instanceId: INSTANCE_A,
        rawQuoteBase64: qeDebugQuote.toString("base64"),
        certChainPem: intelChain.chainPem,
        trustedHardwareRootCAsPem: [intelChain.rootCertPem],
        signedReferenceManifest: signedManifest,
        trustedReleasePublicKeysPem: [releasePublicPem],
        expectedNonce: challenge.nonce,
        expectedTeeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ valid: false, reason: "debug_enabled" });

    const migratableTdx = buildSignedTdxDcapV4Quote({
      pckLeafPrivateKeyPem: intelChain.leafPrivateKeyPem,
      pckCertChainPem: intelChain.chainPem,
      reportData,
      mrtdHex: TDX_MRTD,
      rtmr0Hex: TDX_RTMR0,
      rtmr1Hex: TDX_RTMR1,
      rtmr2Hex: TDX_RTMR2,
      tdAttributesRaw: 1n << 29n,
    });
    expect(
      verifyConfidentialAttestation({
        hardware: "intel-tdx",
        instanceId: INSTANCE_A,
        rawQuoteBase64: migratableTdx.toString("base64"),
        certChainPem: intelChain.chainPem,
        trustedHardwareRootCAsPem: [intelChain.rootCertPem],
        signedReferenceManifest: signedManifest,
        trustedReleasePublicKeysPem: [releasePublicPem],
        expectedNonce: challenge.nonce,
        expectedTeeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ valid: false, reason: "policy_violation" });

    const trailingBytesTdx = buildSignedTdxDcapV4Quote({
      pckLeafPrivateKeyPem: intelChain.leafPrivateKeyPem,
      pckCertChainPem: intelChain.chainPem,
      reportData,
      mrtdHex: TDX_MRTD,
      rtmr0Hex: TDX_RTMR0,
      rtmr1Hex: TDX_RTMR1,
      rtmr2Hex: TDX_RTMR2,
      trailingGarbageBytes: 8,
    });
    expect(
      verifyConfidentialAttestation({
        hardware: "intel-tdx",
        instanceId: INSTANCE_A,
        rawQuoteBase64: trailingBytesTdx.toString("base64"),
        certChainPem: intelChain.chainPem,
        trustedHardwareRootCAsPem: [intelChain.rootCertPem],
        signedReferenceManifest: signedManifest,
        trustedReleasePublicKeysPem: [releasePublicPem],
        expectedNonce: challenge.nonce,
        expectedTeeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ valid: false, reason: "invalid_quote_format" });

    const backdooredKernelRtmr1 = buildSignedTdxDcapV4Quote({
      pckLeafPrivateKeyPem: intelChain.leafPrivateKeyPem,
      pckCertChainPem: intelChain.chainPem,
      reportData,
      mrtdHex: TDX_MRTD,
      rtmr0Hex: TDX_RTMR0,
      rtmr1Hex: "0".repeat(96),
      rtmr2Hex: TDX_RTMR2,
    });
    expect(
      verifyConfidentialAttestation({
        hardware: "intel-tdx",
        instanceId: INSTANCE_A,
        rawQuoteBase64: backdooredKernelRtmr1.toString("base64"),
        certChainPem: intelChain.chainPem,
        trustedHardwareRootCAsPem: [intelChain.rootCertPem],
        signedReferenceManifest: signedManifest,
        trustedReleasePublicKeysPem: [releasePublicPem],
        expectedNonce: challenge.nonce,
        expectedTeeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ valid: false, reason: "measurement_mismatch" });

    // Negative QE identity forgery tests (rogue SGX enclave MRSIGNER, wrong ISVPRODID, downgraded ISVSVN)
    const rogueQeMrSigner = buildSignedTdxDcapV4Quote({
      pckLeafPrivateKeyPem: intelChain.leafPrivateKeyPem,
      pckCertChainPem: intelChain.chainPem,
      reportData,
      mrtdHex: TDX_MRTD,
      rtmr0Hex: TDX_RTMR0,
      rtmr1Hex: TDX_RTMR1,
      rtmr2Hex: TDX_RTMR2,
      qeMrSignerHex: "9".repeat(64),
    });
    expect(
      verifyConfidentialAttestation({
        hardware: "intel-tdx",
        instanceId: INSTANCE_A,
        rawQuoteBase64: rogueQeMrSigner.toString("base64"),
        certChainPem: intelChain.chainPem,
        trustedHardwareRootCAsPem: [intelChain.rootCertPem],
        signedReferenceManifest: signedManifest,
        trustedReleasePublicKeysPem: [releasePublicPem],
        expectedNonce: challenge.nonce,
        expectedTeeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ valid: false, reason: "measurement_mismatch" });

    const rogueQeProdId = buildSignedTdxDcapV4Quote({
      pckLeafPrivateKeyPem: intelChain.leafPrivateKeyPem,
      pckCertChainPem: intelChain.chainPem,
      reportData,
      mrtdHex: TDX_MRTD,
      rtmr0Hex: TDX_RTMR0,
      rtmr1Hex: TDX_RTMR1,
      rtmr2Hex: TDX_RTMR2,
      qeIsvProdId: 1,
    });
    expect(
      verifyConfidentialAttestation({
        hardware: "intel-tdx",
        instanceId: INSTANCE_A,
        rawQuoteBase64: rogueQeProdId.toString("base64"),
        certChainPem: intelChain.chainPem,
        trustedHardwareRootCAsPem: [intelChain.rootCertPem],
        signedReferenceManifest: signedManifest,
        trustedReleasePublicKeysPem: [releasePublicPem],
        expectedNonce: challenge.nonce,
        expectedTeeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ valid: false, reason: "measurement_mismatch" });

    const higherSvnManifest = signReferenceMeasurementsManifest(
      {
        ...baseManifest,
        tdx: [{ ...baseManifest.tdx[0], minQeIsvSvn: 3 }],
      },
      releasePrivatePem,
    );
    const downgradedQeSvn = buildSignedTdxDcapV4Quote({
      pckLeafPrivateKeyPem: intelChain.leafPrivateKeyPem,
      pckCertChainPem: intelChain.chainPem,
      reportData,
      mrtdHex: TDX_MRTD,
      rtmr0Hex: TDX_RTMR0,
      rtmr1Hex: TDX_RTMR1,
      rtmr2Hex: TDX_RTMR2,
      qeIsvSvn: 2,
    });
    expect(
      verifyConfidentialAttestation({
        hardware: "intel-tdx",
        instanceId: INSTANCE_A,
        rawQuoteBase64: downgradedQeSvn.toString("base64"),
        certChainPem: intelChain.chainPem,
        trustedHardwareRootCAsPem: [intelChain.rootCertPem],
        signedReferenceManifest: higherSvnManifest,
        trustedReleasePublicKeysPem: [releasePublicPem],
        expectedNonce: challenge.nonce,
        expectedTeeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ valid: false, reason: "tcb_below_minimum" });

    // Manifest validation refuses TDX entries missing QE identity pinning or using non-QE3 ISVPRODID
    expect(() =>
      signReferenceMeasurementsManifest(
        {
          ...baseManifest,
          tdx: [{ ...baseManifest.tdx[0], expectedQeMrSignerHex: "" }],
        },
        releasePrivatePem,
      ),
    ).toThrow(/expectedQeMrSignerHex/);
    expect(() =>
      signReferenceMeasurementsManifest(
        {
          ...baseManifest,
          tdx: [{ ...baseManifest.tdx[0], expectedQeIsvProdId: 1 }],
        },
        releasePrivatePem,
      ),
    ).toThrow(/expectedQeIsvProdId/);
    expect(() =>
      signReferenceMeasurementsManifest(
        {
          ...baseManifest,
          tdx: [{ ...baseManifest.tdx[0], minQeIsvSvn: 0 }],
        },
        releasePrivatePem,
      ),
    ).toThrow(/minQeIsvSvn/);
  });

  it("refuses fail-closed on SEV-SNP DEBUG=1, MIGRATE_MA=1, launch_tcb downgrade, unknown hardware, cross-curve cert, swapped key, untrusted root, and tampered manifest without unwrapping DEK", async () => {
    const unwrapSpy = jest.fn(async () => generateLuks2Dek());
    const guestEphem = generateEphemeralX25519Keypair();
    const attackerEphem = generateEphemeralX25519Keypair();

    const broker = new KbsKeyBroker({
      signedReferenceManifest: signedManifest,
      trustedReleasePublicKeysPem: [releasePublicPem],
      trustedAmdRootCAsPem: [amdChain.rootCertPem],
      trustedIntelRootCAsPem: [intelChain.rootCertPem],
      dekUnwrapper: { unwrapInstanceDek: unwrapSpy },
    });

    // 1. Unknown runtime hardware value rejected cleanly
    const badHw = await broker.releaseKey({
      challengeId: "none",
      instanceId: INSTANCE_A,
      hardware: "unknown-tee" as ConfidentialHardware,
      rawQuoteBase64: "AAAA",
      certChainPem: amdChain.chainPem,
      teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
    });
    expect(badHw).toMatchObject({ ok: false, code: "unsupported_hardware" });

    // 2. SEV-SNP DEBUG=1 -> debug_enabled
    const ch1 = broker.issueChallenge(INSTANCE_A, "amd-sev-snp");
    const rd1 = computeConfidentialReportData({
      instanceId: INSTANCE_A,
      nonce: ch1.nonce,
      teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
    });
    expect(
      await broker.releaseKey({
        challengeId: ch1.challengeId,
        instanceId: INSTANCE_A,
        hardware: "amd-sev-snp",
        rawQuoteBase64: buildSignedSevSnpReport({
          leafPrivateKeyPem: amdChain.leafPrivateKeyPem,
          reportData: rd1,
          measurementHex: SEV_MEASUREMENT,
          policyRaw: (1n << 16n) | (1n << 17n) | (1n << 19n),
        }).toString("base64"),
        certChainPem: amdChain.chainPem,
        teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ ok: false, code: "debug_enabled" });

    // 3. SEV-SNP MIGRATE_MA=1 -> policy_violation
    const ch2 = broker.issueChallenge(INSTANCE_A, "amd-sev-snp");
    const rd2 = computeConfidentialReportData({
      instanceId: INSTANCE_A,
      nonce: ch2.nonce,
      teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
    });
    expect(
      await broker.releaseKey({
        challengeId: ch2.challengeId,
        instanceId: INSTANCE_A,
        hardware: "amd-sev-snp",
        rawQuoteBase64: buildSignedSevSnpReport({
          leafPrivateKeyPem: amdChain.leafPrivateKeyPem,
          reportData: rd2,
          measurementHex: SEV_MEASUREMENT,
          policyRaw: (1n << 16n) | (1n << 17n) | (1n << 18n),
        }).toString("base64"),
        certChainPem: amdChain.chainPem,
        teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ ok: false, code: "policy_violation" });

    // 4. SEV-SNP launch_tcb below minimum even though current_tcb is updated -> tcb_below_minimum
    const ch3 = broker.issueChallenge(INSTANCE_A, "amd-sev-snp");
    const rd3 = computeConfidentialReportData({
      instanceId: INSTANCE_A,
      nonce: ch3.nonce,
      teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
    });
    expect(
      await broker.releaseKey({
        challengeId: ch3.challengeId,
        instanceId: INSTANCE_A,
        hardware: "amd-sev-snp",
        rawQuoteBase64: buildSignedSevSnpReport({
          leafPrivateKeyPem: amdChain.leafPrivateKeyPem,
          reportData: rd3,
          measurementHex: SEV_MEASUREMENT,
          launchTcb: { bootLoader: 3, tee: 0, snp: 14, microcode: 90 },
        }).toString("base64"),
        certChainPem: amdChain.chainPem,
        teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ ok: false, code: "tcb_below_minimum" });

    // 5. MITM swaps teeEphemPubDerBase64 -> report_data_mismatch
    const ch4 = broker.issueChallenge(INSTANCE_A, "amd-sev-snp");
    const rd4 = computeConfidentialReportData({
      instanceId: INSTANCE_A,
      nonce: ch4.nonce,
      teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
    });
    const validReport4 = buildSignedSevSnpReport({
      leafPrivateKeyPem: amdChain.leafPrivateKeyPem,
      reportData: rd4,
      measurementHex: SEV_MEASUREMENT,
    });
    expect(
      await broker.releaseKey({
        challengeId: ch4.challengeId,
        instanceId: INSTANCE_A,
        hardware: "amd-sev-snp",
        rawQuoteBase64: validReport4.toString("base64"),
        certChainPem: amdChain.chainPem,
        teeEphemPubDerBase64: attackerEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ ok: false, code: "report_data_mismatch" });

    // 6. Untrusted root cert chain -> cert_chain_invalid
    const ch5 = broker.issueChallenge(INSTANCE_A, "amd-sev-snp");
    const rd5 = computeConfidentialReportData({
      instanceId: INSTANCE_A,
      nonce: ch5.nonce,
      teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
    });
    expect(
      await broker.releaseKey({
        challengeId: ch5.challengeId,
        instanceId: INSTANCE_A,
        hardware: "amd-sev-snp",
        rawQuoteBase64: buildSignedSevSnpReport({
          leafPrivateKeyPem: rogueChain.leafPrivateKeyPem,
          reportData: rd5,
          measurementHex: SEV_MEASUREMENT,
        }).toString("base64"),
        certChainPem: rogueChain.chainPem,
        teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ ok: false, code: "cert_chain_invalid" });

    // 7. Cross-curve cert (P-256 Intel chain passed to P-384 AMD SEV-SNP) -> cert_chain_invalid
    expect(
      verifyConfidentialAttestation({
        hardware: "amd-sev-snp",
        instanceId: INSTANCE_A,
        rawQuoteBase64: validReport4.toString("base64"),
        certChainPem: intelChain.chainPem,
        trustedHardwareRootCAsPem: [intelChain.rootCertPem],
        signedReferenceManifest: signedManifest,
        trustedReleasePublicKeysPem: [releasePublicPem],
        expectedNonce: ch4.nonce,
        expectedTeeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ valid: false, reason: "cert_chain_invalid" });

    // 8. Non-zero VMPL -> invalid_vmpl
    const ch6 = broker.issueChallenge(INSTANCE_A, "amd-sev-snp");
    const rd6 = computeConfidentialReportData({
      instanceId: INSTANCE_A,
      nonce: ch6.nonce,
      teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
    });
    expect(
      await broker.releaseKey({
        challengeId: ch6.challengeId,
        instanceId: INSTANCE_A,
        hardware: "amd-sev-snp",
        rawQuoteBase64: buildSignedSevSnpReport({
          leafPrivateKeyPem: amdChain.leafPrivateKeyPem,
          reportData: rd6,
          measurementHex: SEV_MEASUREMENT,
          vmpl: 1,
        }).toString("base64"),
        certChainPem: amdChain.chainPem,
        teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ ok: false, code: "invalid_vmpl" });

    // 9. Server-side ownerAuthPubkeyHash pinning: guest omits owner hash -> report_data_mismatch
    const ch7 = broker.issueChallenge(INSTANCE_A, "amd-sev-snp", {
      expectedOwnerAuthPubkeyHash: OWNER_HASH,
    });
    const rdNoOwner = computeConfidentialReportData({
      instanceId: INSTANCE_A,
      nonce: ch7.nonce,
      teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      ownerAuthPubkeyHash: null,
    });
    expect(
      await broker.releaseKey({
        challengeId: ch7.challengeId,
        instanceId: INSTANCE_A,
        hardware: "amd-sev-snp",
        rawQuoteBase64: buildSignedSevSnpReport({
          leafPrivateKeyPem: amdChain.leafPrivateKeyPem,
          reportData: rdNoOwner,
          measurementHex: SEV_MEASUREMENT,
        }).toString("base64"),
        certChainPem: amdChain.chainPem,
        teeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ ok: false, code: "report_data_mismatch" });

    // 10. Tampered Reference Measurements manifest -> manifest_signature_invalid
    const tamperedManifest = {
      ...signedManifest,
      manifest: { ...signedManifest.manifest, releaseId: "hivra-cvm-tampered" },
    };
    expect(
      verifyConfidentialAttestation({
        hardware: "amd-sev-snp",
        instanceId: INSTANCE_A,
        rawQuoteBase64: validReport4.toString("base64"),
        certChainPem: amdChain.chainPem,
        trustedHardwareRootCAsPem: [amdChain.rootCertPem],
        signedReferenceManifest: tamperedManifest,
        trustedReleasePublicKeysPem: [releasePublicPem],
        expectedNonce: ch4.nonce,
        expectedTeeEphemPubDerBase64: guestEphem.publicKeyDerBase64,
      }),
    ).toMatchObject({ valid: false, reason: "manifest_signature_invalid" });

    expect(unwrapSpy).not.toHaveBeenCalled();
  });

  it("enforces strict public/UI honesty separating Tier 1 from Tier 2 guarantees", () => {
    const legacy = describeEncryptionTierGuarantees("legacy-unencrypted");
    expect(legacy.diskEncryptedAtRest).toBe(false);
    expect(legacy.hardwareMemoryEncryption).toBe(false);
    expect(legacy.protectsAgainstHostRootRamInspection).toBe(false);
    expect(legacy.summary).not.toContain("—");

    const tier1 = describeEncryptionTierGuarantees("standard-encrypted");
    expect(tier1.diskEncryptedAtRest).toBe(true);
    expect(tier1.zeroStandingOperatorAccess).toBe(true);
    expect(tier1.hardwareMemoryEncryption).toBe(false);
    expect(tier1.protectsAgainstHostRootRamInspection).toBe(false);
    expect(tier1.summary).not.toContain("—");

    const tier2Pending = describeEncryptionTierGuarantees("confidential-sev-snp", {
      hardwareAttestationVerified: false,
    });
    expect(tier2Pending.hardwareMemoryEncryption).toBe(false);
    expect(tier2Pending.protectsAgainstHostRootRamInspection).toBe(false);

    const tier2Attested = describeEncryptionTierGuarantees("confidential-tdx", {
      hardwareAttestationVerified: true,
    });
    expect(tier2Attested.diskEncryptedAtRest).toBe(true);
    expect(tier2Attested.zeroStandingOperatorAccess).toBe(true);
    expect(tier2Attested.hardwareMemoryEncryption).toBe(true);
    expect(tier2Attested.hardwareAttestationVerified).toBe(true);
    expect(tier2Attested.protectsAgainstHostRootRamInspection).toBe(true);
    expect(tier2Attested.summary).not.toContain("—");
  });

  it("verifies signed Reference Measurements manifests produced by build-confidential-image.sh", () => {
    const repoRoot = path.resolve(__dirname, "../../../../..");
    const buildScriptPath = path.join(repoRoot, "dashboard/provisioner/confidential/build-confidential-image.sh");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-cvm-cross-"));
    try {
      const rootfs = path.join(tmpDir, "rootfs");
      fs.mkdirSync(path.join(rootfs, "usr/local/lib/hivra"), { recursive: true });
      const kconf = path.join(tmpDir, "kconf");
      fs.writeFileSync(
        kconf,
        "CONFIG_AMD_MEM_ENCRYPT=y\nCONFIG_SEV_GUEST=y\nCONFIG_INTEL_TDX_GUEST=y\nCONFIG_DM_VERITY=y\n",
      );
      const ovmf = path.join(tmpDir, "ovmf");
      const kernel = path.join(tmpDir, "kernel");
      const initrd = path.join(tmpDir, "initrd");
      const accessd = path.join(tmpDir, "accessd");
      const keyFile = path.join(tmpDir, "release.pem");
      const outManifest = path.join(tmpDir, "manifest.json");
      fs.writeFileSync(ovmf, "ovmf");
      fs.writeFileSync(kernel, "kernel");
      fs.writeFileSync(initrd, "initrd");
      fs.writeFileSync(accessd, "accessd");
      fs.writeFileSync(path.join(rootfs, "usr/local/lib/hivra/hivra-accessd.mjs"), "accessd");
      fs.writeFileSync(keyFile, releasePrivatePem);

      execFileSync("bash", [
        buildScriptPath,
        "--release-id",
        "hivra-cvm-cross-2026.12.29",
        "--published-at",
        "2026-12-20T00:00:00Z",
        "--expires-at",
        "2030-01-01T00:00:00Z",
        "--kernel-version",
        "6.8.12-hivra-cvm",
        "--kernel-config",
        kconf,
        "--ovmf",
        ovmf,
        "--kernel",
        kernel,
        "--initrd",
        initrd,
        "--rootfs-dir",
        rootfs,
        "--accessd",
        accessd,
        "--dm-verity-root-hash",
        "4".repeat(64),
        "--sev-snp-launch-digest",
        SEV_MEASUREMENT,
        "--tdx-mrtd",
        TDX_MRTD,
        "--tdx-rtmr1",
        TDX_RTMR1,
        "--tdx-rtmr2",
        TDX_RTMR2,
        "--tdx-qe-mrsigner",
        QE_MRSIGNER,
        "--tdx-qe-isv-prod-id",
        "2",
        "--tdx-min-qe-isv-svn",
        "1",
        "--release-signing-key",
        keyFile,
        "--output-manifest",
        outManifest,
      ]);

      const builtSigned = JSON.parse(fs.readFileSync(outManifest, "utf8"));
      const verifyBuilt = verifySignedReferenceMeasurementsManifest(builtSigned, [releasePublicPem]);
      expect(verifyBuilt.valid).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
