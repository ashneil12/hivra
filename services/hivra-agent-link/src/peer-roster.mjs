import os from "node:os";
import path from "node:path";

const RUNTIME_DISPLAY_NAMES = {
  antigravity: "Antigravity",
  agy: "Antigravity",
  "claude-code": "Claude Code",
  claude: "Claude Code",
  codex: "Codex",
  dot: "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
  "gemini-cli": "Gemini CLI",
  gemini: "Gemini CLI",
  hermes: "Hermes",
  "local-cli": "Local CLI",
  custom: "Agent",
};

const RUNTIME_ALIASES = {
  agy: "antigravity",
  antigravity: "antigravity",
  claude: "claude-code",
  "claude-code": "claude-code",
  codex: "codex",
  dot: "codex",
  opencode: "opencode",
  cursor: "cursor",
  gemini: "gemini-cli",
  "gemini-cli": "gemini-cli",
  hermes: "hermes",
};

export const KNOWN_RUNTIME_SHORTHANDS = new Set([
  "antigravity",
  "agy",
  "claude",
  "claude-code",
  "codex",
  "dot",
  "opencode",
  "cursor",
  "gemini",
  "gemini-cli",
  "hermes",
]);

export function isVirtualTargetNeedle(raw) {
  const lower = String(raw || "").trim().toLowerCase();
  if (!lower) return true;
  if (lower === "latest" || lower.startsWith("latest:")) return true;
  if (/^\d+$/.test(lower)) return true;
  if (KNOWN_RUNTIME_SHORTHANDS.has(lower)) return true;
  return false;
}

export function normalizeRuntimeKey(raw) {
  const key = String(raw || "").trim().toLowerCase();
  return RUNTIME_ALIASES[key] || key;
}

export function formatRuntimeDisplayName(raw) {
  const key = String(raw || "").trim().toLowerCase();
  return RUNTIME_DISPLAY_NAMES[key] || (key ? key.charAt(0).toUpperCase() + key.slice(1) : "Agent");
}

export function formatRuntimeShortTarget(raw) {
  const norm = normalizeRuntimeKey(raw);
  if (norm === "claude-code") return "claude";
  if (norm === "gemini-cli") return "gemini";
  return norm || "agent";
}

export function formatRelativeAge(isoString, { nowMs = Date.now() } = {}) {
  if (!isoString) return "";
  const parsed = Date.parse(String(isoString));
  if (!Number.isFinite(parsed)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

const STRICT_EPHEMERAL_PROMPT_PATTERNS = [
  /^LATEST\s+BROWSER\s+REPL\s+RESULT\b/i,
  /^You\s+are\s+an?\s+isolated\s+(?:[A-Za-z0-9_-]+\s+)?(?:browser|vision)\b/i,
  /^(?:\/plan\s+)?You\s+are\s+(?:[A-Za-z0-9_-]+\s+)?Browser's\s+(?:fast\s+JS-REPL|autonomous\s+coding-agent)\b/i,
  /^You\s+are\s+a\s+strict,\s*fair\s+benchmark\s+evaluator\b/i,
  /^Inspect\s+ONLY\s+the\s+screenshot\b/i,
  /^\[HIVRA\s+PEER\s+(?:QUESTION|MESSAGE)\b/i,
];

// Prompts that commonly appear in headless eval/smoke harnesses, but can also be typed by a
// human inside a real interactive repo workspace. Only classify them as ephemeral when no
// valid non-ephemeral workspace path is present.
const AMBIGUOUS_EPHEMERAL_PROMPT_PATTERNS = [
  /^Audit\s+ONLY\b/i,
  /^Return\s+ONLY\s+JSON\b/i,
  /^smoke\s+test(?:\s*[:—-]|$)/i,
];

const EPHEMERAL_PROMPT_PATTERNS = [
  ...STRICT_EPHEMERAL_PROMPT_PATTERNS,
  ...AMBIGUOUS_EPHEMERAL_PROMPT_PATTERNS,
];

function normalizePosixPath(rawPath) {
  return String(rawPath || "").trim().replaceAll("\\", "/");
}

function stripMacPrivatePrefix(absPath) {
  return absPath.startsWith("/private/") ? absPath.slice("/private".length) : absPath;
}

function isPathWithinDir(targetPath, baseDir) {
  if (!targetPath || !baseDir) return false;
  const resolvedTarget = path.resolve(targetPath);
  const resolvedBase = path.resolve(baseDir);
  if (resolvedTarget === resolvedBase || resolvedTarget.startsWith(resolvedBase + path.sep)) {
    return true;
  }
  const normTarget = stripMacPrivatePrefix(resolvedTarget);
  const normBase = stripMacPrivatePrefix(resolvedBase);
  return normTarget === normBase || normTarget.startsWith(normBase + path.sep);
}

function isSystemTempPath(lowerPosix) {
  return (
    /^\/(?:private\/)?(?:var\/)?tmp(?:\/|$)/.test(lowerPosix) ||
    /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/t(?:\/|$)/.test(lowerPosix) ||
    /\/appdata\/local\/temp(?:\/|$)/.test(lowerPosix)
  );
}

/**
 * Classifies whether a cwd / repo_root is an ephemeral temp or root workspace.
 * On real user homes (e.g. /Users/example or /home/example), all paths under system
 * temp directories (/tmp, macOS per-user /var/folders/.../T, AppData/Local/Temp)
 * are filtered as ephemeral.
 * When a test harness explicitly sets homeDir inside a system temp directory, exact temp
 * roots (/, /tmp, /var/folders/.../T), macOS /var/folders/.../T subdirs, and explicit
 * ephemeral patterns (*.tmp, eval-*, scratch/shot*) are still filtered.
 */
export function isEphemeralWorkspacePath(rawPath, { homeDir = os.homedir(), allowBaseDir = null } = {}) {
  if (!rawPath || typeof rawPath !== "string") return { ephemeral: false, reason: null };
  const trimmed = rawPath.trim();
  if (!trimmed) return { ephemeral: false, reason: null };
  const posix = normalizePosixPath(trimmed);
  const lower = posix.toLowerCase();

  // Filesystem root ("/" or "C:/")
  const resolved = path.resolve(trimmed);
  if (resolved === path.parse(resolved).root || posix === "/") {
    return { ephemeral: true, reason: "root_cwd" };
  }

  // Explicit ephemeral naming patterns anywhere (keep narrow so real repos like eval-harness are not hidden)
  const segments = lower.split("/").filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (
      seg.endsWith(".tmp") ||
      seg.startsWith("eval-vision-") ||
      seg.startsWith("eval-shot-") ||
      seg.startsWith("hivra-mesh-diag-") ||
      seg.startsWith("hivra-la-") ||
      seg.startsWith("hivra-wake-home-") ||
      seg.startsWith("cold-mesh-")
    ) {
      return { ephemeral: true, reason: "temp_cwd" };
    }
    if (seg === "scratch" && i + 1 < segments.length && segments[i + 1].startsWith("shot")) {
      return { ephemeral: true, reason: "temp_cwd" };
    }
  }

  // Exact temp roots are always ephemeral
  if (
    /^\/(?:private\/)?(?:var\/)?tmp\/?$/.test(lower) ||
    /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/t\/?$/.test(lower) ||
    /\/appdata\/local\/temp\/?$/.test(lower)
  ) {
    return { ephemeral: true, reason: "temp_cwd" };
  }

  // Explicit allowed base dir (e.g. an isolated test daemon workspace) is treated as normal.
  const insideAllowBase = allowBaseDir ? isPathWithinDir(trimmed, allowBaseDir) : false;
  if (insideAllowBase) {
    return { ephemeral: false, reason: null };
  }

  // If homeDir is a real user home (not itself a temp test directory), any path under temp dirs is ephemeral.
  const homeLower = homeDir ? normalizePosixPath(path.resolve(homeDir)).toLowerCase() : "";
  const homeIsTemp = Boolean(homeLower && isSystemTempPath(homeLower));
  const insideHome = homeDir ? isPathWithinDir(trimmed, homeDir) : false;
  if (!homeIsTemp && !insideHome && isSystemTempPath(lower)) {
    return { ephemeral: true, reason: "temp_cwd" };
  }
  // Even under synthetic /tmp test homes, macOS /var/folders/.../T subpaths outside homeDir are always ephemeral.
  if (!insideHome && /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/t\//.test(lower)) {
    return { ephemeral: true, reason: "temp_cwd" };
  }

  return { ephemeral: false, reason: null };
}

export function isEphemeralPromptText(rawText, { strictOnly = false } = {}) {
  const text = String(rawText || "").trim();
  if (!text) return false;
  const patterns = strictOnly ? STRICT_EPHEMERAL_PROMPT_PATTERNS : EPHEMERAL_PROMPT_PATTERNS;
  return patterns.some((re) => re.test(text));
}

/**
 * Single source of truth for signal-vs-noise filtering across peers, sessions, MCP, and hooks.
 * Aliased or pinned entries are never hidden by default.
 */
export function classifyEphemeralEntry(entry, { homeDir = os.homedir(), allowCwd = null, allowBaseDir = null } = {}) {
  if (!entry || typeof entry !== "object") return { ephemeral: false, reason: null };
  if (entry.alias || entry.pinned === true) {
    return { ephemeral: false, reason: null };
  }

  const state = String(entry.state || entry.status || "").trim().toLowerCase();
  if (state === "offline") {
    return { ephemeral: true, reason: "offline" };
  }

  const rawPath = entry.repo_root ?? entry.repoRoot ?? entry.cwd ?? null;
  let hasValidNonTempPath = false;
  if (rawPath) {
    const matchesExplicitCwd =
      allowCwd && typeof allowCwd === "string" && path.resolve(String(rawPath)) === path.resolve(allowCwd);
    if (matchesExplicitCwd) {
      hasValidNonTempPath = true;
    } else {
      const pathCheck = isEphemeralWorkspacePath(String(rawPath), { homeDir, allowBaseDir });
      if (pathCheck.ephemeral) return pathCheck;
      hasValidNonTempPath = true;
    }
  }

  const text = String(entry.summary || entry.title || "").trim();
  if (isEphemeralPromptText(text, { strictOnly: hasValidNonTempPath })) {
    return { ephemeral: true, reason: "ephemeral_prompt" };
  }

  const peerId = String(entry.peer_id || entry.peerId || "").trim().toLowerCase();
  if (!hasValidNonTempPath && /^local:[^:]+:t(?::|$)/.test(peerId)) {
    return { ephemeral: true, reason: "temp_peer_id" };
  }

  // Root-fallback synthetic workspace peer with no real repo context
  if (peerId.endsWith(":workspace") && (!rawPath || normalizePosixPath(rawPath) === "/")) {
    return { ephemeral: true, reason: "root_cwd" };
  }

  return { ephemeral: false, reason: null };
}

export function filterSignalEntries(entries = [], { includeEphemeral = false, homeDir = os.homedir(), allowCwd = null, allowBaseDir = null } = {}) {
  const visible = [];
  const hidden = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const cls = classifyEphemeralEntry(entry, { homeDir, allowCwd, allowBaseDir });
    const annotated = {
      ...entry,
      ephemeral: cls.ephemeral,
      ...(cls.reason ? { ephemeral_reason: cls.reason } : {}),
    };
    if (includeEphemeral || !cls.ephemeral) {
      visible.push(annotated);
    } else {
      hidden.push(annotated);
    }
  }
  return {
    visible,
    hidden,
    hiddenCount: hidden.length,
  };
}

function truncateCell(text, maxLen) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

export function formatHiddenFooter(visibleCount, hiddenCount, { noun = "coding threads" } = {}) {
  if (!hiddenCount || hiddenCount <= 0) return null;
  const threadWord = visibleCount === 1 ? noun.replace(/s$/, "") : noun;
  const bgWord = hiddenCount === 1 ? "background run" : "background runs";
  return `Showing ${visibleCount} ${threadWord} · ${hiddenCount} ${bgWord} hidden (--all to show)`;
}

export function formatMeshThreadTable(
  entries = [],
  {
    hiddenCount = 0,
    verbose = false,
    nowMs = Date.now(),
    emptyText = "No active coding threads right now. Open Antigravity, Claude Code, or Codex to see them here.",
  } = {},
) {
  const items = Array.isArray(entries) ? entries : [];
  const lines = [];
  if (items.length === 0) {
    lines.push(emptyText);
    const footer = formatHiddenFooter(0, hiddenCount);
    if (footer) lines.push(footer);
    return lines;
  }

  const rows = items.map((item, idx) => {
    const target = item.alias || formatRuntimeShortTarget(item.runtime);
    const runtimeLabel = formatRuntimeDisplayName(item.runtime);
    const locationTag = item.location === "cloud" ? ` [cloud${item.computer_id ? `:${item.computer_id}` : ""}]` : "";
    const repo = truncateCell(item.repo_label || (item.cwd ? path.basename(item.cwd) : "") || "workspace", 20) + locationTag;
    const topic = truncateCell(item.title || item.summary || "(active thread)", 42);
    const rawState = String(item.state || item.status || "idle").toLowerCase();
    const stateLabel = rawState === "working" ? "active" : rawState;
    const age = formatRelativeAge(item.updated_at, { nowMs });
    const status = age ? `${stateLabel} · ${age}` : stateLabel;
    const idCol = item.peer_id || item.session_id || "";
    return {
      idx: String(idx + 1),
      target: truncateCell(target, 16),
      runtime: truncateCell(runtimeLabel, 13),
      repo: truncateCell(repo, 24),
      topic,
      status,
      idCol,
    };
  });

  const wIdx = Math.max(1, ...rows.map((r) => r.idx.length));
  const wTarget = Math.max(6, ...rows.map((r) => r.target.length));
  const wRuntime = Math.max(7, ...rows.map((r) => r.runtime.length));
  const wRepo = Math.max(4, ...rows.map((r) => r.repo.length));
  const wTopic = Math.max(10, ...rows.map((r) => r.topic.length));

  const header = `  ${"#".padStart(wIdx)}  ${"TARGET".padEnd(wTarget)}  ${"RUNTIME".padEnd(wRuntime)}  ${"REPO".padEnd(wRepo)}  ${"LAST TOPIC".padEnd(wTopic)}  STATUS${verbose ? "  ID" : ""}`;
  lines.push(header);
  for (const r of rows) {
    lines.push(
      `  ${r.idx.padStart(wIdx)}  ${r.target.padEnd(wTarget)}  ${r.runtime.padEnd(wRuntime)}  ${r.repo.padEnd(wRepo)}  ${r.topic.padEnd(wTopic)}  ${r.status}${verbose && r.idCol ? `  ${r.idCol}` : ""}`,
    );
  }
  const footer = formatHiddenFooter(items.length, hiddenCount);
  if (footer) {
    lines.push("");
    lines.push(footer);
  }
  return lines;
}

export function normalizeLocation(raw, peerId = "") {
  const cleaned = String(raw || "").trim().toLowerCase();
  if (cleaned === "cloud") return "cloud";
  if (cleaned === "local") return "local";
  return String(peerId || "").trim().toLowerCase().startsWith("cloud:") ? "cloud" : "local";
}

function cleanRosterField(value, maxLen = 200) {
  return String(value ?? "")
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function normalizePeerRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const peerId = cleanRosterField(raw.peer_id ?? raw.peerId ?? "", 160);
  if (!peerId) return null;
  const location = normalizeLocation(raw.location, peerId);
  const rawRepoRoot = raw.repo_root ?? raw.repoRoot ?? undefined;
  const repoRoot = rawRepoRoot ? cleanRosterField(rawRepoRoot, 512) : undefined;
  const rawRepoLabel =
    raw.repo_label ??
    raw.repoLabel ??
    (repoRoot ? path.basename(String(repoRoot)) : undefined);
  const repoLabel = rawRepoLabel ? cleanRosterField(rawRepoLabel, 160) : undefined;
  return {
    ...raw,
    peer_id: peerId,
    alias: typeof raw.alias === "string" && cleanRosterField(raw.alias, 64) ? cleanRosterField(raw.alias, 64).toLowerCase() : undefined,
    principal_id: cleanRosterField(raw.principal_id ?? raw.principalId ?? "local", 120) || "local",
    runtime: cleanRosterField(raw.runtime || "custom", 64).toLowerCase() || "custom",
    location,
    host_label: raw.host_label ?? raw.hostLabel ? cleanRosterField(raw.host_label ?? raw.hostLabel, 120) : undefined,
    computer_id: raw.computer_id ?? raw.computerId ? cleanRosterField(raw.computer_id ?? raw.computerId, 120) : undefined,
    repo_root: repoRoot,
    repo_label: repoLabel || undefined,
    git_branch: raw.git_branch ?? raw.gitBranch ? cleanRosterField(raw.git_branch ?? raw.gitBranch, 120) : undefined,
    state: cleanRosterField(raw.state || "idle", 40) || "idle",
    summary: cleanRosterField(raw.summary || "", 160),
    updated_at: cleanRosterField(raw.updated_at ?? raw.updatedAt ?? "", 64),
  };
}

export function partitionPeersByLocation(peers = []) {
  const normalized = peers
    .map(normalizePeerRecord)
    .filter(Boolean)
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  const localPeers = normalized.filter((p) => p.location === "local");
  const cloudPeers = normalized.filter((p) => p.location === "cloud");
  return {
    localPeers,
    cloudPeers,
    localCount: localPeers.length,
    cloudCount: cloudPeers.length,
    all: normalized,
  };
}

export function formatPeerLine(rawPeer, { includePrincipal = false } = {}) {
  const p = normalizePeerRecord(rawPeer);
  if (!p) return "";
  const tag = p.location === "cloud" ? "[CLOUD]" : "[LOCAL]";
  const segments = [
    `- ${tag} ${p.peer_id}`,
    ...(p.alias ? [`alias: ${p.alias}`] : []),
    `runtime: ${p.runtime}`,
  ];
  if (p.location === "cloud") {
    if (p.computer_id) segments.push(`computer: ${p.computer_id}`);
    else if (p.host_label) segments.push(`host: ${p.host_label}`);
  } else if (p.host_label) {
    segments.push(`host: ${p.host_label}`);
  }
  if (p.repo_label || p.git_branch) {
    const repoPart = p.repo_label || "workspace";
    segments.push(p.git_branch ? `repo: ${repoPart} [${p.git_branch}]` : `repo: ${repoPart}`);
  }
  segments.push(`state: ${p.state}`);
  if (p.summary) {
    segments.push(`"${p.summary}"`);
  }
  if (includePrincipal && p.principal_id && p.principal_id !== "local") {
    segments.push(`principal: ${p.principal_id}`);
  }
  return segments.join(" | ");
}

export function formatGroupedPeerRoster(
  peers = [],
  {
    emptyText = "No active peers online right now. Open Claude Code, Codex, or a cloud agent to see them here.",
    includePrincipal = false,
  } = {},
) {
  const { localPeers, cloudPeers, all } = partitionPeersByLocation(peers);
  if (all.length === 0) return [emptyText];

  const lines = [];
  if (localPeers.length > 0) {
    lines.push(`LOCAL AGENTS (on your machine — ${localPeers.length} online):`);
    for (const p of localPeers) lines.push(formatPeerLine(p, { includePrincipal }));
  }
  if (cloudPeers.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(`CLOUD AGENTS (on Hivra Cloud computers — ${cloudPeers.length} online):`);
    for (const p of cloudPeers) lines.push(formatPeerLine(p, { includePrincipal }));
  }
  return lines;
}

export function formatOnlineAgentsContext({ selfPeer, siblings = [], mode = "local", includeWhenAlone = false } = {}) {
  const self = normalizePeerRecord(selfPeer);
  const { localPeers, cloudPeers, all } = partitionPeersByLocation(siblings);
  if (all.length === 0) {
    if (!includeWhenAlone || !self) return "";
    const selfTag = self.location === "cloud" ? "[CLOUD]" : "[LOCAL]";
    const meta = [];
    if (self.location === "cloud" && self.computer_id) meta.push(`computer: ${self.computer_id}`);
    else if (self.host_label) meta.push(`host: ${self.host_label}`);
    if (self.repo_label) meta.push(`repo: ${self.repo_label}`);
    if (self.git_branch) meta.push(`branch: ${self.git_branch}`);
    return [
      "[HIVRA AGENT]",
      `You are: ${selfTag} ${self.peer_id}${meta.length > 0 ? ` (${meta.join(", ")})` : ""} | Other online agents: none right now.`,
      'Tools: `hivra peer ls [--local|--cloud]` (discover newly opened local/cloud agents), `hivra mem brief|recall`, `hivra move cloud [--mode transfer|delegate]`, `hivra features`.',
    ].join("\n");
  }

  const lines = ["[HIVRA ONLINE AGENTS]"];
  if (self) {
    const selfTag = self.location === "cloud" ? "[CLOUD]" : "[LOCAL]";
    const meta = [];
    if (self.location === "cloud" && self.computer_id) meta.push(`computer: ${self.computer_id}`);
    else if (self.host_label) meta.push(`host: ${self.host_label}`);
    if (self.repo_label) meta.push(`repo: ${self.repo_label}`);
    if (self.git_branch) meta.push(`branch: ${self.git_branch}`);
    lines.push(`You are: ${selfTag} ${self.peer_id}${meta.length > 0 ? ` (${meta.join(", ")})` : ""}`);
  }

  lines.push("");
  if (localPeers.length > 0) {
    lines.push(`LOCAL AGENTS (on your machine — ${localPeers.length} online):`);
    for (const p of localPeers) lines.push(formatPeerLine(p));
  } else {
    lines.push("LOCAL AGENTS: none online");
  }

  lines.push("");
  if (cloudPeers.length > 0) {
    lines.push(`CLOUD AGENTS (on Hivra Cloud computers — ${cloudPeers.length} online):`);
    for (const p of cloudPeers) lines.push(formatPeerLine(p));
  } else {
    lines.push("CLOUD AGENTS: none online");
  }

  lines.push("");
  lines.push("Addressing rules:");
  lines.push("- Always check [LOCAL] vs [CLOUD] and use the exact peer_id when multiple agents exist (or pass --local / --cloud).");
  lines.push('- If the user refers to an agent ambiguously (e.g. "tell Codex" when both local and cloud Codex are online), check location/host/computer/repo above or ask which one they mean.');
  if (mode === "cloud") {
    lines.push('Coordinate with `hivra-mem peer ls [--local|--cloud]` or `hivra-mem peer send <peer_id> "<msg>" [--local|--cloud]`.');
  } else {
    lines.push('Coordinate with `hivra peer ls [--local|--cloud]`, `hivra peer send <peer_id> "<msg>" [--local|--cloud]`, or `hivra peer ask <peer_id> "<question>" --wake`.');
  }

  return lines.join("\n");
}

export function formatAmbiguousPeerError(
  needle,
  candidates = [],
  { location, command = "hivra mesh ask" } = {},
) {
  const { localPeers, cloudPeers, all } = partitionPeersByLocation(candidates);
  const scopeNote = location ? ` (${location} only)` : ` (${localPeers.length} local, ${cloudPeers.length} cloud)`;
  const numbered = all.map((p, idx) => {
    const repo = p.repo_label || "workspace";
    const rt = formatRuntimeDisplayName(p.runtime);
    const topic = p.summary ? ` · "${truncateCell(p.summary, 44)}"` : "";
    return `  ${idx + 1}. ${rt} · ${repo}${topic} (${formatPeerLine(p)})`;
  });
  const firstRepo = all[0]?.repo_label && all[0].repo_label !== "workspace" ? all[0].repo_label : all[0]?.peer_id || "<peer_id>";
  const lines = [
    `Ambiguous peer "${needle}" matches ${all.length} online agents${scopeNote}:`,
    ...numbered,
    `Re-run with a number (${command} 1 "<message>"), repo name (${command} ${firstRepo} "<message>"), exact peer_id, or --local / --cloud.`,
  ];
  return lines.join("\n");
}

export function resolvePeerMatch(peers = [], needle = "", { location, command } = {}) {
  const key = String(needle || "").trim().toLowerCase();
  if (!key) return { status: "none", peer: null, candidates: [] };

  const requestedLocation =
    location === "local" || location === "cloud"
      ? location
      : undefined;

  const normalized = peers.map(normalizePeerRecord).filter(Boolean);
  const pool = requestedLocation
    ? normalized.filter((p) => p.location === requestedLocation)
    : normalized;

  if (pool.length === 0) {
    return { status: "none", peer: null, candidates: [] };
  }

  // 1. Exact peer_id match
  const exact = pool.find((p) => p.peer_id.toLowerCase() === key);
  if (exact) {
    return { status: "matched", peer: exact, candidates: [exact] };
  }

  // 1b. Exact alias match
  const byAlias = pool.filter((p) => p.alias && p.alias.toLowerCase() === key);
  if (byAlias.length === 1) {
    return { status: "matched", peer: byAlias[0], candidates: byAlias };
  }
  if (byAlias.length > 1) {
    return {
      status: "ambiguous",
      peer: null,
      candidates: byAlias,
      error: formatAmbiguousPeerError(needle, byAlias, { location: requestedLocation, command }),
    };
  }

  // 2. Exact runtime, computer_id, or host_label match
  const byExactField = pool.filter(
    (p) =>
      p.runtime.toLowerCase() === key ||
      (p.computer_id && p.computer_id.toLowerCase() === key) ||
      (p.host_label && p.host_label.toLowerCase() === key),
  );
  if (byExactField.length === 1) {
    return { status: "matched", peer: byExactField[0], candidates: byExactField };
  }
  if (byExactField.length > 1) {
    return {
      status: "ambiguous",
      peer: null,
      candidates: byExactField,
      error: formatAmbiguousPeerError(needle, byExactField, { location: requestedLocation, command }),
    };
  }

  // Canonical peer_ids (local:... / cloud:...) must never substring-match a different peer.
  if (/^(local|cloud):/i.test(key)) {
    return { status: "none", peer: null, candidates: [] };
  }

  // 3. Partial match across peer_id, host_label, computer_id, repo_label
  const partial = pool.filter(
    (p) =>
      p.peer_id.toLowerCase().includes(key) ||
      (p.host_label && p.host_label.toLowerCase().includes(key)) ||
      (p.computer_id && p.computer_id.toLowerCase().includes(key)) ||
      (p.repo_label && p.repo_label.toLowerCase().includes(key)),
  );
  if (partial.length === 1) {
    return { status: "matched", peer: partial[0], candidates: partial };
  }
  if (partial.length > 1) {
    return {
      status: "ambiguous",
      peer: null,
      candidates: partial,
      error: formatAmbiguousPeerError(needle, partial, { location: requestedLocation, command }),
    };
  }

  return { status: "none", peer: null, candidates: [] };
}
