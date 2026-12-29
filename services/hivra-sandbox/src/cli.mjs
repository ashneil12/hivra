import fs from "node:fs";
import { createDefaultProviderRegistry } from "./providers/index.mjs";
import { assertConfidentialSupported, SandboxError } from "./driver.mjs";
import {
  BREAK_GLASS_DEFAULT_TTL_SECONDS,
  parseDurationSeconds,
  redactSecrets,
  validateScopes,
} from "./crypto/break-glass.mjs";
import { computePublicKeySha256 } from "./crypto/audit-chain.mjs";
import { verifyConfidentialReceipt } from "./crypto/attestation.mjs";
import { verifySignedLockdownReceipt } from "./guest/accessd-bundle.mjs";

const BOOLEAN_FLAGS = new Set(["json", "help", "h", "verify", "ephemeral-shred", "crypto-shred"]);

export const CLI_HELP_TEXT = [
  "hivra-sandbox: encrypted cloud computers and isolated cloud sandboxes with zero standing operator access",
  "",
  "Usage:",
  "  hivra-sandbox providers [--json]",
  "  hivra-sandbox create --provider <hetzner|aws|gcp|digitalocean|proxmox|hivra-cloud> [--confidential sev-snp|tdx] [--ephemeral-shred] [--name <name>] [--json]",
  "  hivra-sandbox access grant <id> --scope <scopes> [--ttl 30m] --for <label> --reason <reason> [--provider hivra-cloud] [--json]",
  "  hivra-sandbox access list <id> [--provider hivra-cloud] [--json]",
  "  hivra-sandbox access revoke <grant-id> [--provider hivra-cloud] [--accessd-url <url>] [--json]",
  "  hivra-sandbox access log <id> [--verify --guest-pubkey-file <pem>] [--provider hivra-cloud] [--accessd-url <url>] [--json]",
  "  hivra-sandbox attestation verify <id> --receipt <file> [--guest-pubkey-sha256 <hex>] [--accessd-sha256 <hex>] [--amd-root <pem>] [--intel-root <pem>] [--release-key <pem>] [--json]",
  "  hivra-sandbox stop <id> --provider <provider> [--json]",
  "  hivra-sandbox destroy <id> --provider <provider> [--crypto-shred] [--json]",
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
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 2) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith("--")) {
            flags[key] = next;
            i += 1;
          } else {
            flags[key] = true;
          }
        }
      }
    } else if (token === "-h") {
      flags.h = true;
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function writeOut(io, payload, asJson) {
  if (asJson) {
    io.stdout(`${JSON.stringify(payload)}\n`);
  } else if (typeof payload === "string") {
    io.stdout(`${payload}\n`);
  } else {
    io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
  }
}

export async function runCli(argv, deps = {}) {
  const io = deps.io || {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
  };
  const env = deps.env || process.env;
  const registry = deps.registry || createDefaultProviderRegistry({
    hetzner: { apiToken: env.HETZNER_API_TOKEN },
    aws: { authHeader: env.AWS_AUTH_HEADER, region: env.AWS_REGION },
    gcp: { accessToken: env.GCP_ACCESS_TOKEN, project: env.GCP_PROJECT, zone: env.GCP_ZONE },
    digitalocean: { apiToken: env.DIGITALOCEAN_API_TOKEN },
    proxmox: { apiToken: env.PROXMOX_API_TOKEN, baseUrl: env.PROXMOX_BASE_URL, node: env.PROXMOX_NODE },
    "hivra-cloud": { apiKey: env.HIVRA_API_KEY, baseUrl: env.HIVRA_API_URL },
  });

  const { positionals, flags } = parseArgv(argv);
  const asJson = Boolean(flags.json);
  const cmd = positionals[0];

  if (!cmd || cmd === "help" || flags.help || flags.h) {
    writeOut(io, asJson ? { ok: true, help: CLI_HELP_TEXT } : CLI_HELP_TEXT, asJson);
    return 0;
  }

  try {
    if (cmd === "providers") {
      const providers = registry.list();
      writeOut(io, { ok: true, providers }, asJson);
      return 0;
    }

    if (cmd === "create") {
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
      const providerName = String(flags.provider || "hivra-cloud");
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
        if (!targetId) throw new SandboxError("invalid_request", "Usage: hivra-sandbox access grant <id> ...");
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
        if (!targetId) throw new SandboxError("invalid_request", "Usage: hivra-sandbox access list <id>");
        if (typeof driver.listBreakGlass !== "function") {
          throw new SandboxError("capability_unsupported", `Provider "${providerName}" does not support listing grants.`);
        }
        const result = await driver.listBreakGlass(handle);
        writeOut(io, { ok: true, grants: result }, asJson);
        return 0;
      }

      if (sub === "revoke") {
        if (!targetId) throw new SandboxError("invalid_request", "Usage: hivra-sandbox access revoke <grant-id>");
        const result = await driver.revokeBreakGlass(handle, targetId);
        writeOut(io, { ok: true, revocation: result }, asJson);
        return 0;
      }

      if (sub === "log") {
        if (!targetId) throw new SandboxError("invalid_request", "Usage: hivra-sandbox access log <id> [--verify]");
        const result = await driver.readAuditLog(handle, {
          verify: Boolean(flags.verify),
          guestPublicKeyPem: handle.guestPublicKeyPem,
          signedToken: typeof flags.token === "string" ? flags.token : undefined,
        });
        writeOut(io, { ok: true, accessLog: result }, asJson);
        return 0;
      }

      throw new SandboxError(
        "invalid_request",
        `Unknown access subcommand "${String(sub)}". Expected grant, list, revoke, or log.`,
      );
    }

    if (cmd === "attestation" && positionals[1] === "verify") {
      const targetId = positionals[2];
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
            writeOut(io, { ok: false, tier: "standard-encrypted", valid: false, reason: "guest_pubkey_pin_mismatch" }, asJson);
            return 1;
          }
        }
        const res = verifySignedLockdownReceipt(lockdownReceipt, doc.guestPublicKeyPem, {
          instanceId: targetId,
          accessdSha256: typeof flags["accessd-sha256"] === "string" ? flags["accessd-sha256"].trim().toLowerCase() : undefined,
        });
        writeOut(io, { ok: res.valid, tier: "standard-encrypted", ...res }, asJson);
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
      writeOut(io, { ok: res.valid, ...res }, asJson);
      return res.valid ? 0 : 1;
    }

    if (cmd === "stop" || cmd === "destroy") {
      const targetId = positionals[1];
      if (!targetId) throw new SandboxError("invalid_request", `Usage: hivra-sandbox ${cmd} <id> --provider <provider>`);
      const driver = registry.get(String(flags.provider || "hivra-cloud"));
      if (cmd === "stop") {
        await driver.stop({ instanceId: targetId, providerResourceId: targetId });
        writeOut(io, { ok: true, status: "stopped", instanceId: targetId }, asJson);
        return 0;
      }
      const receipt = await driver.destroy(
        { instanceId: targetId, providerResourceId: targetId },
        { cryptoShred: flags["crypto-shred"] !== "false" },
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
    return 1;
  }
}
