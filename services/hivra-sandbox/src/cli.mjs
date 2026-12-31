import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDefaultProviderRegistry } from "./providers/index.mjs";
import { assertConfidentialSupported, SandboxError } from "./driver.mjs";
import {
  BREAK_GLASS_DEFAULT_TTL_SECONDS,
  parseDurationSeconds,
  redactSecrets,
  validateScopes,
} from "./crypto/break-glass.mjs";
import { computePublicKeySha256, verifyAuditChain } from "./crypto/audit-chain.mjs";
import { describeTierGuarantees, verifyConfidentialReceipt } from "./crypto/attestation.mjs";
import { verifySignedLockdownReceipt } from "./guest/accessd-bundle.mjs";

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
  "  hivra-sandbox create --provider <hetzner|aws|gcp|digitalocean|proxmox|hivra-cloud> [--confidential sev-snp|tdx] [--ephemeral-shred] [--name <name>] [--json]",
  "  hivra-sandbox access grant <id> --scope <scopes> [--ttl 30m] --for <label> --reason <reason> [--provider hivra-cloud] [--json]",
  "  hivra-sandbox access list <id> [--provider hivra-cloud] [--json]",
  "  hivra-sandbox access revoke <grant-id> [--provider hivra-cloud] [--accessd-url <url>] [--json]",
  "  hivra-sandbox access log <id> [--verify --guest-pubkey-file <pem>] [--provider hivra-cloud] [--accessd-url <url>] [--json]",
  "  hivra-sandbox audit verify <id> --log <file> --guest-pubkey-file <pem> [--json]",
  "  hivra-sandbox attestation verify <id> --receipt <file> [--guest-pubkey-sha256 <hex>] [--accessd-sha256 <hex>] [--amd-root <pem>] [--intel-root <pem>] [--release-key <pem>] [--json]",
  "  hivra-sandbox stop <id> --provider <provider> [--json]",
  "  hivra-sandbox destroy <id> --provider <provider> [--crypto-shred|--no-crypto-shred] [--json]",
  "  hivra-sandbox --version",
  "  hivra-sandbox --help",
].join("\n");

export function parseArgv(argv) {
  const positionals = [];
  const flags = {};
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

function writeOut(io, payload, asJson, humanLines = null) {
  if (asJson) {
    io.stdout(`${JSON.stringify(payload)}\n`);
  } else if (Array.isArray(humanLines)) {
    io.stdout(`${humanLines.join("\n")}\n`);
  } else if (typeof payload === "string") {
    io.stdout(`${payload}\n`);
  } else {
    io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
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
    const lines = [
      `Attestation: VALID (${res.tier || res.hardware || "verified"})`,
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
  const wantsJson = rawArgv.includes("--json");

  let parsed;
  try {
    parsed = parseArgv(rawArgv);
  } catch (err) {
    const code = err instanceof SandboxError ? err.code : "invalid_request";
    const message = redactSecrets(err instanceof Error ? err.message : String(err));
    if (wantsJson) {
      io.stdout(`${JSON.stringify({ ok: false, code, error: message })}\n`);
    } else {
      io.stderr(`${code}: ${message}\n`);
    }
    return 2;
  }

  const { positionals, flags } = parsed;
  const asJson = Boolean(flags.json);
  const cmd = positionals[0];

  if (flags.version || flags.v || cmd === "version") {
    if (cmd === "version" && positionals.length > 1) {
      const message = `Unexpected extra argument(s): ${positionals.slice(1).join(" ")}. Usage: hivra-sandbox --version [--json]`;
      if (asJson) {
        io.stdout(`${JSON.stringify({ ok: false, code: "invalid_request", error: message })}\n`);
      } else {
        io.stderr(`invalid_request: ${message}\n`);
      }
      return 2;
    }
    const version = readPackageVersion();
    writeOut(io, { ok: true, name: "hivra-sandbox", version }, asJson, [`hivra-sandbox v${version}`]);
    return 0;
  }

  if (!cmd || cmd === "help" || flags.help || flags.h) {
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

  try {
    if (cmd === "providers") {
      assertNoExtraPositionals(positionals, 1, "hivra-sandbox providers [--json]");
      const providers = registry.list();
      writeOut(io, { ok: true, providers }, asJson, formatProvidersTable(providers));
      return 0;
    }

    if (cmd === "tiers") {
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
      assertNoExtraPositionals(
        positionals,
        1,
        "hivra-sandbox create --provider <provider> [--confidential sev-snp|tdx] [--ephemeral-shred] [--name <name>] [--json]",
      );
      const providerName = String(flags.provider || "hivra-cloud");
      const driver = registry.get(providerName);
      const confidentialMode = assertConfidentialSupported(driver, flags.confidential);
      const handle = await driver.create({
        name: typeof flags.name === "string" ? flags.name : undefined,
        confidentialMode,
        ephemeralShred: Boolean(flags["ephemeral-shred"]),
        accessdSha256: typeof flags["accessd-sha256"] === "string" ? flags["accessd-sha256"] : undefined,
        controlPlanePublicKeyPem:
          typeof flags["cp-pubkey-file"] === "string"
            ? fs.readFileSync(flags["cp-pubkey-file"], "utf8")
            : undefined,
        enrollmentUrl: typeof flags["enrollment-url"] === "string" ? flags["enrollment-url"] : undefined,
      });
      writeOut(io, { ok: true, sandbox: handle }, asJson);
      return 0;
    }

    if (cmd === "access") {
      const sub = positionals[1];
      const targetId = positionals[2];
      assertNoExtraPositionals(positionals, 3, "hivra-sandbox access <grant|list|revoke|log> <id> [options]");
      const providerName = String(flags.provider || "hivra-cloud");

      if (sub !== "grant" && sub !== "list" && sub !== "revoke" && sub !== "log") {
        throw new SandboxError(
          "invalid_request",
          `Unknown access subcommand "${String(sub)}". Expected grant, list, revoke, or log.`,
        );
      }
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
            ? fs.readFileSync(flags["guest-pubkey-file"], "utf8")
            : undefined,
      };

      if (sub === "grant") {
        const scopes = validateScopes(String(flags.scope || "").split(",").filter(Boolean));
        const ttlSeconds = parseDurationSeconds(flags.ttl ?? BREAK_GLASS_DEFAULT_TTL_SECONDS);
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
      if (sub !== "verify") {
        throw new SandboxError("invalid_request", `Unknown audit subcommand "${String(sub)}". Expected verify.`);
      }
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
      const rawLog = JSON.parse(fs.readFileSync(flags.log, "utf8"));
      const entries = Array.isArray(rawLog) ? rawLog : rawLog?.entries;
      const guestPubkeyPem = fs.readFileSync(flags["guest-pubkey-file"], "utf8");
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
      if (sub !== "verify") {
        throw new SandboxError(
          "invalid_request",
          `Unknown attestation subcommand "${String(sub)}". Expected verify.`,
        );
      }
      if (!targetId) {
        throw new SandboxError("invalid_request", "Usage: hivra-sandbox attestation verify <id> --receipt <file>");
      }
      if (typeof flags.receipt !== "string") {
        throw new SandboxError("invalid_request", "--receipt <file> is required for offline attestation verification.");
      }
      const doc = JSON.parse(fs.readFileSync(flags.receipt, "utf8"));
      const hasConfidentialRoots =
        typeof flags["amd-root"] === "string" ||
        typeof flags["intel-root"] === "string" ||
        typeof flags["release-key"] === "string";

      const lockdownReceipt = doc?.receipt ?? doc?.lockdownReceipt;
      if (!hasConfidentialRoots && lockdownReceipt?.payload?.lockdownVersion === 1 && doc?.guestPublicKeyPem) {
        const expectedGuestSha =
          typeof flags["guest-pubkey-sha256"] === "string" ? flags["guest-pubkey-sha256"].trim().toLowerCase() : null;
        if (expectedGuestSha) {
          const actualSha = computePublicKeySha256(doc.guestPublicKeyPem);
          if (actualSha !== expectedGuestSha) {
            const mismatch = {
              ok: false,
              tier: "standard-encrypted",
              valid: false,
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
        const payload = { ok: res.valid, tier: "standard-encrypted", ...res };
        writeOut(io, payload, asJson, formatAttestationResult(targetId, payload));
        return res.valid ? 0 : 1;
      }

      const amdRoots = typeof flags["amd-root"] === "string" ? [fs.readFileSync(flags["amd-root"], "utf8")] : [];
      const intelRoots = typeof flags["intel-root"] === "string" ? [fs.readFileSync(flags["intel-root"], "utf8")] : [];
      const releaseKeys = typeof flags["release-key"] === "string" ? [fs.readFileSync(flags["release-key"], "utf8")] : [];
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
      assertNoExtraPositionals(positionals, 2, `hivra-sandbox ${cmd} <id> --provider <provider>`);
      if (!targetId) throw new SandboxError("invalid_request", `Usage: hivra-sandbox ${cmd} <id> --provider <provider>`);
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
    const message = redactSecrets(err instanceof Error ? err.message : String(err));
    if (asJson) {
      io.stdout(`${JSON.stringify({ ok: false, code, error: message })}\n`);
    } else {
      io.stderr(`${code}: ${message}\n`);
    }
    return code === "invalid_request" || code === "unknown_command" ? 2 : 1;
  }
}
