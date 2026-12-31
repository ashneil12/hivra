#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createCapabilityBroker,
  DEFAULT_DENIED_PATH_SEGMENTS,
} from "../services/hivra-cli/src/capability-broker.mjs";
import {
  createEgressAllowlistProxy,
  DEFAULT_AGENT_EGRESS_ALLOWLIST,
  isDomainAllowed,
  isReservedOrPrivateAddress,
} from "../services/hivra-cli/src/egress-proxy.mjs";
import { REDACTED_MASK, SecretRedactor } from "../services/hivra-cli/src/redactor.mjs";

export const VAULT_HELP_TEXT = [
  "hivra-vault - Secret redaction, capability-scoped path broker, and egress allowlist proxy CLI",
  "",
  "Usage:",
  "  hivra-vault redact [--text <str> | --file <path>] [--secret <val>]... [--secret-env <VAR>]... [--from-env] [--json]",
  "  hivra-vault check-path <path> [--root <dir>]... [--allow-env] [--capability <name>] [--allow-capability <list>] [--strict] [--json]",
  "  hivra-vault check-egress <host-or-url> [--allow <domain,...>] [--strict] [--json]",
  "  hivra-vault proxy [--host <127.0.0.1>] [--port <0..65535>] [--allow <domain,...>]",
  "                    [--http-ports <80,...>] [--connect-ports <443,...>] [--json]",
  "  hivra-vault --version",
  "  hivra-vault --help",
  "",
  "Commands:",
  "  redact        Scrub tokens, PEM private keys, URL credentials, headers, and known secrets from text, files, or stdin",
  "  check-path    Evaluate a path against the capability broker (blocks .env, .ssh, .aws, .hivra credentials, and root escapes)",
  "  check-egress  Evaluate a hostname, IP, or URL against the domain allowlist and private/loopback SSRF guard",
  "  proxy         Start a local HTTP/CONNECT domain-allowlist egress proxy with DNS-rebinding SSRF blocks (Ctrl+C to stop)",
  "",
  "Self-host free with zero account, or skip setup on Hivra Cloud: https://hivra.cloud",
  "",
].join("\n");

const VALUE_FLAGS = new Set([
  "text",
  "file",
  "secret",
  "secret-env",
  "root",
  "capability",
  "allow-capability",
  "allow",
  "host",
  "port",
  "http-ports",
  "connect-ports",
]);

const REPEATABLE_FLAGS = new Set(["secret", "secret-env", "root", "allow"]);
const FREE_TEXT_FLAGS = new Set(["text", "secret"]);

const BOOLEAN_FLAGS = new Set(["json", "help", "version", "from-env", "allow-env", "strict"]);

function readVaultVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (typeof pkg?.version === "string" && pkg.version.trim()) return pkg.version.trim();
  } catch {
    // Fall back to default version when run outside staged package layout.
  }
  return "0.1.0";
}

export function parseVaultArgs(argv) {
  const positionals = [];
  const flags = {};
  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "-h" || token === "--help") {
      flags.help = true;
      continue;
    }
    if (token === "-v" || token === "--version") {
      flags.version = true;
      continue;
    }
    if (!token.startsWith("--")) {
      if (token.startsWith("-")) {
        throw new Error(`Unknown flag "${token}". Run "hivra-vault --help" for usage.`);
      }
      positionals.push(token);
      continue;
    }
    const eqIdx = token.indexOf("=");
    const key = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      if (eqIdx >= 0) {
        throw new Error(`Flag "--${key}" does not take a value.`);
      }
      flags[key] = true;
      continue;
    }
    if (VALUE_FLAGS.has(key)) {
      const value = eqIdx >= 0 ? token.slice(eqIdx + 1) : argv[i + 1];
      const looksLikeFlag =
        eqIdx < 0 &&
        typeof value === "string" &&
        (FREE_TEXT_FLAGS.has(key)
          ? value === "-h" || value === "-v" || /^--[a-zA-Z][a-zA-Z0-9-]*$/.test(value)
          : value.startsWith("-"));
      if (value === undefined || value.trim() === "" || looksLikeFlag) {
        throw new Error(`Missing or empty value for "--${key}".`);
      }
      if (eqIdx < 0) i += 1;
      if (REPEATABLE_FLAGS.has(key)) {
        if (!Array.isArray(flags[key])) flags[key] = [];
        flags[key].push(value);
      } else {
        flags[key] = value;
      }
      continue;
    }
    throw new Error(`Unknown flag "--${key}". Run "hivra-vault --help" for usage.`);
  }
  return { positionals, flags };
}

function parseIntRange(raw, label, { min = 0, max = 65535 } = {}) {
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --${label} "${raw}": expected integer between ${min} and ${max}.`);
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`Invalid --${label} "${raw}": expected integer between ${min} and ${max}.`);
  }
  return n;
}

function parsePortList(raw, label) {
  const parts = String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`Invalid --${label} "${raw}": expected comma-separated port numbers (1..65535).`);
  }
  return parts.map((p) => parseIntRange(p, label, { min: 1, max: 65535 }));
}

function parseCsvList(values) {
  if (!values) return [];
  const arr = Array.isArray(values) ? values : [values];
  return arr
    .flatMap((v) => String(v).split(","))
    .map((s) => s.trim())
    .filter(Boolean);
}

function extractHostFromTarget(rawTarget) {
  const trimmed = String(rawTarget || "").trim();
  if (!trimmed) {
    throw new Error("Target host or URL cannot be empty.");
  }
  if (/[\s\0]/.test(trimmed)) {
    throw new Error(`Invalid target "${trimmed}": whitespace and control characters are not allowed.`);
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !net.isIPv6(trimmed)) {
    const schemeMatch = trimmed.match(/^([a-z][a-z0-9+.-]*):/i);
    const scheme = schemeMatch ? `${schemeMatch[1].toLowerCase()}:` : "";
    const looksLikeHostPort = !trimmed.includes("://") && /^[^/:?#]+:\d{1,5}$/.test(trimmed);
    if (!looksLikeHostPort) {
      if (scheme !== "http:" && scheme !== "https:") {
        throw new Error(`Unsupported URL scheme "${scheme}": only http:// and https:// targets are supported.`);
      }
      if (!/^https?:\/\//i.test(trimmed)) {
        throw new Error(`Invalid URL "${trimmed}": expected http:// or https://.`);
      }
      let parsed;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new Error(`Invalid URL "${trimmed}".`);
      }
      if (!parsed.hostname) {
        throw new Error(`URL "${trimmed}" does not contain a hostname.`);
      }
      return parsed.hostname;
    }
  }
  if (/[/?#@]/.test(trimmed)) {
    throw new Error(`Invalid host target "${trimmed}": use a bare hostname/IP or full http(s):// URL.`);
  }
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1) {
      throw new Error(`Invalid bracketed IPv6 target "${trimmed}".`);
    }
    const afterBracket = trimmed.slice(closeIdx + 1);
    if (afterBracket && !/^:\d{1,5}$/.test(afterBracket)) {
      throw new Error(`Invalid bracketed host target "${trimmed}".`);
    }
    const inside = trimmed.slice(1, closeIdx);
    if (!net.isIPv6(inside)) {
      throw new Error(`Invalid IPv6 literal "${trimmed}".`);
    }
    let parsed;
    try {
      parsed = new URL(`http://${trimmed}`);
    } catch {
      throw new Error(`Invalid IPv6 target "${trimmed}".`);
    }
    return parsed.hostname;
  }
  if (net.isIPv6(trimmed)) {
    let parsed;
    try {
      parsed = new URL(`http://[${trimmed}]`);
    } catch {
      throw new Error(`Invalid IPv6 target "${trimmed}".`);
    }
    return parsed.hostname;
  }
  let parsed;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    throw new Error(`Invalid host target "${trimmed}".`);
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid host target "${trimmed}".`);
  }
  return parsed.hostname;
}

function readStreamUtf8(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8")));
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.on("error", reject);
  });
}

function writeOut(stdout, json, payload, lines) {
  if (json) {
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    stdout.write(`${lines.join("\n")}\n`);
  }
}

function writeErr(stdout, stderr, json, cmd, message) {
  try {
    if (json) {
      stdout.write(`${JSON.stringify({ ok: false, command: cmd, error: message }, null, 2)}\n`);
    } else {
      stderr.write(`Error: ${message}\n`);
    }
  } catch {
    if (json) {
      try {
        stderr.write(`Error: ${message}\n`);
      } catch {
        // Ignore broken pipe on stderr.
      }
    }
  }
}

export async function runVaultCli(
  argv,
  { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env } = {},
) {
  const wantsJson = Array.isArray(argv) && argv.includes("--json");
  let parsed;
  try {
    parsed = parseVaultArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeErr(stdout, stderr, wantsJson, "parse", message);
    return 2;
  }

  const { positionals, flags } = parsed;
  const rawCmd = positionals[0] || "help";
  const aliasMap = {
    scrub: "redact",
    path: "check-path",
    egress: "check-egress",
  };
  const cmd = aliasMap[rawCmd] || rawCmd;
  const json = Boolean(flags.json);

  if (flags.version || cmd === "version") {
    const version = readVaultVersion();
    writeOut(stdout, json, { ok: true, command: "version", data: { name: "hivra-vault", version } }, [
      `hivra-vault v${version}`,
    ]);
    return 0;
  }

  if (flags.help || cmd === "help") {
    stdout.write(VAULT_HELP_TEXT);
    return 0;
  }

  try {
    if (cmd === "redact") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}. Pass --text <str>, --file <path>, or pipe stdin.`);
      }
      if (flags.text !== undefined && flags.file !== undefined) {
        throw new Error("Pass either --text or --file, not both.");
      }

      const knownSecrets = [];
      for (const s of flags.secret || []) {
        const val = String(s);
        if (val.length < 6) {
          throw new Error("Invalid --secret value: must be at least 6 characters.");
        }
        knownSecrets.push(val);
      }
      for (const envName of flags["secret-env"] || []) {
        if (!/^[A-Z_][A-Z0-9_]*$/.test(envName)) {
          throw new Error(`Invalid --secret-env "${envName}": expected an uppercase env variable name.`);
        }
        const val = String(env?.[envName] || "");
        if (!val) {
          throw new Error(`Environment variable "${envName}" is not set or empty.`);
        }
        if (val.length < 6) {
          throw new Error(`Environment variable "${envName}" must be at least 6 characters for --secret-env.`);
        }
        knownSecrets.push(val);
      }

      let rawInput = "";
      if (flags.text !== undefined) {
        rawInput = String(flags.text);
      } else if (flags.file !== undefined) {
        rawInput = readFileSync(path.resolve(String(flags.file)), "utf8");
      } else if (stdin && !stdin.isTTY) {
        rawInput = await readStreamUtf8(stdin);
      } else {
        throw new Error('No input provided. Pass --text "<text>", --file <path>, or pipe stdin.');
      }

      let redactor;
      if (flags["from-env"]) {
        const envRedactor = SecretRedactor.fromEnv(env);
        redactor = new SecretRedactor([...envRedactor.knownSecrets, ...knownSecrets]);
      } else {
        redactor = new SecretRedactor(knownSecrets);
      }

      const redacted = redactor.redactText(rawInput);
      const maskCount = redacted.split(REDACTED_MASK).length - 1;
      const changed = redacted !== rawInput;
      const data = { redacted, changed, maskCount };

      writeOut(stdout, json, { ok: true, command: "redact", data }, [redacted]);
      return 0;
    }

    if (cmd === "check-path") {
      if (positionals.length !== 2) {
        throw new Error('Usage: hivra-vault check-path <path> [--root <dir>]... [--allow-env] [--strict] [--json]');
      }
      const targetPath = positionals[1];
      const allowedRoots = Array.isArray(flags.root) ? flags.root : [];
      const allowedCapabilities =
        flags["allow-capability"] !== undefined ? parseCsvList(flags["allow-capability"]) : null;

      const broker = createCapabilityBroker({
        allowedRoots,
        requireAllowedRoots: allowedRoots.length > 0,
        denyEnvFiles: !flags["allow-env"],
        allowedCapabilities,
      });

      const pathDecision = broker.checkPath(targetPath);
      const capDecision = flags.capability ? broker.checkCapability(String(flags.capability)) : null;
      const allowed = Boolean(pathDecision.allowed && (!capDecision || capDecision.allowed));
      const reason = !pathDecision.allowed ? pathDecision.reason : capDecision && !capDecision.allowed ? capDecision.reason : null;

      const data = {
        path: targetPath,
        resolvedPath: pathDecision.resolvedPath,
        allowed,
        reason,
        allowedRoots,
        deniedDefaultSegments: DEFAULT_DENIED_PATH_SEGMENTS,
        ...(capDecision ? { capability: String(flags.capability), capabilityAllowed: capDecision.allowed } : {}),
      };

      const lines = [
        `Path check: ${allowed ? "ALLOWED" : "DENIED"}`,
        `  Target:   ${targetPath}`,
        ...(pathDecision.resolvedPath ? [`  Resolved: ${pathDecision.resolvedPath}`] : []),
        ...(reason ? [`  Reason:   ${reason}`] : []),
      ];
      writeOut(stdout, json, { ok: true, command: "check-path", data }, lines);
      return flags.strict && !allowed ? 1 : 0;
    }

    if (cmd === "check-egress") {
      if (positionals.length !== 2) {
        throw new Error("Usage: hivra-vault check-egress <host-or-url> [--allow <domain,...>] [--strict] [--json]");
      }
      const rawTarget = positionals[1];
      const host = extractHostFromTarget(rawTarget);
      let allowedDomains;
      if (flags.allow !== undefined) {
        const customAllow = parseCsvList(flags.allow);
        if (customAllow.length === 0) {
          throw new Error("Invalid --allow: provide at least one non-empty domain pattern.");
        }
        allowedDomains = customAllow;
      } else {
        allowedDomains = [...DEFAULT_AGENT_EGRESS_ALLOWLIST];
      }
      const isPrivateOrReserved = isReservedOrPrivateAddress(host);
      const domainAllowed = isDomainAllowed(host, allowedDomains);
      const allowed = !isPrivateOrReserved && domainAllowed;
      const reason = isPrivateOrReserved
        ? "private_or_reserved_blocked"
        : !domainAllowed
          ? "domain_not_in_allowlist"
          : null;

      const data = {
        target: rawTarget,
        host,
        allowed,
        reason,
        isPrivateOrReserved,
        domainAllowed,
        allowedDomains,
      };
      const lines = [
        `Egress check: ${allowed ? "ALLOWED" : "BLOCKED"}`,
        `  Target: ${rawTarget} (host: ${host})`,
        `  SSRF guard: ${isPrivateOrReserved ? "blocked private/reserved address" : "public target"}`,
        `  Allowlist:  ${domainAllowed ? "matched" : "not in allowlist"}`,
        ...(reason ? [`  Reason:     ${reason}`] : []),
      ];
      writeOut(stdout, json, { ok: true, command: "check-egress", data }, lines);
      return flags.strict && !allowed ? 1 : 0;
    }

    if (cmd === "proxy") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}. Run "hivra-vault --help" for usage.`);
      }
      const host = flags.host !== undefined ? String(flags.host).trim() : "127.0.0.1";
      const port = flags.port !== undefined ? parseIntRange(flags.port, "port", { min: 0, max: 65535 }) : 0;
      let allowedDomains;
      if (flags.allow !== undefined) {
        const customAllow = parseCsvList(flags.allow);
        if (customAllow.length === 0) {
          throw new Error("Invalid --allow: provide at least one non-empty domain pattern.");
        }
        allowedDomains = customAllow;
      } else {
        allowedDomains = [...DEFAULT_AGENT_EGRESS_ALLOWLIST];
      }
      const allowedHttpPorts =
        flags["http-ports"] !== undefined ? parsePortList(flags["http-ports"], "http-ports") : [80];
      const allowedConnectPorts =
        flags["connect-ports"] !== undefined ? parsePortList(flags["connect-ports"], "connect-ports") : [443];

      const proxy = createEgressAllowlistProxy({
        allowedDomains,
        allowedHttpPorts,
        allowedConnectPorts,
        onEvent: (ev) => {
          if (!json) {
            try {
              stderr.write(
                `[egress] ${ev.allowed ? "ALLOW" : "BLOCK"} ${ev.method} ${ev.host}:${ev.port}${ev.reason ? ` (${ev.reason})` : ""}\n`,
              );
            } catch {
              // Ignore broken pipe on event log.
            }
          }
        },
      });

      const bound = await proxy.listen(port, host);
      const urlHost = bound.host.includes(":") && !bound.host.startsWith("[") ? `[${bound.host}]` : bound.host;
      const info = {
        host: bound.host,
        port: bound.port,
        proxyUrl: `http://${urlHost}:${bound.port}`,
        allowedDomains,
        allowedHttpPorts,
        allowedConnectPorts,
      };

      let cleanupShutdownListeners = () => {};
      const waitForShutdown = new Promise((resolve) => {
        let stopping = false;
        const shutdown = () => {
          if (stopping) return;
          stopping = true;
          process.off("SIGINT", shutdown);
          process.off("SIGTERM", shutdown);
          Promise.resolve()
            .then(() => proxy.close())
            .catch(() => {})
            .finally(() => resolve());
        };
        cleanupShutdownListeners = () => {
          process.off("SIGINT", shutdown);
          process.off("SIGTERM", shutdown);
        };
        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);
      });

      try {
        writeOut(
          stdout,
          json,
          { ok: true, command: "proxy", status: "running", data: info },
          [
            `Hivra Vault egress proxy listening on ${info.proxyUrl}`,
            `  Allowed domains: ${allowedDomains.join(", ")}`,
            `  Allowed ports:   HTTP [${allowedHttpPorts.join(", ")}], CONNECT [${allowedConnectPorts.join(", ")}]`,
            `  SSRF protection: private, loopback, link-local, and metadata IPs blocked`,
            `Press Ctrl+C to stop.`,
          ],
        );
      } catch (err) {
        cleanupShutdownListeners();
        await proxy.close().catch(() => {});
        throw err;
      }

      await waitForShutdown;
      return 0;
    }

    writeErr(stdout, stderr, json, cmd, `Unknown command "${cmd}". Run "hivra-vault --help" for usage.`);
    return 2;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeErr(stdout, stderr, json, cmd, message);
    return 2;
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isExecutedDirectly()) {
  const ignoreEpipe = (err) => {
    if (err && err.code === "EPIPE") {
      process.exitCode = 0;
      return;
    }
    throw err;
  };
  process.stdout.on("error", ignoreEpipe);
  process.stderr.on("error", ignoreEpipe);
  runVaultCli(process.argv.slice(2))
    .then((code) => {
      if (typeof code === "number" && code !== 0) {
        process.exitCode = code;
      }
    })
    .catch((err) => {
      try {
        process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      } catch {
        // Ignore broken pipe on stderr.
      }
      process.exitCode = 2;
    });
}
