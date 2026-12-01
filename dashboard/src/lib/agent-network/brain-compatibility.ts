// Single source of truth for which Hivra agent / product types support
// Shared Memory, which runtimes can be auto-wired with zero setup on launch,
// and where each runtime reads its native SKILL.md directory.

export type BrainLinkRuntime = "claude-code" | "codex" | "hermes" | "aeon";

const AUTO_SEED_RUNTIME_BY_TYPE: Record<string, BrainLinkRuntime> = {
  "claude-code": "claude-code",
  codex: "codex",
  hermes: "hermes",
  "hermes-computer": "hermes",
  aeon: "aeon",
};

/**
 * AI agent types that can participate in Hivra Shared Memory (either via
 * automatic zero-setup MCP + skill seeding or via the self-port prompt / CLI).
 *
 * Plain catalog web/Docker apps (WordPress, Jellyfin, Nextcloud, n8n, Gitea,
 * etc.), drop-in GitHub web apps (`github-app`), and raw computers are
 * intentionally excluded so Shared Memory never appears where it cannot apply.
 */
export const COMPATIBLE_SHARED_MEMORY_AGENT_TYPES: ReadonlySet<string> = new Set([
  "claude-code",
  "codex",
  "hermes",
  "hermes-computer",
  "aeon",
  "openclaw",
  "agent-zero",
  "openbot",
  "nuphos",
  "deepseek-harness",
]);

const SKILL_PATH_BY_RUNTIME: Record<BrainLinkRuntime, string> = {
  "claude-code": ".claude/skills/hivra-shared-memory/SKILL.md",
  // Codex reads OpenAI skills spec directory (~/.agents/skills), not ~/.codex/skills.
  codex: ".agents/skills/hivra-shared-memory/SKILL.md",
  hermes: ".hermes/skills/hivra-shared-memory/SKILL.md",
  aeon: ".claude/skills/hivra-shared-memory/SKILL.md",
};

function normalizeType(type?: string | null): string {
  return typeof type === "string" ? type.trim().toLowerCase() : "";
}

/** True iff this agent/product type supports Hivra Shared Memory. */
export function isSharedMemoryCompatibleType(type?: string | null): boolean {
  const normalized = normalizeType(type);
  if (!normalized) return false;
  return COMPATIBLE_SHARED_MEMORY_AGENT_TYPES.has(normalized);
}

/**
 * Returns the auto-seeded MCP/skill runtime flavor for a compatible agent type,
 * or `null` when the type is incompatible or does not support automatic box seeding.
 */
export function brainLinkRuntimeForType(type?: string | null): BrainLinkRuntime | null {
  const normalized = normalizeType(type);
  if (!normalized) return null;
  return AUTO_SEED_RUNTIME_BY_TYPE[normalized] ?? null;
}

/** Box-home-relative path where the Hivra Shared Memory SKILL.md should be written. */
export function brainSkillPathForRuntime(runtime: BrainLinkRuntime): string {
  return SKILL_PATH_BY_RUNTIME[runtime];
}
