export type CommandRiskLevel = "safe" | "elevated" | "critical";

export interface CommandRiskAssessment {
  level: CommandRiskLevel;
  requiresApproval: boolean;
  requiresConsoleUnlock: boolean;
  recommendSnapshot: boolean;
  reasons: string[];
}

function normalizeCommandForRisk(raw: string): string {
  // Collapse POSIX token-concatenation obfuscations (r""m, s''udo, $'...', \rm, empty ${})
  // by stripping quotes rather than replacing them with spaces.
  return String(raw || "")
    .replace(/\$'/g, "'")
    .replace(/\$\{\}/g, "")
    .replace(/\\([A-Za-z0-9/_-])/g, "$1")
    .replace(/["']/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const CRITICAL_RULES: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\brm\b(?=[^;&|\n]*(?:-[a-zA-Z]*r|--recursive))(?=[^;&|\n]*(?:-[a-zA-Z]*f|--force))[^;&|\n]*(?:\s\/(?:\s|\*|$)|\$HOME|\$\{HOME\}|~|\s\/(?:etc|var|usr|bin|sbin|lib|boot|root|home)\b|\s\.\.)/i,
    reason: "Recursive forced deletion targeting a sensitive or root path.",
  },
  {
    pattern: /\b(?:mkfs\.|wipefs|fdisk|parted)\b|\bdd\b(?=[^;&|\n]*\bof=\/dev\/)/i,
    reason: "Raw block-device or filesystem formatting operation.",
  },
  {
    pattern: /(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:(?:\/usr\/bin\/)?env\s+)?(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh\b/i,
    reason: "Pipes remote network script directly into a shell.",
  },
  {
    pattern: /\b(?:ba|z|da)?sh\s+(?:<\(\s*(?:curl|wget)|-c\s+[^;&|\n]*\$\(\s*(?:curl|wget))/i,
    reason: "Executes remote network script via process/command substitution.",
  },
  {
    pattern: /\bbase64\s+(?:-d|--decode)\b[^|\n]*\|\s*(?:sudo\s+)?(?:(?:\/usr\/bin\/)?env\s+)?(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh\b/i,
    reason: "Decodes and pipes obfuscated payload directly into a shell.",
  },
  {
    pattern: /\b(?:nc|ncat|netcat)\b[^;&|\n]*(?:-e|-c)\s+\S*(?:sh|bash|python|perl)/i,
    reason: "Opens a reverse/bind shell via netcat.",
  },
  {
    pattern: /\b(?:DROP\s+(?:DATABASE|SCHEMA|TABLE)|TRUNCATE\s+TABLE)\b/i,
    reason: "Destructive SQL schema or table wipe.",
  },
  {
    pattern: /(?:~|\$HOME|\$\{HOME\}|\/root|\/(?:home|Users)\/[^/\s]+)\/\.(?:ssh|aws|gnupg|kube)\b|\/etc\/(?:shadow|sudoers)\b/i,
    reason: "Accesses sensitive host credentials or private keys.",
  },
  {
    pattern: /\bchmod\b[^;&|\n]*(?:\b0?777\b|\ba\+rwx\b)/i,
    reason: "Grants world-writable permissions (chmod 777 / a+rwx).",
  },
];

const ELEVATED_RULES: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /\bsudo\b/i, reason: "Escalates privileges with sudo." },
  { pattern: /\brm\b[^;&|\n]*(?:-[a-zA-Z]*r|--recursive)/i, reason: "Recursive file deletion." },
  { pattern: /\b(?:python3?|perl|ruby|node)\s+-(?:c|e)\b|\beval\s+/i, reason: "Executes inline dynamic code or eval." },
  { pattern: /\bsystemctl\s+(?:stop|restart|disable|mask)\b/i, reason: "Modifies running system services." },
  { pattern: /\bdocker\s+(?:rm|rmi|system\s+prune|volume\s+rm)\b/i, reason: "Deletes Docker containers, images, or volumes." },
  { pattern: /\bgit\s+push\s+(?:--force|-f)\b/i, reason: "Force-pushes git history." },
  { pattern: /\b(?:reboot|shutdown|poweroff|halt)\b/i, reason: "Reboots or shuts down the host." },
];

export function classifyCommandRisk(
  command: string,
  options: { strictApproval?: boolean } = {},
): CommandRiskAssessment {
  const normalized = normalizeCommandForRisk(command);
  const criticalReasons: string[] = [];
  for (const rule of CRITICAL_RULES) {
    if (rule.pattern.test(normalized)) criticalReasons.push(rule.reason);
  }
  if (criticalReasons.length > 0) {
    return {
      level: "critical",
      requiresApproval: true,
      requiresConsoleUnlock: true,
      recommendSnapshot: true,
      reasons: criticalReasons,
    };
  }

  const elevatedReasons: string[] = [];
  for (const rule of ELEVATED_RULES) {
    if (rule.pattern.test(normalized)) elevatedReasons.push(rule.reason);
  }
  if (elevatedReasons.length > 0) {
    return {
      level: "elevated",
      requiresApproval: true,
      requiresConsoleUnlock: false,
      recommendSnapshot: true,
      reasons: elevatedReasons,
    };
  }

  return {
    level: "safe",
    requiresApproval: options.strictApproval === true,
    requiresConsoleUnlock: false,
    recommendSnapshot: false,
    reasons: [],
  };
}
