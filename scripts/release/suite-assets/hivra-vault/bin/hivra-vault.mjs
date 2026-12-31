#!/usr/bin/env node
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_DENIED_PATH_SEGMENTS,
  createCapabilityBroker,
} from "../services/hivra-cli/src/capability-broker.mjs";
import {
  DEFAULT_AGENT_EGRESS_ALLOWLIST,
  createEgressAllowlistProxy,
  isDomainAllowed,
  isReservedOrPrivateAddress,
} from "../services/hivra-cli/src/egress-proxy.mjs";
import { REDACTED_MASK, SecretRedactor } from "../services/hivra-cli/src/redactor.mjs";

const MAX_INPUT_BYTES = 4 * 1024 * 1024;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

export const VAULT_HELP_TEXT = [
  "hivra-vault - Secret redaction, capability-scoped path broker, and egress allowlist proxy",
  "",
  "Usage:",
  "  hivra-vault redact [--file <path>] [--from-env] [--secret-env <VAR,...>] [--json]",
  "  hivra-vault check-path <path> [--root <dir,...>] [--require-roots]",
  "                         [--capability <name>] [--allow-capability <name,...>] [--json]  (alias: path)",
  "  hivra-vault check-egress <host-or-url> [--allow <domain,...>] [--json]                   (alias: egress)",
  "  hivra-vault proxy [--host <127.0.0.1>] [--port <0..65535>] [--allow <domain,...>]",
  "                    [--connect-ports <443,...>] [--http-ports <80,...>] [--json]",
  "  hivra-vault --version",
  "  hivra-vault --help",
  "",
  "Commands:",
  "  redact        Redact tokens, URL credentials, auth headers, and PEM keys from stdin or --file",
  "  check-path    Check whether a path (and optional capability) is allowed by capability-broker policy",
  "  check-egress  Check whether a hostname, IP, or URL passes SSRF and domain-allowlist rules",
  "  proxy         Start a local HTTP/CONNECT egress allowlist proxy (Ctrl+C to stop cleanly)",
  "",
  "Exit codes:",
  "  0  Command succeeded / policy check allowed",
  "  1  Policy check denied (check-path / check-egress)",
  "  2  Invalid arguments or runtime error",
  "",
].join("\n");

const VALUE_FLAGS = new Set([
  "file",
  "secret-env",
  "root",
  "capability",
  "allow-capability",
  "allow",
  "host",
  "port",
  "connect-ports",
  "http-ports",
]);

const BOOLEAN_FLAGS = new Set(["json", "help", "version", "from-env", "require-roots"]);

function readVaultVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (typeof pkg?.version === "string" && pkg.version.trim()) return pkg.version.trim();
  } catch {}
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
      if (value === undefined || value.trim() === "" || (eqIdx < 0 && value.startsWith("-"))) {
        throw new Error(`Missing or empty value for "--${key}".`);
      }
      if (eqIdx < 0) i += 1;
      flags[key] = value;
      continue;
    }
    throw new Error(`Unknown flag "--${key}". Run "hivra-vault --help" for usage.`);
  }
  return { positionals, flags };
}

function parseCsvList(raw, label) {
  const items = String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) {
    throw new Error(`Invalid --${label}: expected one or more comma-separated values.`);
  }
  return items;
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
  return parseCsvList(raw, label).map((part) => parseIntRange(part, label, { min: 1, max: 65535 }));
}

function readRegularFileBounded(filePath) {
  if (typeof filePath !== "string" || !filePath.trim() || filePath.includes("\0")) {
    throw new Error("Invalid file path.");
  }
  const abs = path.resolve(filePath);
  let st;
  try {
    st = lstatSync(abs);
  } catch (err) {
    throw new Error(`Cannot read file "${filePath}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing non-regular file or symlink: ${filePath}`);
  }
  if (st.size > MAX_INPUT_BYTES) {
    throw new Error(`Input file exceeds maximum allowed size (${MAX_INPUT_BYTES} bytes).`);
  }
  return readFileSync(abs, "utf8");
}

function readStreamBounded(stdin) {
  return new Promise((resolve, reject) => {
    if (!stdin || stdin.isTTY) {
      reject(new Error('No input provided. Pipe text via stdin or pass "--file <path>".'));
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    stdin.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      total += buf.length;
      if (total > MAX_INPUT_BYTES) {
        fail(new Error(`Stdin input exceeds maximum allowed size (${MAX_INPUT_BYTES} bytes).`));
        if (typeof stdin.destroy === "function") stdin.destroy();
        return;
      }
      chunks.push(buf);
    });
    stdin.on("error", fail);
    stdin.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

function extractHostTarget(rawTarget) {
  const trimmed = String(rawTarget || "").trim();
  if (!trimmed || trimmed.includes("\0") || /[\r\n\s]/.test(trimmed)) {
    throw new Error(`Invalid host or URL "${rawTarget}".`);
  }
  if (trimmed.includes("://")) {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Invalid URL "${trimmed}".`);
    }
    if (!parsed.hostname) {
      throw new Error(`URL "${trimmed}" does not contain a hostname.`);
    }
    return {
      input: trimmed,
      host: parsed.hostname,
      protocol: parsed.protocol,
    };
  }
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1) {
      throw new Error(`Invalid bracketed IPv6 host "${trimmed}".`);
    }
    const rest = trimmed.slice(closeIdx + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) {
      throw new Error(`Invalid bracketed IPv6 host "${trimmed}".`);
    }
    return { input: trimmed, host: trimmed.slice(1, closeIdx), protocol: null };
  }
  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon > 0 && firstColon === lastColon) {
    const maybePort = trimmed.slice(lastColon + 1);
    if (/^\d{1,5}$/.test(maybePort)) {
      return { input: trimmed, host: trimmed.slice(0, lastColon), protocol: null };
    }
  }
  return { input: trimmed, host: trimmed, protocol: null };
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
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}. Pass input via stdin or --file <path>.`);
      }
      const extraSecrets = [];
      if (flags["secret-env"] !== undefined) {
        for (const envName of parseCsvList(flags["secret-env"], "secret-env")) {
          if (!ENV_NAME_RE.test(envName)) {
            throw new Error(`Invalid --secret-env "${envName}": expected an uppercase env variable name.`);
          }
          const val = env?.[envName];
          if (typeof val === "string" && val.length > 0) {
            extraSecrets.push(val);
          }
        }
      }
      const baseRedactor = flags["from-env"] ? SecretRedactor.fromEnv(env) : new SecretRedactor();
      const combinedSecrets = [...baseRedactor.knownSecrets, ...extraSecrets];
      const redactor = new SecretRedactor(combinedSecrets);

      const inputText =
        flags.file !== undefined ? readRegularFileBounded(flags.file) : await readStreamBounded(stdin);
      const redactedText = redactor.redactText(inputText);
      const changed = redactedText !== inputText;

      if (json) {
        stdout.write(
          `${JSON.stringify(
            {
              ok: true,
              command: "redact",
              data: {
                changed,
                mask: REDACTED_MASK,
                inputBytes: Buffer.byteLength(inputText, "utf8"),
                outputBytes: Buffer.byteLength(redactedText, "utf8"),
                redactedText,
              },
            },
            null,
            2,
          )}\n`,
        );
      } else {
        stdout.write(redactedText);
      }
      return 0;
    }

    if (cmd === "check-path") {
      if (positionals.length < 2) {
        throw new Error('Missing target path. Usage: hivra-vault check-path <path> [--root <dir,...>] [--json]');
      }
      if (positionals.length > 2) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(2).join(" ")}.`);
      }
      const targetPath = positionals[1];
      const allowedRoots = flags.root !== undefined ? parseCsvList(flags.root, "root") : [];
      const allowedCapabilities =
        flags["allow-capability"] !== undefined ? parseCsvList(flags["allow-capability"], "allow-capability") : null;
      const broker = createCapabilityBroker({
        allowedRoots,
        allowedCapabilities,
        denyEnvFiles: true,
        requireAllowedRoots: Boolean(flags["require-roots"]),
      });
      const pathDecision = broker.checkPath(targetPath);
      const capDecision =
        flags.capability !== undefined ? broker.checkCapability(flags.capability) : { allowed: true, reason: null };
      const allowed = Boolean(pathDecision.allowed && capDecision.allowed);
      const reason = !pathDecision.allowed ? pathDecision.reason : capDecision.reason;
      const data = {
        allowed,
        path: targetPath,
        resolvedPath: pathDecision.resolvedPath,
        reason,
        allowedRoots,
        deniedSegments: DEFAULT_DENIED_PATH_SEGMENTS,
        ...(flags.capability !== undefined
          ? { capability: flags.capability, capabilityAllowed: capDecision.allowed }
          : {}),
      };
      const lines = [
        `Decision: ${allowed ? "ALLOWED" : "DENIED"}`,
        `Path:     ${targetPath}`,
        ...(pathDecision.resolvedPath ? [`Resolved: ${pathDecision.resolvedPath}`] : []),
        ...(reason ? [`Reason:   ${reason}`] : []),
      ];
      writeOut(stdout, json, { ok: allowed, command: "check-path", data }, lines);
      return allowed ? 0 : 1;
    }

    if (cmd === "check-egress") {
      if (positionals.length < 2) {
        throw new Error('Missing target host or URL. Usage: hivra-vault check-egress <host-or-url> [--allow <domain,...>] [--json]');
      }
      if (positionals.length > 2) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(2).join(" ")}.`);
      }
      const parsedTarget = extractHostTarget(positionals[1]);
      const allowedDomains =
        flags.allow !== undefined ? parseCsvList(flags.allow, "allow") : [...DEFAULT_AGENT_EGRESS_ALLOWLIST];
      const reservedOrPrivate = isReservedOrPrivateAddress(parsedTarget.host);
      const domainAllowed = isDomainAllowed(parsedTarget.host, allowedDomains);
      const allowed = !reservedOrPrivate && domainAllowed;
      const reason = reservedOrPrivate
        ? "private_or_reserved_blocked"
        : !domainAllowed
          ? "domain_not_in_allowlist"
          : null;
      const data = {
        allowed,
        input: parsedTarget.input,
        host: parsedTarget.host,
        reservedOrPrivate,
        domainAllowed,
        reason,
        allowedDomains,
      };
      const lines = [
        `Decision: ${allowed ? "ALLOWED" : "DENIED"}`,
        `Host:     ${parsedTarget.host}`,
        ...(reason ? [`Reason:   ${reason}`] : []),
      ];
      writeOut(stdout, json, { ok: allowed, command: "check-egress", data }, lines);
      return allowed ? 0 : 1;
    }

    if (cmd === "proxy") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      const host = flags.host !== undefined ? String(flags.host).trim() : "127.0.0.1";
      if (!host || /[\s\0]/.test(host)) {
        throw new Error(`Invalid --host "${flags.host}".`);
      }
      const port =
        flags.port !== undefined ? parseIntRange(flags.port, "port", { min: 0, max: 65535 }) : 0;
      const allowedDomains =
        flags.allow !== undefined ? parseCsvList(flags.allow, "allow") : [...DEFAULT_AGENT_EGRESS_ALLOWLIST];
      const allowedConnectPorts =
        flags["connect-ports"] !== undefined ? parsePortList(flags["connect-ports"], "connect-ports") : [443];
      const allowedHttpPorts =
        flags["http-ports"] !== undefined ? parsePortList(flags["http-ports"], "http-ports") : [80];

      const proxy = createEgressAllowlistProxy({
        allowedDomains,
        allowedConnectPorts,
        allowedHttpPorts,
      });
      const bound = await proxy.listen(port, host);
      const displayHost = bound.host.includes(":") && !bound.host.startsWith("[") ? `[${bound.host}]` : bound.host;
      const info = {
        host: bound.host,
        port: bound.port,
        proxyUrl: `http://${displayHost}:${bound.port}`,
        allowedDomains,
        allowedConnectPorts,
        allowedHttpPorts,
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
            `  Allowlist:     ${allowedDomains.join(", ")}`,
            `  CONNECT ports: ${allowedConnectPorts.join(", ")}`,
            `  HTTP ports:    ${allowedHttpPorts.join(", ")}`,
            `Press Ctrl+C to stop.`,
          ],
        );
      } catch (err) {
        cleanupShutdownListeners();
        await Promise.resolve()
          .then(() => proxy.close())
          .catch(() => {});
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
