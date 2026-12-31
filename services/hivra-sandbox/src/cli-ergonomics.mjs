/**
 * Zero-dependency layered --help, Examples:, and actionable error formatting
 * for standalone @hivra/sandbox (mirrors services/hivra-cli/src/cli-ergonomics.mjs).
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
