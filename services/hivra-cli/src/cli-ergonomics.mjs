import fs from "node:fs";

/**
 * Zero-dependency shared CLI ergonomics helper for @hivra/cli and standalone
 * Hivra Suite CLIs: layered subcommand --help, copy-pasteable Examples:,
 * actionable error formatting, EPIPE handlers, CIDR validation, bounded stdin,
 * and atomic bounded regular-file reads (O_NOFOLLOW + O_NONBLOCK + fstatSync).
 */

export const OSS_CLOUD_FOOTER =
  "Self-host free with zero account, or skip setup on Hivra Cloud: https://hivra.cloud";

function normalizeLines(value) {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.map((line) => String(line));
  }
  return String(value).split("\n");
}

function formatDefinitionRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const tuples = rows.map((row) => {
    if (typeof row === "string") return [row, ""];
    return [String(row[0] || ""), String(row[1] || "")];
  });
  const maxWidth = Math.min(
    36,
    tuples.reduce((acc, [key, desc]) => (desc ? Math.max(acc, key.length) : acc), 0),
  );
  return tuples.map(([key, desc]) => {
    if (!desc) return `  ${key}`;
    const pad = Math.max(2, maxWidth - key.length + 2);
    return `  ${key}${" ".repeat(pad)}${desc}`;
  });
}

export function formatRootHelp({
  title,
  usage = [],
  commands = [],
  examples = [],
  notes = [],
  footer = OSS_CLOUD_FOOTER,
} = {}) {
  const sections = [];
  if (title) sections.push(String(title));

  const usageLines = normalizeLines(usage);
  if (usageLines.length > 0) {
    sections.push(["Usage:", ...usageLines.map((line) => `  ${line}`)].join("\n"));
  }

  const commandLines = formatDefinitionRows(commands);
  if (commandLines.length > 0) {
    sections.push(["Commands:", ...commandLines].join("\n"));
  }

  const exampleLines = normalizeLines(examples);
  if (exampleLines.length > 0) {
    sections.push(["Examples:", ...exampleLines.map((line) => `  ${line}`)].join("\n"));
  }

  const noteLines = normalizeLines(notes);
  if (noteLines.length > 0) {
    sections.push(noteLines.join("\n"));
  }

  if (footer) {
    sections.push(String(footer));
  }

  return `${sections.join("\n\n")}\n`;
}

export function formatSubcommandHelp({
  bin,
  subcommand,
  summary,
  usage = [],
  options = [],
  examples = [],
  notes = [],
  footer = null,
} = {}) {
  const sections = [];
  const heading = summary ? `${bin} ${subcommand} - ${summary}` : `${bin} ${subcommand}`;
  sections.push(heading);

  const usageLines = normalizeLines(usage);
  if (usageLines.length > 0) {
    sections.push(["Usage:", ...usageLines.map((line) => `  ${line}`)].join("\n"));
  }

  const optionLines = formatDefinitionRows(options);
  if (optionLines.length > 0) {
    sections.push(["Options:", ...optionLines].join("\n"));
  }

  const exampleLines = normalizeLines(examples);
  if (exampleLines.length > 0) {
    sections.push(["Examples:", ...exampleLines.map((line) => `  ${line}`)].join("\n"));
  }

  const noteLines = normalizeLines(notes);
  if (noteLines.length > 0) {
    sections.push(noteLines.join("\n"));
  }

  if (footer) {
    sections.push(String(footer));
  }

  return `${sections.join("\n\n")}\n`;
}

export function createHelpResolver({
  bin,
  rootHelp,
  subcommands = {},
  aliases = {},
  footer = null,
} = {}) {
  const map = Object.create(null);
  for (const [key, spec] of Object.entries(subcommands)) {
    const normKey = String(key).trim().toLowerCase();
    if (!normKey) continue;
    if (typeof spec === "string") {
      map[normKey] = spec.endsWith("\n") ? spec : `${spec}\n`;
    } else {
      map[normKey] = formatSubcommandHelp({
        bin,
        subcommand: spec.subcommand || key,
        summary: spec.summary,
        usage: spec.usage,
        options: spec.options,
        examples: spec.examples,
        notes: spec.notes,
        footer: spec.footer !== undefined ? spec.footer : footer,
      });
    }
  }

  const aliasMap = Object.create(null);
  for (const [from, to] of Object.entries(aliases)) {
    aliasMap[String(from).trim().toLowerCase()] = String(to).trim().toLowerCase();
  }

  const canonicalize = (token) => {
    const lower = String(token || "").trim().toLowerCase();
    return aliasMap[lower] || lower;
  };

  const normalizedRoot = typeof rootHelp === "string"
    ? (rootHelp.endsWith("\n") ? rootHelp : `${rootHelp}\n`)
    : formatRootHelp(rootHelp);

  function resolveSubcommandKey(positionals = []) {
    if (!Array.isArray(positionals) || positionals.length === 0) return null;
    const rawFirst = canonicalize(positionals[0]);
    if (!rawFirst || rawFirst === "help") {
      if (positionals.length >= 2) {
        return resolveSubcommandKey(positionals.slice(1));
      }
      return null;
    }
    if (positionals.length >= 2) {
      const second = String(positionals[1] || "").trim().toLowerCase();
      if (second && second !== "help") {
        const composite = `${rawFirst} ${second}`;
        if (Object.prototype.hasOwnProperty.call(map, composite)) {
          return composite;
        }
      }
    }
    if (Object.prototype.hasOwnProperty.call(map, rawFirst)) {
      return rawFirst;
    }
    return null;
  }

  return {
    getRootHelp() {
      return normalizedRoot;
    },
    hasSubcommand(sub, sub2) {
      const args = sub2 ? [sub, sub2] : [sub];
      return resolveSubcommandKey(args) !== null;
    },
    getSubcommandHelp(sub, sub2) {
      const args = sub2 ? [sub, sub2] : [sub];
      const key = resolveSubcommandKey(args);
      return key ? map[key] : null;
    },
    resolveHelp(positionals = []) {
      const key = resolveSubcommandKey(positionals);
      return key ? map[key] : normalizedRoot;
    },
    listSubcommands() {
      return Object.keys(map);
    },
  };
}

export function formatActionableError(message, exampleCommand) {
  const cleanMessage = String(message || "Invalid arguments.").trim();
  const cleanExample = String(exampleCommand || "").trim();
  if (!cleanExample) return cleanMessage;
  if (cleanMessage.includes(cleanExample)) return cleanMessage;
  return `${cleanMessage}\n  Example: ${cleanExample}`;
}

export function attachEpipeHandlers(stdout = process.stdout, stderr = process.stderr) {
  const onStdoutError = (err) => {
    if (err && err.code === "EPIPE") {
      if (process.exitCode == null) process.exitCode = 0;
      return;
    }
    throw err;
  };
  const onStderrError = (err) => {
    if (err && err.code === "EPIPE") return;
    throw err;
  };
  if (stdout && typeof stdout.on === "function") {
    stdout.on("error", onStdoutError);
  }
  if (stderr && typeof stderr.on === "function") {
    stderr.on("error", onStderrError);
  }
}

export function validateIpv4Cidr(raw) {
  const trimmed = String(raw || "").trim();
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(trimmed);
  if (!match) return false;
  for (let i = 1; i <= 4; i += 1) {
    const part = match[i];
    if (part.length > 1 && part.startsWith("0")) return false;
    const n = Number.parseInt(part, 10);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
  }
  const prefixRaw = match[5];
  if (prefixRaw.length > 1 && prefixRaw.startsWith("0")) return false;
  const prefix = Number.parseInt(prefixRaw, 10);
  return Number.isInteger(prefix) && prefix >= 0 && prefix <= 32;
}

export function parseIpv4CidrList(raw, { flagName = "existing", example } = {}) {
  const rawParts = String(raw ?? "").split(",");
  const parts = rawParts.map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => p === "")) {
    throw new Error(
      formatActionableError(
        `Invalid --${flagName} "${raw}": provide comma-separated non-empty IPv4 CIDR blocks (e.g. 192.168.1.0/24).`,
        example,
      ),
    );
  }
  for (const cidr of parts) {
    if (!validateIpv4Cidr(cidr)) {
      throw new Error(
        formatActionableError(
          `Invalid IPv4 CIDR "${cidr}" for --${flagName}: expected dotted IPv4/prefix (0..32).`,
          example,
        ),
      );
    }
  }
  return parts;
}

export function readBoundedStdin(stream = process.stdin, { maxBytes = 2 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
      if (typeof stream.pause === "function") stream.pause();
      if (err) {
        if (typeof stream.on === "function") stream.on("error", () => {});
        if (typeof stream.destroy === "function") stream.destroy();
        else if (typeof stream.unref === "function") stream.unref();
        reject(err);
      } else {
        resolve(value);
      }
    };
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      total += buf.length;
      if (total > maxBytes) {
        finish(new Error(`Standard input exceeds maximum allowed size (${maxBytes} bytes).`));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish(null, Buffer.concat(chunks, total).toString("utf8"));
    const onError = (err) => finish(err);
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    if (typeof stream.resume === "function") {
      stream.resume();
    }
  });
}

export function hasJsonFlagBeforeDashDash(argv) {
  if (!Array.isArray(argv)) return false;
  for (const token of argv) {
    if (token === "--") break;
    if (token === "--json") return true;
  }
  return false;
}

export function hasHelpFlagBeforeDashDash(argv) {
  if (!Array.isArray(argv)) return false;
  for (const token of argv) {
    if (token === "--") break;
    if (token === "--help" || token === "-h") return true;
  }
  return false;
}

export function readBoundedRegularFile(
  filePath,
  { label = "file", maxBytes = 16 * 1024 * 1024, encoding = "utf8", fsImpl = fs } = {},
) {
  const target = String(filePath ?? "").trim();
  if (!target) {
    const err = new Error(`Invalid empty path for ${label}.`);
    err.code = "HIVRA_INVALID_PATH";
    throw err;
  }
  const constants = fsImpl.constants || {};
  const hasNoFollow = typeof constants.O_NOFOLLOW === "number" && constants.O_NOFOLLOW !== 0;
  let preLstat = null;
  if (!hasNoFollow) {
    try {
      preLstat = fsImpl.lstatSync(target, { bigint: true });
    } catch (err) {
      const wrapped = new Error(
        err?.code === "ENOENT"
          ? `${label} not found: ${target}`
          : `Cannot open ${label} "${target}": ${err instanceof Error ? err.message : String(err)}`,
      );
      wrapped.code = err?.code || "HIVRA_FILE_OPEN_ERROR";
      throw wrapped;
    }
    if (preLstat.isSymbolicLink()) {
      const err = new Error(`Refusing symlink for ${label}: ${target}`);
      err.code = "ELOOP";
      throw err;
    }
    if (!preLstat.isFile()) {
      const err = new Error(`${label} must be a regular file: ${target}`);
      err.code = "HIVRA_NOT_REGULAR_FILE";
      throw err;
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
      const wrapped = new Error(`Refusing symlink for ${label}: ${target}`);
      wrapped.code = "ELOOP";
      throw wrapped;
    }
    const wrapped = new Error(
      err?.code === "ENOENT"
        ? `${label} not found: ${target}`
        : `Cannot open ${label} "${target}": ${err instanceof Error ? err.message : String(err)}`,
    );
    wrapped.code = err?.code || "HIVRA_FILE_OPEN_ERROR";
    throw wrapped;
  }

  try {
    const stat = fsImpl.fstatSync(fd, { bigint: true });
    if (!stat.isFile()) {
      const err = new Error(`${label} must be a regular file: ${target}`);
      err.code = "HIVRA_NOT_REGULAR_FILE";
      throw err;
    }
    if (preLstat && (preLstat.dev !== stat.dev || preLstat.ino !== stat.ino)) {
      const err = new Error(`${label} changed during open (possible symlink race): ${target}`);
      err.code = "HIVRA_SYMLINK_RACE";
      throw err;
    }
    if (BigInt(stat.size) > BigInt(maxBytes)) {
      const err = new Error(`${label} exceeds maximum allowed size (${maxBytes} bytes): ${target}`);
      err.code = "HIVRA_FILE_TOO_LARGE";
      throw err;
    }

    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(65536, maxBytes + 1));
    while (true) {
      const n = fsImpl.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        const err = new Error(`${label} exceeds maximum allowed size (${maxBytes} bytes): ${target}`);
        err.code = "HIVRA_FILE_TOO_LARGE";
        throw err;
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const combined = Buffer.concat(chunks, total);
    return encoding === null ? combined : combined.toString(encoding);
  } finally {
    try {
      fsImpl.closeSync(fd);
    } catch {
      // Ignore close error.
    }
  }
}
