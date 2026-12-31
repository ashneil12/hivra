import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDefaultProviderRegistry } from "./providers/index.mjs";
import { assertConfidentialSupported, SandboxError } from "./driver.mjs";
import {
  BREAK_GLASS_DEFAULT_TTL_SECONDS,
  BREAK_GLASS_MAX_TTL_SECONDS,
  BREAK_GLASS_MIN_TTL_SECONDS,
  parseDurationSeconds,
  redactSecrets,
  validateScopes,
} from "./crypto/break-glass.mjs";
import { computePublicKeySha256, extractGuestAuditChainEntries, verifyAuditChain } from "./crypto/audit-chain.mjs";
import { describeTierGuarantees, verifyConfidentialReceipt } from "./crypto/attestation.mjs";
import { verifySignedLockdownReceipt } from "./guest/accessd-bundle.mjs";
import { assertSafeEnrollmentUrl, canonicalizeEd25519PublicKeyPem } from "./guest/cloud-init.mjs";

const MAX_KEY_FILE_BYTES = 64 * 1024;
const MAX_RECEIPT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_AUDIT_LOG_FILE_BYTES = 16 * 1024 * 1024;

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "h",
  "version",
  "v",
  "verify",
  "ephemeral-shred",
  "crypto-shred",
  "no-crypto-shred",
]);

const VALUE_FLAGS = new Set([
  "provider",
  "confidential",
  "name",
  "accessd-sha256",
  "cp-pubkey-file",
  "control-plane-pubkey-file",
  "enrollment-url",
  "scope",
  "ttl",
  "for",
  "reason",
  "accessd-url",
  "guest-pubkey-file",
  "token",
  "receipt",
  "guest-pubkey-sha256",
  "amd-root",
  "intel-root",
  "release-key",
  "log",
]);

const COMMAND_ALLOWED_FLAGS = Object.freeze({
  version: new Set(["json", "version", "v"]),
  help: new Set(["json", "help", "h"]),
  providers: new Set(["json"]),
  tiers: new Set(["json"]),
  create: new Set([
    "json",
    "provider",
    "confidential",
    "ephemeral-shred",
    "name",
    "accessd-sha256",
    "cp-pubkey-file",
    "control-plane-pubkey-file",
    "enrollment-url",
  ]),
  "access:grant": new Set(["json", "provider", "scope", "ttl", "for", "reason"]),
  "access:list": new Set(["json", "provider"]),
  "access:revoke": new Set(["json", "provider", "accessd-url"]),
  "access:log": new Set(["json", "provider", "accessd-url", "verify", "guest-pubkey-file", "token"]),
  "audit:verify": new Set(["json", "log", "guest-pubkey-file"]),
  "attestation:verify:tier1": new Set([
    "json",
    "receipt",
    "guest-pubkey-sha256",
    "guest-pubkey-file",
    "accessd-sha256",
  ]),
  "attestation:verify:tier2": new Set(["json", "receipt", "amd-root", "intel-root", "release-key"]),
  stop: new Set(["json", "provider"]),
  destroy: new Set(["json", "provider", "crypto-shred", "no-crypto-shred"]),
});

const HELP_TOP_LEVEL_COMMANDS = new Set([
  "providers",
  "tiers",
  "create",
  "access",
  "audit",
  "attestation",
  "stop",
  "destroy",
  "version",
]);

const HELP_SUBCOMMANDS = Object.freeze({
  access: new Set(["grant", "list", "revoke", "log"]),
  audit: new Set(["verify"]),
  attestation: new Set(["verify"]),
});

function readPackageVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    if (typeof pkg?.version === "string" && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // Fall back to default version if package.json is unavailable.
  }
  return "0.1.0";
}

export const CLI_HELP_TEXT = [
  "hivra-sandbox: encrypted cloud computers and isolated cloud sandboxes with zero standing operator access",
  "",
  "Usage:",
  "  hivra-sandbox providers [--json]",
  "  hivra-sandbox tiers [--json]",
  "  hivra-sandbox create [--provider <hivra-cloud|hetzner|aws|gcp|digitalocean|proxmox>] [--confidential sev-snp|tdx] [--ephemeral-shred] [--name <name>] [--cp-pubkey-file <pem>] [--enrollment-url <https://...>] [--accessd-sha256 <hex>] [--json]",
  "  hivra-sandbox access grant <id> --scope <scopes> [--ttl 30m] --for <label> --reason <reason> [--provider hivra-cloud] [--json]",
  "  hivra-sandbox access list <id> [--provider hivra-cloud] [--json]",
  "  hivra-sandbox access revoke <grant-id> [--provider hivra-cloud] [--accessd-url <url>] [--json]",
  "  hivra-sandbox access log <id> [--verify --guest-pubkey-file <pem>] [--provider hivra-cloud] [--accessd-url <url>] [--json]",
  "  hivra-sandbox audit verify <id> --log <file> --guest-pubkey-file <pem> [--json]",
  "  hivra-sandbox attestation verify <id> --receipt <file> [--guest-pubkey-sha256 <hex>] [--guest-pubkey-file <pem>] [--accessd-sha256 <hex>] [--amd-root <pem>] [--intel-root <pem>] [--release-key <pem>] [--json]",
  "  hivra-sandbox stop <id> [--provider <provider>] [--json]",
  "  hivra-sandbox destroy <id> [--provider <provider>] [--crypto-shred|--no-crypto-shred] [--json]",
  "  hivra-sandbox --version [--json]",
  "  hivra-sandbox --help [--json]",
  "",
  "Defaults: --provider defaults to hivra-cloud (HIVRA_API_KEY). BYO providers (hetzner, aws, gcp, digitalocean, proxmox) require --accessd-sha256 <64-hex> (guest /usr/local/lib/hivra/hivra-accessd.mjs digest), --cp-pubkey-file <pem> (or --control-plane-pubkey-file <pem>), plus --enrollment-url <https://...> or --ephemeral-shred, and a provider token env var (HETZNER_API_TOKEN, AWS_AUTH_HEADER, GCP_ACCESS_TOKEN, DIGITALOCEAN_API_TOKEN, PROXMOX_API_TOKEN).",
  "",
  "Self-host free with zero account, or skip setup on Hivra Cloud: https://hivra.cloud",
].join("\n");

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function allowedFlagsForHelp(cmd, sub) {
  const allowed = new Set(COMMAND_ALLOWED_FLAGS.help);
  if (!cmd || cmd === "help") return allowed;
  if (cmd === "access") {
    const keys = sub ? [`access:${sub}`] : ["access:grant", "access:list", "access:revoke", "access:log"];
    for (const k of keys) {
      for (const f of COMMAND_ALLOWED_FLAGS[k] || []) allowed.add(f);
    }
    return allowed;
  }
  if (cmd === "audit") {
    for (const f of COMMAND_ALLOWED_FLAGS["audit:verify"]) allowed.add(f);
    return allowed;
  }
  if (cmd === "attestation") {
    for (const f of COMMAND_ALLOWED_FLAGS["attestation:verify:tier1"]) allowed.add(f);
    for (const f of COMMAND_ALLOWED_FLAGS["attestation:verify:tier2"]) allowed.add(f);
    return allowed;
  }
  if (COMMAND_ALLOWED_FLAGS[cmd]) {
    for (const f of COMMAND_ALLOWED_FLAGS[cmd]) allowed.add(f);
  }
  return allowed;
}

export function readBoundedRegularFile(
  filePath,
  { label = "file", maxBytes = MAX_KEY_FILE_BYTES, fsImpl = fs } = {},
) {
  const target = String(filePath ?? "").trim();
  if (!target) {
    throw new SandboxError("invalid_request", `Invalid empty path for ${label}.`);
  }
  const constants = fsImpl.constants || {};
  const hasNoFollow = typeof constants.O_NOFOLLOW === "number" && constants.O_NOFOLLOW !== 0;
  let preLstat = null;
  if (!hasNoFollow) {
    try {
      preLstat = fsImpl.lstatSync(target, { bigint: true });
    } catch (err) {
      throw new SandboxError(
        "invalid_request",
        `Cannot open ${label} "${target}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (preLstat.isSymbolicLink()) {
      throw new SandboxError("invalid_request", `Refusing symlink for ${label}: ${target}`);
    }
    if (!preLstat.isFile()) {
      throw new SandboxError("invalid_request", `${label} must be a regular file: ${target}`);
    }
  }
  const openFlags =
    (typeof constants.O_RDONLY === "number" ? constants.O_RDONLY : 0) |
    (typeof constants.O_NONBLOCK === "number" && constants.O_NONBLOCK !== 0 ? constants.O_NONBLOCK : 0) |
    (hasNoFollow ? constants.O_NOFOLLOW : 0);

  let fd;
  try {
    fd = fsImpl.openSync(target, openFlags);
  } catch (err) {
    if (err?.code === "ELOOP") {
      throw new SandboxError("invalid_request", `Refusing symlink for ${label}: ${target}`);
    }
    throw new SandboxError(
      "invalid_request",
      `Cannot open ${label} "${target}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    const stat = fsImpl.fstatSync(fd, { bigint: true });
    if (!stat.isFile()) {
      throw new SandboxError("invalid_request", `${label} must be a regular file: ${target}`);
    }
    if (preLstat && (preLstat.dev !== stat.dev || preLstat.ino !== stat.ino)) {
      throw new SandboxError("invalid_request", `${label} changed during open (possible symlink race): ${target}`);
    }
    if (BigInt(stat.size) > BigInt(maxBytes)) {
      throw new SandboxError(
        "invalid_request",
        `${label} exceeds maximum allowed size (${maxBytes} bytes): ${target}`,
      );
    }

    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(65536, maxBytes + 1));
    while (true) {
      const n = fsImpl.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw new SandboxError(
          "invalid_request",
          `${label} exceeds maximum allowed size (${maxBytes} bytes): ${target}`,
        );
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    try {
      fsImpl.closeSync(fd);
    } catch {
      // Ignore close error.
    }
  }
}

export function parseArgv(argv) {
  const positionals = [];
  const flags = Object.create(null);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === "-h") {
      flags.h = true;
      continue;
    }
    if (token === "-v") {
      flags.v = true;
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const key = eq > 2 ? token.slice(2, eq) : token.slice(2);
      if (!key) {
        throw new SandboxError("invalid_request", `Unknown flag "${token}". Run "hivra-sandbox --help".`);
      }
      if (BOOLEAN_FLAGS.has(key)) {
        if (eq > 2) {
          throw new SandboxError("invalid_request", `Flag "--${key}" does not take a value.`);
        }
        flags[key] = true;
        continue;
      }
      if (VALUE_FLAGS.has(key)) {
        if (Object.prototype.hasOwnProperty.call(flags, key)) {
          throw new SandboxError("invalid_request", `Duplicate flag "--${key}" is not allowed.`);
        }
        const value = eq > 2 ? token.slice(eq + 1) : argv[i + 1];
        if (value === undefined || value.trim() === "" || (eq < 0 && value.startsWith("-"))) {
          throw new SandboxError("invalid_request", `Missing or empty value for "--${key}".`);
        }
        if (eq < 0) i += 1;
        flags[key] = value;
        continue;
      }
      throw new SandboxError("invalid_request", `Unknown flag "--${key}". Run "hivra-sandbox --help".`);
    }
    if (token.startsWith("-") && token.length > 1) {
      throw new SandboxError("invalid_request", `Unknown flag "${token}". Run "hivra-sandbox --help".`);
    }
    positionals.push(token);
  }
  return { positionals, flags };
}

function assertAllowedFlags(flags, allowedSet, commandLabel) {
  for (const key of Object.keys(flags)) {
    if (!allowedSet.has(key)) {
      const display = key.length === 1 ? `-${key}` : `--${key}`;
      throw new SandboxError(
        "invalid_request",
        `Flag "${display}" is not supported for "${commandLabel}". Run "hivra-sandbox --help".`,
      );
    }
  }
}

function safeWrite(writeFn, text) {
  try {
    writeFn(text);
  } catch (err) {
    if (err && err.code === "EPIPE") {
      return;
    }
    throw err;
  }
}

function writeOut(io, payload, asJson, humanLines = null) {
  if (asJson) {
    safeWrite(io.stdout, `${JSON.stringify(payload)}\n`);
  } else if (Array.isArray(humanLines)) {
    safeWrite(io.stdout, `${humanLines.join("\n")}\n`);
  } else if (typeof payload === "string") {
    safeWrite(io.stdout, `${payload}\n`);
  } else {
    safeWrite(io.stdout, `${JSON.stringify(payload, null, 2)}\n`);
  }
}

function writeCliError(io, asJson, code, rawMessage) {
  const message = redactSecrets(rawMessage);
  if (asJson) {
    safeWrite(io.stdout, `${JSON.stringify({ ok: false, code, error: message })}\n`);
  } else {
    safeWrite(io.stderr, `${code}: ${message}\n`);
  }
}

function formatProvidersTable(providers) {
  const header = [
    "PROVIDER".padEnd(14),
    "ENCRYPTION".padEnd(14),
    "ZERO-ACCESS".padEnd(13),
    "CONFIDENTIAL MODES".padEnd(26),
    "SHRED",
  ].join(" ");
  const sep = "-".repeat(header.length);
  const rows = providers.map((p) => {
    const conf = (p.confidentialModes || []).filter((m) => m !== "none");
    const confLabel = conf.length > 0 ? conf.join(", ") : "none (Tier 1 only)";
    return [
      String(p.provider).padEnd(14),
      String(p.encryptionAtRest).padEnd(14),
      String(p.zeroStandingAccess ? "yes" : "no").padEnd(13),
      confLabel.padEnd(26),
      p.supportsEphemeralShred ? "yes" : "no",
    ].join(" ");
  });
  return [header, sep, ...rows];
}

function formatTiersTable(tiers) {
  const lines = [
    "Hivra Sandbox Security Tiers (honest hardware boundary):",
    "",
  ];
  for (const t of tiers) {
    const label =
      t.tier === "standard-encrypted"
        ? "Tier 1 (Default): standard-encrypted"
        : t.tier === "confidential-sev-snp"
          ? "Tier 2 (Opt-In):  confidential-sev-snp (AMD SEV-SNP)"
          : "Tier 2 (Opt-In):  confidential-tdx (Intel TDX)";
    lines.push(label);
    lines.push(`  Disk encrypted at rest (LUKS2):          ${t.diskEncryptedAtRest ? "yes" : "no"}`);
    lines.push(`  Zero standing operator access:           ${t.zeroStandingOperatorAccess ? "yes" : "no"}`);
    lines.push(`  Hardware memory encryption:              ${t.hardwareMemoryEncryption ? "yes (attested)" : "no"}`);
    lines.push(
      `  Protects against host-root RAM readout:  ${t.protectsAgainstHostRootRamInspection ? "yes (attested)" : "no"}`,
    );
    lines.push("");
  }
  return lines.slice(0, -1);
}

function formatAttestationResult(targetId, res) {
  if (res.valid) {
    const tierLabel =
      res.tier === "standard-encrypted"
        ? res.guestPubkeyPinned
          ? "standard-encrypted, pinned guest key"
          : "standard-encrypted, unpinned self-signed receipt"
        : res.tier || res.hardware || "verified";
    const lines = [
      `Attestation: VALID (${tierLabel})`,
      `  Instance: ${targetId}`,
    ];
    if (res.payload?.guestPubkeySha256) {
      lines.push(`  Guest pubkey SHA-256: ${res.payload.guestPubkeySha256}`);
    }
    if (res.payload?.accessdSha256) {
      lines.push(`  accessd SHA-256:      ${res.payload.accessdSha256}`);
    }
    if (res.measurementDigest) {
      lines.push(`  Measurement digest:   ${res.measurementDigest}`);
    }
    if (res.tier === "standard-encrypted" && !res.guestPubkeyPinned) {
      lines.push(
        "  Note:                 Guest key is unpinned; pass --guest-pubkey-sha256 <hex> or --guest-pubkey-file <pem> to pin.",
      );
    }
    return lines;
  }
  const lines = [
    `Attestation: INVALID (${res.reason || "verification_failed"})`,
    `  Instance: ${targetId}`,
  ];
  if (res.detail) {
    lines.push(`  Detail:   ${res.detail}`);
  }
  return lines;
}

function formatAuditResult(targetId, res) {
  if (res.valid) {
    return [
      "Audit chain: VALID",
      `  Instance:    ${targetId}`,
      `  Entries:     ${res.entryCount}`,
      `  Latest seq:  ${res.latestSeq}`,
      `  Latest hash: ${res.latestHash}`,
    ];
  }
  return [
    `Audit chain: INVALID (${res.reason || "verification_failed"})`,
    `  Instance:      ${targetId}`,
    `  Broken at seq: ${res.brokenAtSeq ?? "unknown"}`,
    `  Verified seq:  ${res.latestSeq}`,
  ];
}

function assertNoExtraPositionals(positionals, expectedMax, usage) {
  if (positionals.length > expectedMax) {
    throw new SandboxError(
      "invalid_request",
      `Unexpected extra argument(s): ${positionals.slice(expectedMax).join(" ")}. Usage: ${usage}`,
    );
  }
}

export async function runCli(argv, deps = {}) {
  const io = deps.io || {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
  };
  const env = deps.env || process.env;
  const rawArgv = Array.isArray(argv) ? argv : [];
  const ddIdx = rawArgv.indexOf("--");
  const flagScanSlice = ddIdx === -1 ? rawArgv : rawArgv.slice(0, ddIdx);
  const wantsJson = flagScanSlice.includes("--json");

  let parsed;
  try {
    parsed = parseArgv(rawArgv);
  } catch (err) {
    const code = err instanceof SandboxError ? err.code : "invalid_request";
    const message = err instanceof Error ? err.message : String(err);
    writeCliError(io, wantsJson, code, message);
    return 2;
  }

  const { positionals, flags } = parsed;
  const asJson = Boolean(flags.json);
  const cmd = positionals[0];

  try {
    if (flags.version || flags.v || (cmd === "version" && !flags.help && !flags.h)) {
      assertAllowedFlags(flags, COMMAND_ALLOWED_FLAGS.version, "version");
      const maxPos = cmd === "version" ? 1 : 0;
      assertNoExtraPositionals(positionals, maxPos, "hivra-sandbox --version [--json]");
      const version = readPackageVersion();
      writeOut(io, { ok: true, name: "hivra-sandbox", version }, asJson, [`hivra-sandbox v${version}`]);
      return 0;
    }

    if (!cmd || cmd === "help" || flags.help || flags.h) {
      if (cmd === "help") {
        assertAllowedFlags(flags, COMMAND_ALLOWED_FLAGS.help, "help");
        assertNoExtraPositionals(positionals, 1, "hivra-sandbox --help [--json]");
      } else if (cmd) {
        if (!HELP_TOP_LEVEL_COMMANDS.has(cmd)) {
          throw new SandboxError(
            "invalid_request",
            `Unexpected extra argument(s): ${positionals.join(" ")}. Usage: hivra-sandbox --help [--json]`,
          );
        }
        if (positionals.length > 2) {
          assertNoExtraPositionals(positionals, 2, "hivra-sandbox --help [--json]");
        }
        if (positionals.length === 2 && !HELP_SUBCOMMANDS[cmd]?.has(positionals[1])) {
          throw new SandboxError(
            "invalid_request",
            `Unexpected extra argument(s): ${positionals.slice(1).join(" ")}. Usage: hivra-sandbox --help [--json]`,
          );
        }
        const helpLabel = positionals.length === 2 ? `${cmd} ${positionals[1]} --help` : `${cmd} --help`;
        assertAllowedFlags(flags, allowedFlagsForHelp(cmd, positionals[1]), helpLabel);
      } else {
        assertAllowedFlags(flags, COMMAND_ALLOWED_FLAGS.help, "help");
      }
      writeOut(io, asJson ? { ok: true, help: CLI_HELP_TEXT } : CLI_HELP_TEXT, asJson);
      return 0;
    }

    const registry = deps.registry || createDefaultProviderRegistry({
      hetzner: { apiToken: env.HETZNER_API_TOKEN },
      aws: { authHeader: env.AWS_AUTH_HEADER, region: env.AWS_REGION },
      gcp: { accessToken: env.GCP_ACCESS_TOKEN, project: env.GCP_PROJECT, zone: env.GCP_ZONE },
      digitalocean: { apiToken: env.DIGITALOCEAN_API_TOKEN },
      proxmox: { apiToken: env.PROXMOX_API_TOKEN, baseUrl: env.PROXMOX_BASE_URL, node: env.PROXMOX_NODE },
      "hivra-cloud": { apiKey: env.HIVRA_API_KEY, baseUrl: env.HIVRA_API_URL },
    });

    if (cmd === "providers") {
      assertAllowedFlags(flags, COMMAND_ALLOWED_FLAGS.providers, "providers");
      assertNoExtraPositionals(positionals, 1, "hivra-sandbox providers [--json]");
      const providers = registry.list();
      writeOut(io, { ok: true, providers }, asJson, formatProvidersTable(providers));
      return 0;
    }

    if (cmd === "tiers") {
      assertAllowedFlags(flags, COMMAND_ALLOWED_FLAGS.tiers, "tiers");
      assertNoExtraPositionals(positionals, 1, "hivra-sandbox tiers [--json]");
      const tiers = [
        describeTierGuarantees("standard-encrypted"),
        describeTierGuarantees("confidential-sev-snp", { attested: true }),
        describeTierGuarantees("confidential-tdx", { attested: true }),
      ];
      writeOut(io, { ok: true, tiers }, asJson, formatTiersTable(tiers));
      return 0;
    }

    if (cmd === "create") {
      assertAllowedFlags(flags, COMMAND_ALLOWED_FLAGS.create, "create");
      assertNoExtraPositionals(
        positionals,
        1,
        "hivra-sandbox create [--provider <provider>] [--confidential sev-snp|tdx] [--ephemeral-shred] [--name <name>] [--cp-pubkey-file <pem>] [--enrollment-url <https://...>] [--accessd-sha256 <hex>] [--json]",
      );
      if (typeof flags["cp-pubkey-file"] === "string" && typeof flags["control-plane-pubkey-file"] === "string") {
        throw new SandboxError("invalid_request", "Cannot pass both --cp-pubkey-file and --control-plane-pubkey-file.");
      }
      const providerName = String(flags.provider || "hivra-cloud");
      const driver = registry.get(providerName);
      const confidentialMode = assertConfidentialSupported(driver, flags.confidential);
      const isByoProvider = (driver?.capabilities?.provider ?? providerName.trim().toLowerCase()) !== "hivra-cloud";
      const cpPubkeyFlagName =
        typeof flags["cp-pubkey-file"] === "string"
          ? "--cp-pubkey-file"
          : typeof flags["control-plane-pubkey-file"] === "string"
            ? "--control-plane-pubkey-file"
            : null;
      const cpPubkeyPath = cpPubkeyFlagName ? flags[cpPubkeyFlagName.slice(2)] : undefined;

      let accessdSha256;
      let controlPlanePublicKeyPem;
      let enrollmentUrl;

      if (isByoProvider) {
        if (typeof flags["accessd-sha256"] !== "string") {
          throw new SandboxError(
            "invalid_request",
            `Provider "${providerName}" requires --accessd-sha256 <64-hex> (pinned SHA-256 of /usr/local/lib/hivra/hivra-accessd.mjs in your guest image).`,
          );
        }
        const cleanSha = flags["accessd-sha256"].trim().toLowerCase();
        if (!SHA256_HEX_RE.test(cleanSha)) {
          throw new SandboxError("invalid_request", "--accessd-sha256 must be a 64-character hex SHA-256 digest.");
        }
        accessdSha256 = cleanSha;
        if (!cpPubkeyPath) {
          throw new SandboxError(
            "invalid_request",
            `Provider "${providerName}" requires --cp-pubkey-file <pem> (or --control-plane-pubkey-file <pem>) with an Ed25519 SPKI public key PEM.`,
          );
        }
        if (flags["ephemeral-shred"] && typeof flags["enrollment-url"] === "string") {
          throw new SandboxError("invalid_request", "Cannot pass both --ephemeral-shred and --enrollment-url.");
        }
        if (!flags["ephemeral-shred"] && typeof flags["enrollment-url"] !== "string") {
          throw new SandboxError(
            "invalid_request",
            `Provider "${providerName}" requires --enrollment-url <https://...> for persistent LUKS2 disks, or pass --ephemeral-shred for RAM-only ephemeral keys.`,
          );
        }
        const rawCpPem = readBoundedRegularFile(cpPubkeyPath, {
          label: cpPubkeyFlagName,
          maxBytes: MAX_KEY_FILE_BYTES,
        });
        controlPlanePublicKeyPem = canonicalizeEd25519PublicKeyPem(rawCpPem, cpPubkeyFlagName);
        if (typeof flags["enrollment-url"] === "string") {
          try {
            enrollmentUrl = assertSafeEnrollmentUrl(flags["enrollment-url"]);
          } catch (err) {
            throw new SandboxError("invalid_request", err instanceof Error ? err.message : String(err));
          }
        }
      } else {
        for (const byoOnlyFlag of ["cp-pubkey-file", "control-plane-pubkey-file", "enrollment-url", "accessd-sha256"]) {
          if (typeof flags[byoOnlyFlag] === "string") {
            throw new SandboxError(
              "invalid_request",
              `Flag "--${byoOnlyFlag}" is only supported for BYO-cloud providers (hetzner, aws, gcp, digitalocean, proxmox), not "hivra-cloud".`,
            );
          }
        }
      }

      const handle = await driver.create({
        name: typeof flags.name === "string" ? flags.name : undefined,
        confidentialMode,
        ephemeralShred: Boolean(flags["ephemeral-shred"]),
        accessdSha256,
        controlPlanePublicKeyPem,
        enrollmentUrl,
      });
      writeOut(io, { ok: true, sandbox: handle }, asJson);
      return 0;
    }

    if (cmd === "access") {
      const sub = positionals[1];
      const targetId = positionals[2];
      assertNoExtraPositionals(positionals, 3, "hivra-sandbox access <grant|list|revoke|log> <id> [options]");
      const providerName = String(flags.provider || "hivra-cloud");

      if (!sub) {
        throw new SandboxError("invalid_request", "Missing access subcommand. Expected grant, list, revoke, or log.");
      }
      if (sub !== "grant" && sub !== "list" && sub !== "revoke" && sub !== "log") {
        throw new SandboxError(
          "invalid_request",
          `Unknown access subcommand "${String(sub)}". Expected grant, list, revoke, or log.`,
        );
      }
      assertAllowedFlags(flags, COMMAND_ALLOWED_FLAGS[`access:${sub}`], `access ${sub}`);
      if (!targetId) {
        const label = sub === "revoke" ? "<grant-id>" : "<id>";
        throw new SandboxError("invalid_request", `Usage: hivra-sandbox access ${sub} ${label}`);
      }

      const driver = registry.get(providerName);
      const handle = {
        instanceId: targetId,
        providerResourceId: targetId,
        accessdUrl: typeof flags["accessd-url"] === "string" ? flags["accessd-url"] : undefined,
        guestPublicKeyPem:
          typeof flags["guest-pubkey-file"] === "string"
            ? readBoundedRegularFile(flags["guest-pubkey-file"], {
                label: "--guest-pubkey-file",
                maxBytes: MAX_KEY_FILE_BYTES,
              })
            : undefined,
      };

      if (sub === "grant") {
        let scopes;
        let ttlSeconds;
        try {
          scopes = validateScopes(String(flags.scope || "").split(",").filter(Boolean));
          ttlSeconds = parseDurationSeconds(flags.ttl ?? BREAK_GLASS_DEFAULT_TTL_SECONDS);
        } catch (err) {
          throw new SandboxError("invalid_request", err instanceof Error ? err.message : String(err));
        }
        if (
          !Number.isSafeInteger(ttlSeconds) ||
          ttlSeconds < BREAK_GLASS_MIN_TTL_SECONDS ||
          ttlSeconds > BREAK_GLASS_MAX_TTL_SECONDS
        ) {
          throw new SandboxError(
            "invalid_request",
            `Break-glass --ttl must be between ${BREAK_GLASS_MIN_TTL_SECONDS}s (5m) and ${BREAK_GLASS_MAX_TTL_SECONDS}s (4h).`,
          );
        }
        const reason = String(flags.reason || "").trim();
        if (!reason) throw new SandboxError("invalid_request", "--reason <reason> is required.");
        const result = await driver.issueBreakGlass(handle, {
          mode: "pending_approval",
          scopes,
          ttlSeconds,
          granteeLabel: String(flags.for || "Support"),
          reason,
        });
        writeOut(io, { ok: true, grant: result }, asJson);
        return 0;
      }

      if (sub === "list") {
        if (typeof driver.listBreakGlass !== "function") {
          throw new SandboxError("capability_unsupported", `Provider "${providerName}" does not support listing grants.`);
        }
        const result = await driver.listBreakGlass(handle);
        writeOut(io, { ok: true, grants: result }, asJson);
        return 0;
      }

      if (sub === "revoke") {
        const result = await driver.revokeBreakGlass(handle, targetId);
        writeOut(io, { ok: true, revocation: result }, asJson);
        return 0;
      }

      const result = await driver.readAuditLog(handle, {
        verify: Boolean(flags.verify),
        guestPublicKeyPem: handle.guestPublicKeyPem,
        signedToken: typeof flags.token === "string" ? flags.token : undefined,
      });
      writeOut(io, { ok: true, accessLog: result }, asJson);
      return 0;
    }

    if (cmd === "audit") {
      const sub = positionals[1];
      const targetId = positionals[2];
      assertNoExtraPositionals(
        positionals,
        3,
        "hivra-sandbox audit verify <id> --log <file> --guest-pubkey-file <pem> [--json]",
      );
      if (!sub) {
        throw new SandboxError("invalid_request", "Missing audit subcommand. Expected verify.");
      }
      if (sub !== "verify") {
        throw new SandboxError("invalid_request", `Unknown audit subcommand "${String(sub)}". Expected verify.`);
      }
      assertAllowedFlags(flags, COMMAND_ALLOWED_FLAGS["audit:verify"], "audit verify");
      if (!targetId) {
        throw new SandboxError(
          "invalid_request",
          "Usage: hivra-sandbox audit verify <id> --log <file> --guest-pubkey-file <pem> [--json]",
        );
      }
      if (typeof flags.log !== "string") {
        throw new SandboxError("invalid_request", "--log <file> is required for offline audit chain verification.");
      }
      if (typeof flags["guest-pubkey-file"] !== "string") {
        throw new SandboxError(
          "invalid_request",
          "--guest-pubkey-file <pem> is required for offline audit chain verification.",
        );
      }
      const rawLogText = readBoundedRegularFile(flags.log, {
        label: "--log",
        maxBytes: MAX_AUDIT_LOG_FILE_BYTES,
      });
      let rawLog;
      try {
        rawLog = JSON.parse(rawLogText);
      } catch {
        throw new SandboxError("invalid_request", `Invalid JSON in --log file "${flags.log}".`);
      }
      const entries = extractGuestAuditChainEntries(rawLog, targetId);
      const guestPubkeyPem = readBoundedRegularFile(flags["guest-pubkey-file"], {
        label: "--guest-pubkey-file",
        maxBytes: MAX_KEY_FILE_BYTES,
      });
      const res = verifyAuditChain(entries, guestPubkeyPem, targetId);
      const payload = { ok: res.valid, instanceId: targetId, ...res };
      writeOut(io, payload, asJson, formatAuditResult(targetId, res));
      return res.valid ? 0 : 1;
    }

    if (cmd === "attestation") {
      const sub = positionals[1];
      const targetId = positionals[2];
      assertNoExtraPositionals(
        positionals,
        3,
        "hivra-sandbox attestation verify <id> --receipt <file> [--json]",
      );
      if (!sub) {
        throw new SandboxError("invalid_request", "Missing attestation subcommand. Expected verify.");
      }
      if (sub !== "verify") {
        throw new SandboxError(
          "invalid_request",
          `Unknown attestation subcommand "${String(sub)}". Expected verify.`,
        );
      }
      const hasConfidentialRoots =
        typeof flags["amd-root"] === "string" ||
        typeof flags["intel-root"] === "string" ||
        typeof flags["release-key"] === "string";
      assertAllowedFlags(
        flags,
        hasConfidentialRoots
          ? COMMAND_ALLOWED_FLAGS["attestation:verify:tier2"]
          : COMMAND_ALLOWED_FLAGS["attestation:verify:tier1"],
        hasConfidentialRoots ? "attestation verify (confidential)" : "attestation verify",
      );
      if (!targetId) {
        throw new SandboxError("invalid_request", "Usage: hivra-sandbox attestation verify <id> --receipt <file>");
      }
      if (typeof flags.receipt !== "string") {
        throw new SandboxError("invalid_request", "--receipt <file> is required for offline attestation verification.");
      }
      const receiptText = readBoundedRegularFile(flags.receipt, {
        label: "--receipt",
        maxBytes: MAX_RECEIPT_FILE_BYTES,
      });
      let doc;
      try {
        doc = JSON.parse(receiptText);
      } catch {
        throw new SandboxError("invalid_request", `Invalid JSON in --receipt file "${flags.receipt}".`);
      }

      const lockdownReceipt = doc?.receipt ?? doc?.lockdownReceipt;
      if (!hasConfidentialRoots && lockdownReceipt?.payload?.lockdownVersion === 1 && doc?.guestPublicKeyPem !== undefined) {
        const expectedGuestSha =
          typeof flags["guest-pubkey-sha256"] === "string" ? flags["guest-pubkey-sha256"].trim().toLowerCase() : null;
        let pinnedFileSha = null;
        if (typeof flags["guest-pubkey-file"] === "string") {
          const pinnedPem = readBoundedRegularFile(flags["guest-pubkey-file"], {
            label: "--guest-pubkey-file",
            maxBytes: MAX_KEY_FILE_BYTES,
          });
          try {
            pinnedFileSha = computePublicKeySha256(pinnedPem);
          } catch {
            const invalidPin = {
              ok: false,
              tier: "standard-encrypted",
              valid: false,
              guestPubkeyPinned: true,
              reason: "invalid_pinned_guest_key",
            };
            writeOut(io, invalidPin, asJson, formatAttestationResult(targetId, invalidPin));
            return 1;
          }
        }
        const guestPubkeyPinned = Boolean(expectedGuestSha || pinnedFileSha);
        if (typeof doc.guestPublicKeyPem !== "string" || !doc.guestPublicKeyPem.trim()) {
          const badKey = {
            ok: false,
            tier: "standard-encrypted",
            valid: false,
            guestPubkeyPinned,
            reason: "invalid_guest_key",
          };
          writeOut(io, badKey, asJson, formatAttestationResult(targetId, badKey));
          return 1;
        }
        if (guestPubkeyPinned) {
          let actualSha;
          try {
            actualSha = computePublicKeySha256(doc.guestPublicKeyPem);
          } catch {
            const badKey = {
              ok: false,
              tier: "standard-encrypted",
              valid: false,
              guestPubkeyPinned,
              reason: "invalid_guest_key",
            };
            writeOut(io, badKey, asJson, formatAttestationResult(targetId, badKey));
            return 1;
          }
          if (
            (expectedGuestSha && actualSha !== expectedGuestSha) ||
            (pinnedFileSha && actualSha !== pinnedFileSha)
          ) {
            const mismatch = {
              ok: false,
              tier: "standard-encrypted",
              valid: false,
              guestPubkeyPinned,
              reason: "guest_pubkey_pin_mismatch",
            };
            writeOut(io, mismatch, asJson, formatAttestationResult(targetId, mismatch));
            return 1;
          }
        }
        const res = verifySignedLockdownReceipt(lockdownReceipt, doc.guestPublicKeyPem, {
          instanceId: targetId,
          accessdSha256: typeof flags["accessd-sha256"] === "string" ? flags["accessd-sha256"].trim().toLowerCase() : undefined,
        });
        const payload = { ok: res.valid, tier: "standard-encrypted", guestPubkeyPinned, ...res };
        writeOut(io, payload, asJson, formatAttestationResult(targetId, payload));
        return res.valid ? 0 : 1;
      }

      const amdRoots =
        typeof flags["amd-root"] === "string"
          ? [readBoundedRegularFile(flags["amd-root"], { label: "--amd-root", maxBytes: MAX_KEY_FILE_BYTES })]
          : [];
      const intelRoots =
        typeof flags["intel-root"] === "string"
          ? [readBoundedRegularFile(flags["intel-root"], { label: "--intel-root", maxBytes: MAX_KEY_FILE_BYTES })]
          : [];
      const releaseKeys =
        typeof flags["release-key"] === "string"
          ? [readBoundedRegularFile(flags["release-key"], { label: "--release-key", maxBytes: MAX_KEY_FILE_BYTES })]
          : [];
      const res = verifyConfidentialReceipt({
        receipt: doc,
        trustedAmdRootsPem: amdRoots,
        trustedIntelRootsPem: intelRoots,
        trustedReleasePublicKeysPem: releaseKeys,
        expectedInstanceId: targetId,
      });
      const payload = { ok: res.valid, ...res };
      writeOut(io, payload, asJson, formatAttestationResult(targetId, payload));
      return res.valid ? 0 : 1;
    }

    if (cmd === "stop" || cmd === "destroy") {
      const targetId = positionals[1];
      assertAllowedFlags(flags, COMMAND_ALLOWED_FLAGS[cmd], cmd);
      assertNoExtraPositionals(positionals, 2, `hivra-sandbox ${cmd} <id> [--provider <provider>]`);
      if (!targetId) throw new SandboxError("invalid_request", `Usage: hivra-sandbox ${cmd} <id> [--provider <provider>]`);
      if (cmd === "destroy" && flags["crypto-shred"] && flags["no-crypto-shred"]) {
        throw new SandboxError("invalid_request", "Cannot pass both --crypto-shred and --no-crypto-shred.");
      }
      const driver = registry.get(String(flags.provider || "hivra-cloud"));
      if (cmd === "stop") {
        await driver.stop({ instanceId: targetId, providerResourceId: targetId });
        writeOut(io, { ok: true, status: "stopped", instanceId: targetId }, asJson, [
          `Stopped sandbox ${targetId}`,
        ]);
        return 0;
      }
      const receipt = await driver.destroy(
        { instanceId: targetId, providerResourceId: targetId },
        { cryptoShred: !flags["no-crypto-shred"] },
      );
      writeOut(io, { ok: true, destroy: receipt }, asJson);
      return 0;
    }

    throw new SandboxError("unknown_command", `Unknown command "${cmd}". Run "hivra-sandbox --help".`);
  } catch (err) {
    const code = err instanceof SandboxError ? err.code : "cli_error";
    const message = err instanceof Error ? err.message : String(err);
    writeCliError(io, asJson, code, message);
    return code === "invalid_request" || code === "unknown_command" ? 2 : 1;
  }
}
