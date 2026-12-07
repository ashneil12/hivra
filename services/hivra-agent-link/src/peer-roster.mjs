import path from "node:path";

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
  { location, command = "hivra peer send" } = {},
) {
  const { localPeers, cloudPeers, all } = partitionPeersByLocation(candidates);
  const scopeNote = location ? ` (${location} only)` : ` (${localPeers.length} local, ${cloudPeers.length} cloud)`;
  const lines = [
    `Ambiguous peer "${needle}" matches ${all.length} online agents${scopeNote}:`,
    ...all.map((p) => formatPeerLine(p)),
    `Re-run with the exact peer_id or pass --local / --cloud (e.g. ${command} ${all[0]?.peer_id || "<peer_id>"} "<message>").`,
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
