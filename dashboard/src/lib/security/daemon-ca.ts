import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const OPENSSL_TIMEOUT_MS = 10_000;

export interface DaemonCaKeypair {
  caCertPem: string;
  caKeyPem: string;
}

export interface SignedDaemonClientCert {
  certPem: string;
  serialHex: string;
  fingerprintSha256: string;
  notBefore: string;
  notAfter: string;
}

const CA_OPENSSL_CONFIG = [
  "[req]",
  "distinguished_name = dn",
  "x509_extensions = v3_ca",
  "prompt = no",
  "[dn]",
  "CN = __CN__",
  "[v3_ca]",
  "basicConstraints = critical,CA:TRUE",
  "keyUsage = critical,keyCertSign,cRLSign",
  "subjectKeyIdentifier = hash",
  "",
].join("\n");

const CLIENT_EXT_CONFIG = [
  "basicConstraints = critical,CA:FALSE",
  "keyUsage = critical,digitalSignature",
  "extendedKeyUsage = clientAuth",
  "",
].join("\n");

function sanitizeCommonName(raw?: string): string {
  const cleaned = String(raw ?? "Hivra Daemon CA").replace(/[^A-Za-z0-9 ._:-]/g, "").trim().slice(0, 64);
  return cleaned || "Hivra Daemon CA";
}

function generatePositiveSerialHex(): string {
  const buf = randomBytes(16);
  buf[0] = (buf[0] & 0x7f) || 1;
  return buf.toString("hex");
}

function parseSignedCert(certPem: string): SignedDaemonClientCert {
  const parsed = new X509Certificate(certPem);
  const fingerprintSha256 = createHash("sha256").update(parsed.raw).digest("hex");
  return {
    certPem,
    serialHex: parsed.serialNumber.toLowerCase(),
    fingerprintSha256,
    notBefore: new Date(parsed.validFrom).toISOString(),
    notAfter: new Date(parsed.validTo).toISOString(),
  };
}

export function initDaemonCa(options: { commonName?: string; days?: number } = {}): DaemonCaKeypair {
  const cn = sanitizeCommonName(options.commonName);
  const rawDays = typeof options.days === "number" && Number.isFinite(options.days) ? Math.trunc(options.days) : 1825;
  const days = Math.max(30, Math.min(3650, rawDays));
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-ca-init-"));
  try {
    const keyPath = path.join(dir, "ca.key");
    const certPath = path.join(dir, "ca.crt");
    const cfgPath = path.join(dir, "ca.cnf");
    writeFileSync(cfgPath, CA_OPENSSL_CONFIG.replace("__CN__", cn), { mode: 0o600 });
    execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", keyPath], {
      stdio: "pipe",
      timeout: OPENSSL_TIMEOUT_MS,
    });
    chmodSync(keyPath, 0o600);
    execFileSync(
      "openssl",
      ["req", "-x509", "-new", "-key", keyPath, "-sha256", "-days", String(days), "-config", cfgPath, "-extensions", "v3_ca", "-out", certPath],
      { stdio: "pipe", timeout: OPENSSL_TIMEOUT_MS },
    );
    return {
      caCertPem: readFileSync(certPath, "utf8"),
      caKeyPem: readFileSync(keyPath, "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function initDaemonCaAsync(options: { commonName?: string; days?: number } = {}): Promise<DaemonCaKeypair> {
  const cn = sanitizeCommonName(options.commonName);
  const rawDays = typeof options.days === "number" && Number.isFinite(options.days) ? Math.trunc(options.days) : 1825;
  const days = Math.max(30, Math.min(3650, rawDays));
  const dir = await mkdtemp(path.join(os.tmpdir(), "hivra-ca-init-"));
  try {
    const keyPath = path.join(dir, "ca.key");
    const certPath = path.join(dir, "ca.crt");
    const cfgPath = path.join(dir, "ca.cnf");
    await writeFile(cfgPath, CA_OPENSSL_CONFIG.replace("__CN__", cn), { mode: 0o600 });
    await execFileAsync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", keyPath], {
      timeout: OPENSSL_TIMEOUT_MS,
    });
    await chmod(keyPath, 0o600);
    await execFileAsync(
      "openssl",
      ["req", "-x509", "-new", "-key", keyPath, "-sha256", "-days", String(days), "-config", cfgPath, "-extensions", "v3_ca", "-out", certPath],
      { timeout: OPENSSL_TIMEOUT_MS },
    );
    const [caCertPem, caKeyPem] = await Promise.all([readFile(certPath, "utf8"), readFile(keyPath, "utf8")]);
    return { caCertPem, caKeyPem };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function validateCsrPublicKeyStrength(pubkeyPem: string): void {
  const { createPublicKey } = require("node:crypto") as typeof import("node:crypto");
  const keyObj = createPublicKey(pubkeyPem);
  const type = keyObj.asymmetricKeyType;
  if (type === "rsa") {
    const bits = keyObj.asymmetricKeyDetails?.modulusLength ?? 0;
    if (bits < 2048) {
      throw new Error(`Refusing weak RSA CSR key (${bits} bits; minimum 2048).`);
    }
    return;
  }
  if (type === "ec") {
    const curve = keyObj.asymmetricKeyDetails?.namedCurve ?? "";
    if (!["prime256v1", "secp384r1", "secp521r1"].includes(curve)) {
      throw new Error(`Refusing unsupported EC CSR curve: ${curve || "unknown"}.`);
    }
    return;
  }
  if (type === "ed25519") return;
  throw new Error(`Refusing unsupported CSR key type: ${type || "unknown"}.`);
}

export function signDaemonCsr(params: {
  caCertPem: string;
  caKeyPem: string;
  csrPem: string;
  days?: number;
  subjectCn?: string;
}): SignedDaemonClientCert {
  if (!params.csrPem.includes("BEGIN CERTIFICATE REQUEST") || params.csrPem.length > 32_768) {
    throw new Error("Invalid PEM certificate signing request.");
  }
  const rawDays = typeof params.days === "number" && Number.isFinite(params.days) ? Math.trunc(params.days) : 30;
  const days = Math.max(1, Math.min(90, rawDays));
  const serialHex = generatePositiveSerialHex();
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-ca-sign-"));
  try {
    const caCertPath = path.join(dir, "ca.crt");
    const caKeyPath = path.join(dir, "ca.key");
    const csrPath = path.join(dir, "client.csr");
    const extPath = path.join(dir, "ext.cnf");
    const outPath = path.join(dir, "client.crt");

    writeFileSync(caCertPath, params.caCertPem, { mode: 0o600 });
    writeFileSync(caKeyPath, params.caKeyPem, { mode: 0o600 });
    writeFileSync(csrPath, params.csrPem, { mode: 0o600 });
    writeFileSync(extPath, CLIENT_EXT_CONFIG, { mode: 0o600 });

    execFileSync("openssl", ["req", "-in", csrPath, "-verify", "-noout"], {
      stdio: "pipe",
      timeout: OPENSSL_TIMEOUT_MS,
    });
    const pubkeyPem = execFileSync("openssl", ["req", "-in", csrPath, "-pubkey", "-noout"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: OPENSSL_TIMEOUT_MS,
    });
    validateCsrPublicKeyStrength(pubkeyPem);
    const subjArgs = params.subjectCn ? ["-subj", `/CN=${sanitizeCommonName(params.subjectCn)}`] : [];
    execFileSync(
      "openssl",
      [
        "x509", "-req", "-in", csrPath, "-CA", caCertPath, "-CAkey", caKeyPath,
        "-set_serial", `0x${serialHex}`, "-days", String(days), "-sha256",
        ...subjArgs,
        "-extfile", extPath, "-out", outPath,
      ],
      { stdio: "pipe", timeout: OPENSSL_TIMEOUT_MS },
    );

    return parseSignedCert(readFileSync(outPath, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function signDaemonCsrAsync(params: {
  caCertPem: string;
  caKeyPem: string;
  csrPem: string;
  days?: number;
  subjectCn?: string;
}): Promise<SignedDaemonClientCert> {
  if (!params.csrPem.includes("BEGIN CERTIFICATE REQUEST") || params.csrPem.length > 32_768) {
    throw new Error("Invalid PEM certificate signing request.");
  }
  const rawDays = typeof params.days === "number" && Number.isFinite(params.days) ? Math.trunc(params.days) : 30;
  const days = Math.max(1, Math.min(90, rawDays));
  const serialHex = generatePositiveSerialHex();
  const dir = await mkdtemp(path.join(os.tmpdir(), "hivra-ca-sign-"));
  try {
    const caCertPath = path.join(dir, "ca.crt");
    const caKeyPath = path.join(dir, "ca.key");
    const csrPath = path.join(dir, "client.csr");
    const extPath = path.join(dir, "ext.cnf");
    const outPath = path.join(dir, "client.crt");

    await Promise.all([
      writeFile(caCertPath, params.caCertPem, { mode: 0o600 }),
      writeFile(caKeyPath, params.caKeyPem, { mode: 0o600 }),
      writeFile(csrPath, params.csrPem, { mode: 0o600 }),
      writeFile(extPath, CLIENT_EXT_CONFIG, { mode: 0o600 }),
    ]);

    await execFileAsync("openssl", ["req", "-in", csrPath, "-verify", "-noout"], {
      timeout: OPENSSL_TIMEOUT_MS,
    });
    const { stdout: pubkeyPem } = await execFileAsync("openssl", ["req", "-in", csrPath, "-pubkey", "-noout"], {
      timeout: OPENSSL_TIMEOUT_MS,
    });
    validateCsrPublicKeyStrength(String(pubkeyPem));
    const subjArgs = params.subjectCn ? ["-subj", `/CN=${sanitizeCommonName(params.subjectCn)}`] : [];
    await execFileAsync(
      "openssl",
      [
        "x509", "-req", "-in", csrPath, "-CA", caCertPath, "-CAkey", caKeyPath,
        "-set_serial", `0x${serialHex}`, "-days", String(days), "-sha256",
        ...subjArgs,
        "-extfile", extPath, "-out", outPath,
      ],
      { timeout: OPENSSL_TIMEOUT_MS },
    );

    return parseSignedCert(await readFile(outPath, "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function isCertificateActive(
  cert: { notBefore: string; notAfter: string; revokedAt?: string | null },
  nowMs = Date.now(),
): boolean {
  if (cert.revokedAt) return false;
  const start = Date.parse(cert.notBefore);
  const end = Date.parse(cert.notAfter);
  return Number.isFinite(start) && Number.isFinite(end) && nowMs >= start && nowMs <= end;
}
