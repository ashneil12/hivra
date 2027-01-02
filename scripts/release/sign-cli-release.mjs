#!/usr/bin/env node
/**
 * Produces and verifies atomic `release.signed` manifests for @hivra/cli
 * releases using ECDSA P-256 (prime256v1) + SHA-256 via `openssl dgst`.
 *
 * Format (LF-only, no duplicate/unknown keys):
 *   Line 1: hivra release v1
 *   Line 2: sig=<single-line base64 ECDSA P-256 SHA-256 DER signature>
 *   Lines 3..N (canonical sorted key=value):
 *     cli_sha256=<64-hex>
 *     cli_url=https://github.com/hivra-cloud/hivra/releases/download/hivra-cli-v<ver>/hivra-cli-<ver>.tgz
 *     format=hivra-release-v1
 *     kid=<key-id>
 *     published_at=<iso8601>
 *     version=<major.minor.patch>
 *
 * Signed bytes: Line 1 + "\n" + Lines 3..N + "\n" (header + payload together).
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RELEASE_HEADER = "hivra release v1";
export const RELEASE_FORMAT = "hivra-release-v1";
export const DEFAULT_REPO_URL = "https://github.com/hivra-cloud/hivra";

const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const KID_RE = /^[A-Za-z0-9._-]+$/;
const ISO8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]{16,512}={0,2}$/;
const REQUIRED_FIELDS = Object.freeze([
  "cli_sha256",
  "cli_url",
  "format",
  "kid",
  "published_at",
  "version",
]);

export function sha256File(filePath) {
  const hash = createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

export function buildExpectedCliUrl(version, repoUrl = DEFAULT_REPO_URL) {
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid semantic version: ${version}`);
  }
  let normalizedRepo = repoUrl;
  while (normalizedRepo.endsWith("/")) {
    normalizedRepo = normalizedRepo.slice(0, -1);
  }
  return `${normalizedRepo}/releases/download/hivra-cli-v${version}/hivra-cli-${version}.tgz`;
}

function assertP256Key(keyPath, isPublic) {
  const args = isPublic
    ? ["pkey", "-pubin", "-in", keyPath, "-text", "-noout"]
    : ["pkey", "-in", keyPath, "-text", "-noout"];
  const text = execFileSync("openssl", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (!/prime256v1|P-256/i.test(text)) {
    throw new Error(`Expected ECDSA P-256 (prime256v1) key at ${keyPath}`);
  }
}

export function buildSignedBody({
  version,
  cliUrl,
  cliSha256,
  kid,
  publishedAt,
  repoUrl = DEFAULT_REPO_URL,
}) {
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid version: ${version}`);
  }
  if (!SHA256_RE.test(cliSha256)) {
    throw new Error(`Invalid cli_sha256: ${cliSha256}`);
  }
  if (!KID_RE.test(kid)) {
    throw new Error(`Invalid kid: ${kid}`);
  }
  if (!ISO8601_RE.test(publishedAt)) {
    throw new Error(`Invalid published_at ISO-8601 UTC timestamp: ${publishedAt}`);
  }
  const expectedUrl = buildExpectedCliUrl(version, repoUrl);
  const resolvedUrl = cliUrl ?? expectedUrl;
  if (resolvedUrl !== expectedUrl) {
    throw new Error(`cli_url mismatch: got ${resolvedUrl}, expected ${expectedUrl}`);
  }

  const fields = [
    ["cli_sha256", cliSha256],
    ["cli_url", resolvedUrl],
    ["format", RELEASE_FORMAT],
    ["kid", kid],
    ["published_at", publishedAt],
    ["version", version],
  ];
  const payloadLines = fields.map(([k, v]) => `${k}=${v}`);
  return `${RELEASE_HEADER}\n${payloadLines.join("\n")}\n`;
}

export function signReleaseManifest({
  version,
  cliSha256,
  kid,
  privateKeyPath,
  publicKeyPath,
  cliUrl,
  publishedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  repoUrl = DEFAULT_REPO_URL,
}) {
  assertP256Key(privateKeyPath, false);
  if (publicKeyPath) {
    assertP256Key(publicKeyPath, true);
  }

  const signedBody = buildSignedBody({
    version,
    cliUrl,
    cliSha256,
    kid,
    publishedAt,
    repoUrl,
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-sign-release-"));
  try {
    fs.chmodSync(tmpDir, 0o700);
    const bodyPath = path.join(tmpDir, "signed_body");
    const sigPath = path.join(tmpDir, "sig.bin");
    fs.writeFileSync(bodyPath, signedBody, { encoding: "utf8", mode: 0o600 });

    execFileSync(
      "openssl",
      ["dgst", "-sha256", "-sign", privateKeyPath, "-out", sigPath, bodyPath],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    if (publicKeyPath) {
      execFileSync(
        "openssl",
        ["dgst", "-sha256", "-verify", publicKeyPath, "-signature", sigPath, bodyPath],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
    }

    const sigBase64 = fs.readFileSync(sigPath).toString("base64");
    const bodyLines = signedBody.split("\n");
    const header = bodyLines[0];
    const payload = bodyLines.slice(1).join("\n");
    return `${header}\nsig=${sigBase64}\n${payload}`;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function verifyReleaseManifest(
  manifestText,
  publicKeyPath,
  { tarballPath, repoUrl = DEFAULT_REPO_URL } = {},
) {
  assertP256Key(publicKeyPath, true);

  if (manifestText.includes("\r")) {
    throw new Error("Manifest contains carriage return bytes.");
  }
  const lines = manifestText.split("\n");
  if (lines[lines.length - 1] !== "") {
    throw new Error("Manifest must end with a trailing LF newline.");
  }
  lines.pop();
  if (lines.length < 3) {
    throw new Error("Manifest is too short.");
  }
  if (lines[0] !== RELEASE_HEADER) {
    throw new Error(`Invalid manifest header: ${lines[0]}`);
  }
  if (!lines[1].startsWith("sig=")) {
    throw new Error("Line 2 must start with sig=");
  }
  const sigB64 = lines[1].slice(4);
  if (!STRICT_BASE64_RE.test(sigB64) || sigB64.length % 4 !== 0) {
    throw new Error("Line 2 signature is not strict base64.");
  }
  const sigBuf = Buffer.from(sigB64, "base64");
  if (sigBuf.length === 0) {
    throw new Error("Decoded signature is empty.");
  }

  const signedBody = `${lines[0]}\n${lines.slice(2).join("\n")}\n`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-verify-release-"));
  try {
    fs.chmodSync(tmpDir, 0o700);
    const bodyPath = path.join(tmpDir, "signed_body");
    const sigPath = path.join(tmpDir, "sig.bin");
    fs.writeFileSync(bodyPath, signedBody, { encoding: "utf8", mode: 0o600 });
    fs.writeFileSync(sigPath, sigBuf, { mode: 0o600 });

    execFileSync(
      "openssl",
      ["dgst", "-sha256", "-verify", publicKeyPath, "-signature", sigPath, bodyPath],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const allowed = new Set(REQUIRED_FIELDS);
  const fields = Object.create(null);
  for (const line of lines.slice(2)) {
    const eq = line.indexOf("=");
    if (eq < 1) throw new Error(`Malformed payload line: ${line}`);
    const key = line.slice(0, eq);
    const val = line.slice(eq + 1);
    if (!allowed.has(key)) throw new Error(`Unknown manifest field: ${key}`);
    if (key in fields) throw new Error(`Duplicate field: ${key}`);
    if (!val) throw new Error(`Empty value for field: ${key}`);
    fields[key] = val;
  }
  for (const key of REQUIRED_FIELDS) {
    if (!(key in fields)) throw new Error(`Missing required field: ${key}`);
  }
  if (fields.format !== RELEASE_FORMAT) {
    throw new Error(`Invalid format field: ${fields.format}`);
  }
  if (!SEMVER_RE.test(fields.version)) {
    throw new Error(`Invalid version field: ${fields.version}`);
  }
  if (!KID_RE.test(fields.kid)) {
    throw new Error(`Invalid kid field: ${fields.kid}`);
  }
  if (!SHA256_RE.test(fields.cli_sha256)) {
    throw new Error(`Invalid cli_sha256 field: ${fields.cli_sha256}`);
  }
  if (!ISO8601_RE.test(fields.published_at)) {
    throw new Error(`Invalid published_at field: ${fields.published_at}`);
  }
  const expectedUrl = buildExpectedCliUrl(fields.version, repoUrl);
  if (fields.cli_url !== expectedUrl) {
    throw new Error(`cli_url mismatch: got ${fields.cli_url}, expected ${expectedUrl}`);
  }
  if (tarballPath) {
    const actualSha = sha256File(tarballPath);
    if (actualSha !== fields.cli_sha256) {
      throw new Error(`Tarball SHA-256 mismatch: expected ${fields.cli_sha256}, got ${actualSha}`);
    }
  }
  return fields;
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--version") args.version = argv[++i];
    else if (token === "--tarball") args.tarball = argv[++i];
    else if (token === "--sha256") args.cliSha256 = argv[++i];
    else if (token === "--kid") args.kid = argv[++i];
    else if (token === "--private-key") args.privateKeyPath = argv[++i];
    else if (token === "--public-key") args.publicKeyPath = argv[++i];
    else if (token === "--out") args.outPath = argv[++i];
    else if (token === "--verify") args.verifyPath = argv[++i];
    else if (token === "--published-at") args.publishedAt = argv[++i];
    else if (token === "--repo-url") args.repoUrl = argv[++i];
    else throw new Error(`Unknown flag: ${token}`);
  }
  return args;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.verifyPath) {
    if (!args.publicKeyPath) {
      throw new Error("--verify requires --public-key <path>");
    }
    const text = fs.readFileSync(args.verifyPath, "utf8");
    const fields = verifyReleaseManifest(text, args.publicKeyPath, {
      tarballPath: args.tarball,
      repoUrl: args.repoUrl,
    });
    process.stdout.write(`${JSON.stringify({ ok: true, fields }, null, 2)}\n`);
  } else {
    const cliSha256 = args.cliSha256 ?? (args.tarball ? sha256File(args.tarball) : "");
    if (!args.version || !cliSha256 || !args.kid || !args.privateKeyPath) {
      throw new Error(
        "Usage: sign-cli-release.mjs --version <x.y.z> (--tarball <file> | --sha256 <hex>) --kid <id> --private-key <pem> [--public-key <pem>] [--out <file>]",
      );
    }
    const manifest = signReleaseManifest({
      version: args.version,
      cliSha256,
      kid: args.kid,
      privateKeyPath: args.privateKeyPath,
      publicKeyPath: args.publicKeyPath,
      publishedAt: args.publishedAt,
      repoUrl: args.repoUrl,
    });
    if (args.outPath) {
      fs.writeFileSync(args.outPath, manifest, { encoding: "utf8", mode: 0o644 });
    } else {
      process.stdout.write(manifest);
    }
  }
}
