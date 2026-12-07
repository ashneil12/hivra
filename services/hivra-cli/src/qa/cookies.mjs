import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export function resolveQaCookiesDir({ cookiesDir, homeDir = os.homedir(), env = process.env } = {}) {
  const raw =
    (typeof cookiesDir === "string" && cookiesDir.trim()) ||
    (typeof env?.HIVRA_QA_COOKIES_DIR === "string" && env.HIVRA_QA_COOKIES_DIR.trim()) ||
    path.join(homeDir, ".config", "hivra", "qa-cookies");
  return path.resolve(raw);
}

export function normalizeDomainEntry(raw) {
  let d = String(raw || "").trim().toLowerCase();
  if (!d) return "";
  if (d.includes("://")) {
    try {
      d = new URL(d).hostname.toLowerCase();
    } catch {
      return "";
    }
  }
  while (d.startsWith(".")) d = d.slice(1);
  while (d.endsWith(".")) d = d.slice(0, -1);
  if (!d || d.includes("/") || d.includes(" ") || d.includes("..")) return "";
  return d;
}

export function domainMatchesAllowed(cookieDomain, allowedDomains) {
  const cd = normalizeDomainEntry(cookieDomain);
  if (!cd) return false;
  for (const rawAllowed of allowedDomains || []) {
    const allowed = normalizeDomainEntry(rawAllowed);
    if (!allowed) continue;
    if (cd === allowed || cd.endsWith(`.${allowed}`) || allowed.endsWith(`.${cd}`)) {
      return true;
    }
  }
  return false;
}

export function cookieMatchesHostname(cookieDomain, hostname) {
  const host = normalizeDomainEntry(hostname);
  const cd = normalizeDomainEntry(cookieDomain);
  if (!host || !cd) return false;
  if (host === cd) return true;
  if (String(cookieDomain || "").trim().startsWith(".")) {
    return host.endsWith(`.${cd}`);
  }
  return host.endsWith(`.${cd}`);
}

export function parseCookieFileText(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return [];

  // 1. JSON array (Cookie-Editor / EditThisCookie / Playwright storageState)
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.cookies)
          ? parsed.cookies
          : [];
      return list
        .filter((c) => c && typeof c === "object" && typeof c.name === "string" && typeof c.value === "string")
        .map((c) => ({
          name: String(c.name).trim(),
          value: String(c.value),
          domain: String(c.domain || (c.url ? new URL(c.url).hostname : "")).trim(),
          path: typeof c.path === "string" && c.path.trim() ? c.path.trim() : "/",
          secure: Boolean(c.secure),
          httpOnly: Boolean(c.httpOnly),
          sameSite: typeof c.sameSite === "string" ? c.sameSite : undefined,
          expires: Number.isFinite(Number(c.expirationDate ?? c.expires))
            ? Number(c.expirationDate ?? c.expires)
            : undefined,
        }))
        .filter((c) => c.name && c.domain);
    } catch {
      // Fall through to Netscape format.
    }
  }

  // 2. Netscape cookies.txt (tab-separated 7 columns)
  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let effective = line;
    let httpOnly = false;
    if (effective.startsWith("#HttpOnly_")) {
      httpOnly = true;
      effective = effective.slice("#HttpOnly_".length);
    } else if (effective.startsWith("#")) {
      continue;
    }
    const cols = effective.split("\t");
    if (cols.length < 7) continue;
    const [domain, _flag, cookiePath, secureStr, expStr, name, ...rest] = cols;
    const value = rest.join("\t");
    if (!domain || !name) continue;
    const expNum = Number(expStr);
    out.push({
      name: name.trim(),
      value,
      domain: domain.trim(),
      path: cookiePath?.trim() || "/",
      secure: String(secureStr || "").toUpperCase() === "TRUE",
      httpOnly,
      expires: Number.isFinite(expNum) && expNum > 0 ? expNum : undefined,
    });
  }
  return out;
}

function validateProfileName(profile) {
  const clean = String(profile || "").trim();
  if (!PROFILE_NAME_RE.test(clean)) {
    throw new Error(`Invalid cookie profile name "${profile}". Use letters, numbers, '.', '_', or '-'.`);
  }
  return clean;
}

function profileFilePath(profile, opts) {
  return path.join(resolveQaCookiesDir(opts), `${validateProfileName(profile)}.json`);
}

/**
 * Strictly domain-scoped cookie import: parses Netscape cookies.txt or JSON,
 * drops EVERY cookie outside `allowDomains`, and saves only the minimal needed
 * cookies to a 0600 local profile. Never returns raw cookie values.
 */
export function importScopedQaCookies({
  profile,
  rawText,
  filePath,
  allowDomains = [],
  cookiesDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const safeProfile = validateProfileName(profile);
  const domains = Array.from(
    new Set((Array.isArray(allowDomains) ? allowDomains : [allowDomains]).map(normalizeDomainEntry).filter(Boolean)),
  );
  if (domains.length === 0) {
    throw new Error(
      "At least one allowed domain is required (--allow-domains example.com). Hivra never imports unrelated cookies.",
    );
  }

  const content = rawText !== undefined ? String(rawText) : fs.readFileSync(path.resolve(String(filePath)), "utf8");
  const parsed = parseCookieFileText(content);
  const kept = [];
  let dropped = 0;

  for (const c of parsed) {
    if (domainMatchesAllowed(c.domain, domains)) {
      kept.push(c);
    } else {
      dropped += 1;
    }
  }

  const target = profileFilePath(safeProfile, { cookiesDir, homeDir, env });
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const record = {
    version: 1,
    profile: safeProfile,
    allowDomains: domains,
    updatedAt: new Date().toISOString(),
    cookies: kept,
  };
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // ignore
  }
  fs.renameSync(tmp, target);

  return {
    ok: true,
    profile: safeProfile,
    allowDomains: domains,
    totalParsed: parsed.length,
    importedCount: kept.length,
    droppedUnrelatedCount: dropped,
    cookieNames: kept.map((c) => ({ name: c.name, domain: c.domain })),
    profilePath: target,
  };
}

export function loadScopedQaCookiesForUrl({
  profile,
  targetUrl,
  cookiesDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const target = profileFilePath(profile, { cookiesDir, homeDir, env });
  if (!fs.existsSync(target)) {
    throw new Error(`QA cookie profile "${profile}" not found. Import scoped cookies first with 'hivra qa cookies import'.`);
  }
  const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
  const allowDomains = Array.isArray(parsed?.allowDomains) ? parsed.allowDomains : [];
  const allCookies = Array.isArray(parsed?.cookies) ? parsed.cookies : [];
  if (!targetUrl) {
    return { profile, allowDomains, cookies: allCookies };
  }
  let hostname = "";
  try {
    hostname = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    return { profile, allowDomains, cookies: [] };
  }
  if (!domainMatchesAllowed(hostname, allowDomains)) {
    return { profile, allowDomains, cookies: [] };
  }
  const matched = allCookies.filter((c) => cookieMatchesHostname(c.domain, hostname));
  return { profile, allowDomains, cookies: matched };
}

export function listQaCookieProfiles({ cookiesDir, homeDir = os.homedir(), env = process.env } = {}) {
  const dir = resolveQaCookiesDir({ cookiesDir, homeDir, env });
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, entry.name), "utf8"));
      out.push({
        profile: parsed.profile || entry.name.replace(/\.json$/, ""),
        allowDomains: Array.isArray(parsed.allowDomains) ? parsed.allowDomains : [],
        cookieCount: Array.isArray(parsed.cookies) ? parsed.cookies.length : 0,
        cookieNames: Array.isArray(parsed.cookies) ? parsed.cookies.map((c) => c.name) : [],
        updatedAt: parsed.updatedAt || null,
      });
    } catch {
      // ignore corrupt profile
    }
  }
  return out;
}

export function clearQaCookieProfile({ profile, cookiesDir, homeDir = os.homedir(), env = process.env } = {}) {
  const target = profileFilePath(profile, { cookiesDir, homeDir, env });
  const existed = fs.existsSync(target);
  if (existed) fs.unlinkSync(target);
  return { ok: true, profile, deleted: existed };
}
