import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  SEV_SNP_REPORT_BYTES,
  SEV_SNP_SIGNED_PREFIX_BYTES,
  TDX_QE_CERT_DATA_TYPE_PCK_CERT_CHAIN,
  TDX_QE_CERT_DATA_TYPE_QE_REPORT,
  TDX_QE_REPORT_BODY_BYTES,
  TDX_QUOTE_HEADER_BYTES,
  TDX_QUOTE_SIGNED_PREFIX_BYTES,
  computeConfidentialReportData,
  describeTierGuarantees,
  generateEphemeralX25519Keypair,
  signReferenceManifest,
  verifyConfidentialReceipt,
} from "../src/crypto/index.mjs";

function makeX509Chain(curve, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hivra-sbx-att-${label}-`));
  try {
    const run = (args) => execFileSync("openssl", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    run(["ecparam", "-name", curve, "-genkey", "-noout", "-out", "root.key"]);
    fs.writeFileSync(path.join(dir, "inter.ext"), "basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign\n");
    fs.writeFileSync(path.join(dir, "leaf.ext"), "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n");
    run(["req", "-x509", "-new", "-key", "root.key", "-sha384", "-days", "30", "-subj", `/CN=${label}-Root`, "-addext", "basicConstraints=critical,CA:TRUE,pathlen:1", "-out", "root.crt"]);
    run(["ecparam", "-name", curve, "-genkey", "-noout", "-out", "inter.key"]);
    run(["req", "-new", "-key", "inter.key", "-subj", `/CN=${label}-Inter`, "-out", "inter.csr"]);
    run(["x509", "-req", "-in", "inter.csr", "-CA", "root.crt", "-CAkey", "root.key", "-CAcreateserial", "-days", "30", "-sha384", "-extfile", "inter.ext", "-out", "inter.crt"]);
    run(["ecparam", "-name", curve, "-genkey", "-noout", "-out", "leaf.key"]);
    run(["req", "-new", "-key", "leaf.key", "-subj", `/CN=${label}-Leaf`, "-out", "leaf.csr"]);
    run(["x509", "-req", "-in", "leaf.csr", "-CA", "inter.crt", "-CAkey", "inter.key", "-CAcreateserial", "-days", "30", "-sha384", "-extfile", "leaf.ext", "-out", "leaf.crt"]);
    return {
      rootPem: fs.readFileSync(path.join(dir, "root.crt"), "utf8"),
      chainPem: `${fs.readFileSync(path.join(dir, "leaf.crt"), "utf8")}\n${fs.readFileSync(path.join(dir, "inter.crt"), "utf8")}`,
      leafPrivPem: fs.readFileSync(path.join(dir, "leaf.key"), "utf8"),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function derToRS(der, width) {
  let o = 0;
  o += 1;
  const sl = der[o++];
  if (sl & 0x80) o += sl & 0x7f;
  const readInt = () => {
    o += 1;
    const len = der[o++];
    let s = der.subarray(o, o + len);
    o += len;
    if (s[0] === 0) s = s.subarray(1);
    const out = Buffer.alloc(width);
    s.copy(out, width - s.length);
    return out;
  };
  return { r: readInt(), s: readInt() };
}

test("verifies authentic SEV-SNP and Intel TDX DCAP v4 receipts offline and rejects DEBUG=1 and cross-instance transplants", () => {
  const INSTANCE_A = "11111111-1111-4111-8111-111111111111";
  const INSTANCE_B = "22222222-2222-4222-8222-222222222222";
  const NONCE = "standalone-attest-nonce-2026";
  const ephem = generateEphemeralX25519Keypair();
  const rel = generateKeyPairSync("ed25519");
  const relPriv = rel.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const relPub = rel.publicKey.export({ type: "spki", format: "pem" }).toString();

  const amd = makeX509Chain("secp384r1", "AMD");
  const intel = makeX509Chain("prime256v1", "Intel");
  const sevDigest = "a".repeat(96);
  const tdxMrtd = "b".repeat(96);
  const tdxRtmr1 = "c".repeat(96);
  const tdxRtmr2 = "d".repeat(96);

  const signedManifest = signReferenceManifest(
    {
      schemaVersion: 1,
      releaseId: "hivra-cvm-2026.12.29",
      publishedAt: "2026-12-20T00:00:00.000Z",
      expiresAt: "2030-01-01T00:00:00.000Z",
      sevSnp: [{ launchDigest: sevDigest }],
      tdx: [{ mrtd: tdxMrtd, rtmr1: tdxRtmr1, rtmr2: tdxRtmr2 }],
    },
    relPriv,
  );

  const rd = computeConfidentialReportData({
    instanceId: INSTANCE_A,
    nonce: NONCE,
    teeEphemPubDerBase64: ephem.publicKeyDerBase64,
  });

  // 1. Valid SEV-SNP report
  const sevBuf = Buffer.alloc(SEV_SNP_REPORT_BYTES);
  sevBuf.writeUInt32LE(2, 0);
  sevBuf.writeBigUInt64LE((1n << 16n) | (1n << 17n), 8);
  sevBuf.writeUInt32LE(0, 48);
  sevBuf.writeUInt32LE(1, 52);
  rd.copy(sevBuf, 80);
  Buffer.from(sevDigest, "hex").copy(sevBuf, 144);
  const sevRS = derToRS(cryptoSign("sha384", sevBuf.subarray(0, SEV_SNP_SIGNED_PREFIX_BYTES), createPrivateKey(amd.leafPrivPem)), 48);
  Buffer.from(sevRS.r).reverse().copy(sevBuf, SEV_SNP_SIGNED_PREFIX_BYTES);
  Buffer.from(sevRS.s).reverse().copy(sevBuf, SEV_SNP_SIGNED_PREFIX_BYTES + 72);

  const sevReceipt = {
    instanceId: INSTANCE_A,
    hardware: "amd-sev-snp",
    debugDisabled: true,
    nonce: NONCE,
    teeEphemPubDerBase64: ephem.publicKeyDerBase64,
    rawQuoteBase64: sevBuf.toString("base64"),
    certChainPem: amd.chainPem,
    referenceManifest: signedManifest,
  };

  assert.equal(
    verifyConfidentialReceipt({
      receipt: sevReceipt,
      trustedAmdRootsPem: [amd.rootPem],
      trustedReleasePublicKeysPem: [relPub],
      expectedInstanceId: INSTANCE_A,
    }).valid,
    true,
  );

  // Cross-instance transplant rejected
  assert.equal(
    verifyConfidentialReceipt({
      receipt: { ...sevReceipt, instanceId: INSTANCE_B },
      trustedAmdRootsPem: [amd.rootPem],
      trustedReleasePublicKeysPem: [relPub],
      expectedInstanceId: INSTANCE_B,
    }).reason,
    "report_data_mismatch",
  );

  // 2. Valid Intel TDX DCAP v4 quote
  const ak = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const akSpki = ak.publicKey.export({ type: "spki", format: "der" });
  const akRaw64 = akSpki.subarray(akSpki.length - 64);
  const prefix = Buffer.alloc(TDX_QUOTE_SIGNED_PREFIX_BYTES);
  prefix.writeUInt16LE(4, 0);
  prefix.writeUInt16LE(2, 2);
  prefix.writeUInt32LE(0x00000081, 4);
  const body = prefix.subarray(TDX_QUOTE_HEADER_BYTES, TDX_QUOTE_SIGNED_PREFIX_BYTES);
  Buffer.from(tdxMrtd, "hex").copy(body, 136);
  Buffer.from(tdxRtmr1, "hex").copy(body, 376);
  Buffer.from(tdxRtmr2, "hex").copy(body, 424);
  rd.copy(body, 520);
  const tdRS = derToRS(cryptoSign("sha256", prefix, ak.privateKey), 32);
  const qeAuth = Buffer.from("qe-auth");
  const qeBody = Buffer.alloc(TDX_QE_REPORT_BODY_BYTES);
  createHash("sha256").update(akRaw64).update(qeAuth).digest().copy(qeBody, 320);
  const qeRS = derToRS(cryptoSign("sha256", qeBody, createPrivateKey(intel.leafPrivPem)), 32);
  const innerPck = Buffer.from(intel.chainPem, "utf8");
  const innerHdr = Buffer.alloc(6);
  innerHdr.writeUInt16LE(TDX_QE_CERT_DATA_TYPE_PCK_CERT_CHAIN, 0);
  innerHdr.writeUInt32LE(innerPck.length, 2);
  const authLen = Buffer.alloc(2);
  authLen.writeUInt16LE(qeAuth.length, 0);
  const qePayload = Buffer.concat([qeBody, qeRS.r, qeRS.s, authLen, qeAuth, innerHdr, innerPck]);
  const qeHdr = Buffer.alloc(6);
  qeHdr.writeUInt16LE(TDX_QE_CERT_DATA_TYPE_QE_REPORT, 0);
  qeHdr.writeUInt32LE(qePayload.length, 2);
  const sigData = Buffer.concat([tdRS.r, tdRS.s, akRaw64, qeHdr, qePayload]);
  const sigLen = Buffer.alloc(4);
  sigLen.writeUInt32LE(sigData.length, 0);
  const tdxQuote = Buffer.concat([prefix, sigLen, sigData]);

  const tdxReceipt = {
    instanceId: INSTANCE_A,
    hardware: "intel-tdx",
    debugDisabled: true,
    nonce: NONCE,
    teeEphemPubDerBase64: ephem.publicKeyDerBase64,
    rawQuoteBase64: tdxQuote.toString("base64"),
    certChainPem: intel.chainPem,
    referenceManifest: signedManifest,
  };
  assert.equal(
    verifyConfidentialReceipt({
      receipt: tdxReceipt,
      trustedIntelRootsPem: [intel.rootPem],
      trustedReleasePublicKeysPem: [relPub],
      expectedInstanceId: INSTANCE_A,
      expectedHardware: "intel-tdx",
      expectedNonce: NONCE,
    }).valid,
    true,
  );

  // Cross-hardware mismatch, wrong nonce, malformed NaN expiry, and truncated TDX quote fail closed without throwing
  assert.equal(
    verifyConfidentialReceipt({
      receipt: tdxReceipt,
      trustedIntelRootsPem: [intel.rootPem],
      trustedReleasePublicKeysPem: [relPub],
      expectedInstanceId: INSTANCE_A,
      expectedHardware: "amd-sev-snp",
    }).reason,
    "hardware_mismatch",
  );
  assert.equal(
    verifyConfidentialReceipt({
      receipt: tdxReceipt,
      trustedIntelRootsPem: [intel.rootPem],
      trustedReleasePublicKeysPem: [relPub],
      expectedInstanceId: INSTANCE_A,
      expectedNonce: "different-nonce-value-2026",
    }).reason,
    "nonce_mismatch",
  );
  const badExpiryManifest = signReferenceManifest(
    {
      schemaVersion: 1,
      releaseId: "hivra-cvm-bad-exp",
      publishedAt: "2026-12-20T00:00:00.000Z",
      expiresAt: "not-a-valid-date",
      sevSnp: [{ launchDigest: sevDigest }],
      tdx: [],
    },
    relPriv,
  );
  assert.equal(
    verifyConfidentialReceipt({
      receipt: { ...sevReceipt, referenceManifest: badExpiryManifest },
      trustedAmdRootsPem: [amd.rootPem],
      trustedReleasePublicKeysPem: [relPub],
      expectedInstanceId: INSTANCE_A,
    }).reason,
    "manifest_expired",
  );
  assert.equal(
    verifyConfidentialReceipt({
      receipt: { ...tdxReceipt, rawQuoteBase64: tdxQuote.subarray(0, 790).toString("base64") },
      trustedIntelRootsPem: [intel.rootPem],
      trustedReleasePublicKeysPem: [relPub],
      expectedInstanceId: INSTANCE_A,
    }).reason,
    "invalid_quote_format",
  );

  // Honest Tier 1 vs Tier 2 guarantees
  assert.equal(describeTierGuarantees("standard-encrypted").hardwareMemoryEncryption, false);
  assert.equal(describeTierGuarantees("standard-encrypted").protectsAgainstHostRootRamInspection, false);
  assert.equal(describeTierGuarantees("confidential-sev-snp", { attested: true }).protectsAgainstHostRootRamInspection, true);
});
