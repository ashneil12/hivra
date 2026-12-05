import { createHmac } from "node:crypto";
import net from "node:net";

export type LogIpMaskMode = "off" | "partial" | "hash";

export interface LogSkipPatternRule {
  service: string | null;
  pattern: string;
}

export interface LogSkipRules {
  services: string[];
  patterns: LogSkipPatternRule[];
}

export interface CompiledLogSkipRules {
  services: ReadonlySet<string>;
  patterns: ReadonlyArray<{ service: string | null; regex: RegExp }>;
}

export const MAX_SKIP_RULES = 100;
export const MAX_RULE_LENGTH = 300;

const REDOS_GUARDS: ReadonlyArray<{ pattern: RegExp; message: string }> = [
  { pattern: /\\[1-9]/, message: "Backreferences are not allowed in log skip patterns." },
  { pattern: /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*?{]/, message: "Nested quantifiers are not allowed." },
  { pattern: /\((?:[^()\\]|\\.)*\{[^}]*\}(?:[^()\\]|\\.)*\)[+*?{]/, message: "Nested brace quantifiers are not allowed." },
  { pattern: /\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)[+*?{]/, message: "Quantified alternations are not allowed." },
  { pattern: /\((?:[^()\\]|\\.)*\((?:[^()\\]|\\.)*\)(?:[^()\\]|\\.)*\)[+*?{]/, message: "Nested quantified groups are not allowed." },
  { pattern: /(?:\.\*){2,}|(?:\.\+){2,}|\.\*[^\n]{0,4}\.\*/, message: "Chained greedy wildcards are not allowed." },
];

export function validateSkipPattern(pattern: string): string | null {
  const trimmed = pattern.trim();
  if (!trimmed) return "Pattern cannot be empty.";
  if (trimmed.length > MAX_RULE_LENGTH) {
    return `Pattern must be under ${MAX_RULE_LENGTH} characters.`;
  }
  for (const guard of REDOS_GUARDS) {
    if (guard.pattern.test(trimmed)) return guard.message;
  }
  try {
    new RegExp(trimmed);
  } catch {
    return "Pattern is not a valid regular expression.";
  }
  return null;
}

export function validateLogSkipRules(input: {
  services?: unknown;
  patterns?: unknown;
}): { ok: true; rules: LogSkipRules } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const rawServices = Array.isArray(input.services) ? input.services : [];
  const services = [
    ...new Set(
      rawServices
        .map((s) => (typeof s === "string" ? s.trim() : ""))
        .filter((s) => s.length > 0),
    ),
  ];
  if (services.length > MAX_SKIP_RULES) {
    errors.push(`At most ${MAX_SKIP_RULES} muted services are allowed.`);
  }
  for (const s of services) {
    if (s.length > MAX_RULE_LENGTH) {
      errors.push(`Service name exceeds ${MAX_RULE_LENGTH} characters.`);
    }
  }

  const rawPatterns = Array.isArray(input.patterns) ? input.patterns : [];
  const patterns: LogSkipPatternRule[] = [];
  for (const item of rawPatterns) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { service?: unknown; pattern?: unknown };
    const pattern = typeof rec.pattern === "string" ? rec.pattern.trim() : "";
    if (!pattern) continue;
    const problem = validateSkipPattern(pattern);
    if (problem) {
      errors.push(problem);
      continue;
    }
    const service = typeof rec.service === "string" && rec.service.trim() ? rec.service.trim() : null;
    patterns.push({ service, pattern });
  }
  if (patterns.length > MAX_SKIP_RULES) {
    errors.push(`At most ${MAX_SKIP_RULES} skip patterns are allowed.`);
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, rules: { services, patterns } };
}

const compiledCache = new WeakMap<LogSkipRules, CompiledLogSkipRules>();

export function compileLogSkipRules(rules: LogSkipRules): CompiledLogSkipRules {
  const cached = compiledCache.get(rules);
  if (cached) return cached;
  const compiledPatterns: Array<{ service: string | null; regex: RegExp }> = [];
  for (const rule of rules.patterns) {
    if (validateSkipPattern(rule.pattern) !== null) continue;
    try {
      compiledPatterns.push({ service: rule.service, regex: new RegExp(rule.pattern) });
    } catch {
      continue;
    }
  }
  const compiled: CompiledLogSkipRules = {
    services: new Set(rules.services),
    patterns: compiledPatterns,
  };
  compiledCache.set(rules, compiled);
  return compiled;
}

export function shouldSkipLogLine(
  line: string,
  service: string | null,
  rules: LogSkipRules | CompiledLogSkipRules,
): boolean {
  const compiled = rules.services instanceof Set ? (rules as CompiledLogSkipRules) : compileLogSkipRules(rules as LogSkipRules);
  if (service && compiled.services.has(service)) {
    return true;
  }
  for (const rule of compiled.patterns) {
    if (rule.service && rule.service !== service) continue;
    if (rule.regex.test(line)) return true;
  }
  return false;
}

const IPV4_LOG_PATTERN = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g;
// Candidate IPv6 tokens (including :: compressed forms), validated strictly via net.isIP === 6 so timestamps like 12:34:56 are never masked.
const IPV6_CANDIDATE_PATTERN = /(?<![0-9a-fA-F:])[0-9a-fA-F:]{2,39}(?![0-9a-fA-F:])/g;

function hashIp(ip: string, salt: string): string {
  const digest = createHmac("sha256", salt).update(ip, "utf8").digest("hex").slice(0, 10);
  return `ip_${digest}`;
}

export function maskLogIpAddresses(line: string, mode: LogIpMaskMode, salt = "hivra-log-mask"): string {
  if (mode === "off") return line;
  const hasDot = line.includes(".");
  const hasColon = line.includes(":");
  if (!hasDot && !hasColon) return line;

  let out = line;
  if (hasDot) {
    out = out.replace(IPV4_LOG_PATTERN, (match) => {
      if (mode === "hash") return hashIp(match, salt);
      const parts = match.split(".");
      return `${parts[0]}.${parts[1]}.0.0`;
    });
  }
  if (hasColon) {
    out = out.replace(IPV6_CANDIDATE_PATTERN, (match) => {
      if (!match.includes(":") || net.isIP(match) !== 6) return match;
      if (mode === "hash") return hashIp(match.toLowerCase(), salt);
      const parts = match.split(":");
      if (match.startsWith("::")) return "::";
      return `${parts.slice(0, 2).join(":")}::`;
    });
  }
  return out;
}
