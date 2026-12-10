import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function normalizeProjectSlug(raw) {
  if (typeof raw !== "string") return null;
  let cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-");
  while (cleaned.startsWith("-") || cleaned.startsWith(".")) cleaned = cleaned.slice(1);
  while (cleaned.endsWith("-") || cleaned.endsWith(".")) cleaned = cleaned.slice(0, -1);
  cleaned = cleaned.slice(0, 64);
  if (!cleaned || !PROJECT_SLUG_RE.test(cleaned)) return null;
  return cleaned;
}

export function loadProjectAliases({ homeDir = os.homedir(), env = process.env, cliDir } = {}) {
  const candidates = [];
  if (cliDir && typeof cliDir === "string") {
    candidates.push(path.join(cliDir, "project-aliases.json"));
  }
  if (env?.HIVRA_STATE_DIR) {
    candidates.push(path.join(env.HIVRA_STATE_DIR, "project-aliases.json"));
  }
  if (homeDir) {
    candidates.push(path.join(homeDir, ".hivra", "project-aliases.json"));
    candidates.push(path.join(homeDir, ".config", "hivra", "project-aliases.json"));
  }
  const aliases = Object.create(null);
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      for (const [k, v] of Object.entries(parsed)) {
        const nk = normalizeProjectSlug(k);
        const nv = normalizeProjectSlug(String(v || ""));
        if (nk && nv && !aliases[nk]) aliases[nk] = nv;
      }
    } catch {
      // Ignore corrupt or unreadable alias file
    }
  }
  return aliases;
}

function parseRepoNameFromRemoteUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return null;
  // Support ssh (git@github.com:org/repo.git), https (https://github.com/org/repo.git), or local paths
  let last = trimmed;
  while (last.endsWith("/")) last = last.slice(0, -1);
  const colonIdx = last.lastIndexOf(":");
  const slashIdx = last.lastIndexOf("/");
  const sep = Math.max(colonIdx, slashIdx);
  if (sep >= 0) last = last.slice(sep + 1);
  return normalizeProjectSlug(last);
}

function findGitCommonDir(startDir) {
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < 24; depth += 1) {
    const dotGit = path.join(cur, ".git");
    try {
      const st = fs.lstatSync(dotGit);
      if (st.isDirectory()) {
        return { worktreeRoot: cur, commonDir: dotGit };
      }
      if (st.isFile()) {
        const content = fs.readFileSync(dotGit, "utf8");
        const m = content.match(/^gitdir:\s*(.+)$/im);
        if (m && m[1]) {
          const gitDir = path.resolve(cur, m[1].trim());
          const commonDirFile = path.join(gitDir, "commondir");
          if (fs.existsSync(commonDirFile)) {
            const relCommon = fs.readFileSync(commonDirFile, "utf8").trim();
            if (relCommon) {
              return { worktreeRoot: cur, commonDir: path.resolve(gitDir, relCommon) };
            }
          }
          return { worktreeRoot: cur, commonDir: gitDir };
        }
      }
    } catch {
      // Keep walking up
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function readOriginUrlFromGitConfig(commonDir) {
  try {
    const cfgPath = path.join(commonDir, "config");
    if (!fs.existsSync(cfgPath)) return null;
    const raw = fs.readFileSync(cfgPath, "utf8");
    const lines = raw.split(/\r?\n/);
    let inOrigin = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("[")) {
        inOrigin = /^\[remote\s+"origin"\]$/i.test(trimmed);
        continue;
      }
      if (inOrigin) {
        const m = trimmed.match(/^url\s*=\s*(.+)$/i);
        if (m && m[1]) return m[1].trim();
      }
    }
  } catch {
    // Ignore unreadable git config
  }
  return null;
}

export function resolveCanonicalProjectSlug({
  cwd = null,
  explicitProject = null,
  homeDir = os.homedir(),
  env = process.env,
  cliDir,
  aliases: providedAliases,
} = {}) {
  const aliases = providedAliases || loadProjectAliases({ homeDir, env, cliDir });
  const applyAlias = (slug) => {
    if (!slug) return null;
    return aliases[slug] || slug;
  };

  if (typeof explicitProject === "string" && explicitProject.trim()) {
    return applyAlias(normalizeProjectSlug(explicitProject));
  }

  if (typeof cwd === "string" && cwd.trim()) {
    const resolvedCwd = path.resolve(cwd.trim());
    const gitInfo = findGitCommonDir(resolvedCwd);
    if (gitInfo) {
      const originUrl = readOriginUrlFromGitConfig(gitInfo.commonDir);
      const fromOrigin = parseRepoNameFromRemoteUrl(originUrl);
      if (fromOrigin) return applyAlias(fromOrigin);
      const parentOfCommon =
        path.basename(gitInfo.commonDir) === ".git"
          ? path.basename(path.dirname(gitInfo.commonDir))
          : path.basename(gitInfo.worktreeRoot);
      const fromGitRoot = normalizeProjectSlug(parentOfCommon);
      if (fromGitRoot) return applyAlias(fromGitRoot);
    }
    const base = normalizeProjectSlug(path.basename(resolvedCwd));
    if (base && base !== "home" && base !== "users" && base !== "tmp" && base !== "root") {
      return applyAlias(base);
    }
  }

  return null;
}

function containsBoundedPhrase(haystack, needle) {
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    const before = idx === 0 ? "" : haystack[idx - 1];
    const after = idx + needle.length >= haystack.length ? "" : haystack[idx + needle.length];
    const beforeOk = !before || !/[a-z0-9]/.test(before);
    const afterOk = !after || !/[a-z0-9]/.test(after);
    if (beforeOk && afterOk) return true;
    idx = haystack.indexOf(needle, idx + 1);
  }
  return false;
}

export function detectExplicitProjectMention(query, knownProjects = []) {
  const q = String(query || "").trim().toLowerCase();
  if (!q || !Array.isArray(knownProjects) || knownProjects.length === 0) return null;
  const tokens = new Set();
  for (const rawTok of q.split(/[^a-z0-9._-]+/)) {
    let tok = rawTok;
    while (tok.startsWith(".") || tok.startsWith("-")) tok = tok.slice(1);
    while (tok.endsWith(".") || tok.endsWith("-")) tok = tok.slice(0, -1);
    if (tok) tokens.add(tok);
  }
  // Prefer longest matching project slug first so "hivra-cloud" beats "hivra" if both exist
  const sorted = [...new Set(knownProjects.map((p) => normalizeProjectSlug(String(p || ""))).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  for (const slug of sorted) {
    if (slug.length < 3) continue;
    if (tokens.has(slug)) return slug;
    if (slug.includes("-") && containsBoundedPhrase(q, slug)) return slug;
    const spaced = slug.replace(/[-_]+/g, " ");
    if (spaced.includes(" ") && containsBoundedPhrase(q, spaced)) return slug;
  }
  return null;
}
