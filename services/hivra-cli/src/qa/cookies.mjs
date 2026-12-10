import fs from "node:fs";
import net from "node:net";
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

function safeUrlHostname(rawUrl) {
  try {
    return new URL(String(rawUrl)).hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  } catch {
    return "";
  }
}

export function normalizeDomainEntry(raw) {
  let d = String(raw || "").trim().toLowerCase();
  if (!d) return "";
  if (d.includes("://")) {
    try {
      const u = new URL(d);
      if (u.username || u.password) return "";
      d = u.hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
    } catch {
      return "";
    }
  } else {
    if (/[\s@?#\\]/.test(d)) return "";
    if (d.startsWith("[")) {
      const bracketHost = safeUrlHostname(`http://${d}`);
      if (!bracketHost) return "";
      d = bracketHost;
    } else if (d.includes(":")) {
      const hostPort = safeUrlHostname(`http://${d}`);
      if (!hostPort) return "";
      d = hostPort;
    }
  }
  while (d.startsWith("*.")) d = d.slice(2);
  while (d.startsWith(".")) d = d.slice(1);
  while (d.endsWith(".")) d = d.slice(0, -1);
  if (!d || d.includes("*") || d.includes("/") || /[\s@?#\\]/.test(d) || d.includes("..")) return "";
  return d;
}

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au",
  "co.jp", "ne.jp", "or.jp", "com.br", "com.mx", "co.nz", "co.in",
  "vercel.app", "netlify.app", "github.io", "pages.dev", "workers.dev", "herokuapp.com",
]);

function isIpOrLocalhost(normalized) {
  return normalized === "localhost" || net.isIP(normalized) !== 0;
}

function isAllowedScopeDomain(normalized) {
  if (!normalized) return false;
  if (isIpOrLocalhost(normalized)) return true;
  if (normalized.includes(":")) return false;
  if (!normalized.includes(".")) return false;
  if (/^\d+(?:\.\d+)+$/.test(normalized) && net.isIP(normalized) === 0) return false;
  if (MULTI_PART_PUBLIC_SUFFIXES.has(normalized)) return false;
  return true;
}

export function domainMatchesAllowed(cookieDomain, allowedDomains) {
  const cd = normalizeDomainEntry(cookieDomain);
  if (!cd) return false;
  for (const rawAllowed of allowedDomains || []) {
    if (String(rawAllowed || "").includes("*")) continue;
    const allowed = normalizeDomainEntry(rawAllowed);
    if (!isAllowedScopeDomain(allowed)) continue;
    if (cd === allowed) return true;
    if (!isIpOrLocalhost(allowed) && !isIpOrLocalhost(cd) && cd.endsWith(`.${allowed}`)) {
      return true;
    }
  }
  return false;
}

export function cookieMatchesHostname(cookieOrDomain, hostname) {
  const host = normalizeDomainEntry(hostname);
  const isObj = typeof cookieOrDomain === "object" && cookieOrDomain !== null;
  const rawDomain = isObj ? cookieOrDomain.domain : cookieOrDomain;
  const rawTrim = String(rawDomain || "").trim();
  const hostOnly = isObj
    ? cookieOrDomain.hostOnly === true || (cookieOrDomain.hostOnly === undefined && !rawTrim.startsWith("."))
    : !rawTrim.startsWith(".");
  const cd = normalizeDomainEntry(rawDomain);
  if (!host || !cd) return false;
  if (!isAllowedScopeDomain(cd)) return false;
  if (host === cd) return true;
  if (hostOnly || isIpOrLocalhost(cd) || isIpOrLocalhost(host)) return false;
  return host.endsWith(`.${cd}`);
}

function cookieMatchesPath(cookiePath, requestPathname) {
  const cp = typeof cookiePath === "string" && cookiePath.startsWith("/") ? cookiePath : "/";
  const reqPath = typeof requestPathname === "string" && requestPathname.startsWith("/") ? requestPathname : "/";
  if (reqPath === cp) return true;
  if (cp.endsWith("/")) return reqPath.startsWith(cp);
  return reqPath.startsWith(`${cp}/`);
}

function normalizeSameSite(raw) {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "strict") return "Strict";
  if (v === "lax") return "Lax";
  if (v === "none" || v === "no_restriction") return "None";
  return undefined;
}

function normalizeExpires(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n > 1e12 ? Math.floor(n / 1000) : n;
}

export function parseCookieFileText(rawText) {
  const raw = String(rawText || "").replace(/^\uFEFF/, "");
  const text = raw.trim();
  if (!text) return [];

  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.cookies)
          ? parsed.cookies
          : [];
      return list
        .map((c) => {
          if (!c || typeof c !== "object") return null;
          const name = c.name ?? c.Name;
          const value = c.value ?? c.Value;
          if (typeof name !== "string" || value === undefined || value === null) return null;
          const domainRaw = c.domain ?? c.Domain ?? c.host ?? (c.url ? safeUrlHostname(c.url) : "");
          const domain = String(domainRaw || "").trim();
          if (!name.trim() || !domain) return null;
          const sameSite = normalizeSameSite(c.sameSite ?? c.SameSite);
          const expires = normalizeExpires(c.expirationDate ?? c.expires ?? c.expiry);
          return {
            name: name.trim(),
            value: String(value),
            domain,
            path: typeof c.path === "string" && c.path.trim() ? c.path.trim() : "/",
            secure: Boolean(c.secure ?? c.Secure),
            httpOnly: Boolean(c.httpOnly ?? c.HttpOnly),
            ...(typeof c.hostOnly === "boolean" ? { hostOnly: c.hostOnly } : {}),
            ...(sameSite ? { sameSite } : {}),
            ...(expires !== undefined ? { expires } : {}),
          };
        })
        .filter(Boolean);
    } catch {
      // Fall through to Netscape format.
    }
  }

  const out = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const line = rawLine.replace(/^[ \t]+/, "");
    let effective = line;
    let httpOnly = false;
    if (/^#HttpOnly_/i.test(effective)) {
      httpOnly = true;
      effective = effective.slice("#HttpOnly_".length);
    } else if (effective.startsWith("#")) {
      continue;
    }
    const cols = effective.split("\t");
    if (cols.length < 7) continue;
    const [rawDomain, includeSubdomains, cookiePath, secureStr, expStr, rawName, ...rest] = cols;
    const domain = String(rawDomain || "").trim();
    const name = String(rawName || "").trim();
    const value = rest.join("\t");
    if (!domain || !name) continue;
    const expires = normalizeExpires(expStr);
    out.push({
      name,
      value,
      domain,
      path: cookiePath?.trim() || "/",
      secure: String(secureStr || "").toUpperCase() === "TRUE",
      httpOnly,
      hostOnly: String(includeSubdomains || "").trim().toUpperCase() !== "TRUE",
      ...(expires !== undefined ? { expires } : {}),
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
  const rawAllowList = Array.isArray(allowDomains) ? allowDomains : [allowDomains];
  for (const entry of rawAllowList) {
    if (String(entry || "").includes("*")) {
      throw new Error(
        `Wildcard domain "${entry}" is rejected in --allow-domains. Provide exact domain(s) (e.g. app.example.com or 127.0.0.1).`,
      );
    }
  }
  const domains = Array.from(
    new Set(
      rawAllowList
        .map(normalizeDomainEntry)
        .filter(isAllowedScopeDomain),
    ),
  );
  if (domains.length === 0) {
    throw new Error(
      "At least one specific allowed domain is required (--allow-domains app.example.com or 127.0.0.1). Wildcards and bare TLDs are rejected.",
    );
  }

  const content = rawText !== undefined ? String(rawText) : fs.readFileSync(path.resolve(String(filePath)), "utf8");
  const parsed = parseCookieFileText(content);
  const kept = [];
  let dropped = 0;
  const droppedCounts = new Map();

  for (const c of parsed) {
    if (domainMatchesAllowed(c.domain, domains)) {
      const cd = normalizeDomainEntry(c.domain);
      const isHostPrefix = String(c.name || "").startsWith("__Host-");
      const rawHasLeadingDot = String(c.domain || "").trim().startsWith(".");
      const isHostOnly = isHostPrefix || c.hostOnly === true || (c.hostOnly === undefined && !rawHasLeadingDot);
      kept.push({
        ...c,
        domain: !isHostOnly && rawHasLeadingDot && !isIpOrLocalhost(cd) ? `.${cd}` : cd,
        ...(isHostPrefix ? { hostOnly: true, secure: true, path: "/" } : {}),
      });
    } else {
      dropped += 1;
      const d = normalizeDomainEntry(c.domain) || String(c.domain || "unknown");
      droppedCounts.set(d, (droppedCounts.get(d) || 0) + 1);
    }
  }

  const droppedDomains = Array.from(droppedCounts.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([domain, count]) => ({ domain, count }));

  const target = profileFilePath(safeProfile, { cookiesDir, homeDir, env });
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // ignore on platforms without POSIX chmod
  }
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
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // ignore
  }

  return {
    ok: true,
    profile: safeProfile,
    allowDomains: domains,
    totalParsed: parsed.length,
    importedCount: kept.length,
    droppedUnrelatedCount: dropped,
    droppedDomains,
    cookieNames: kept.map((c) => ({ name: c.name, domain: c.domain })),
    profilePath: target,
    fileMode: "0600",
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
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(target, "utf8"));
  } catch (err) {
    throw new Error(`QA cookie profile "${profile}" is corrupted: ${err instanceof Error ? err.message : String(err)}`);
  }
  const allowDomains = Array.isArray(parsed?.allowDomains) ? parsed.allowDomains : [];
  const allCookies = Array.isArray(parsed?.cookies) ? parsed.cookies : [];
  if (!targetUrl) {
    return { profile, allowDomains, cookies: [] };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(targetUrl);
  } catch {
    return { profile, allowDomains, cookies: [] };
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return { profile, allowDomains, cookies: [] };
  }
  const hostname = parsedUrl.hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (!domainMatchesAllowed(hostname, allowDomains)) {
    return { profile, allowDomains, cookies: [] };
  }
  const isHttps = parsedUrl.protocol === "https:";
  const nowSec = Date.now() / 1000;
  const matched = allCookies.filter((c) => {
    if (!domainMatchesAllowed(c.domain, allowDomains)) return false;
    const nameStr = String(c.name || "");
    const isHostPrefix = nameStr.startsWith("__Host-");
    if (isHostPrefix) {
      const cd = normalizeDomainEntry(c.domain);
      if (!cd || hostname !== cd) return false;
      const cp = typeof c.path === "string" && c.path.trim() ? c.path.trim() : "/";
      if (cp !== "/") return false;
    } else if (!cookieMatchesHostname(c, hostname)) {
      return false;
    }
    const isSecureCookie = Boolean(c.secure) || nameStr.startsWith("__Secure-") || isHostPrefix;
    if (isSecureCookie && !isHttps) return false;
    if (typeof c.expires === "number" && Number.isFinite(c.expires) && c.expires > 0 && c.expires <= nowSec) return false;
    if (!cookieMatchesPath(c.path, parsedUrl.pathname)) return false;
    return true;
  });
  return { profile, allowDomains, cookies: matched };
}

export function collectScopedCookiesForSteps({ profile, steps, cookiesDir, homeDir = os.homedir(), env = process.env }) {
  const gotoUrls = (steps || [])
    .filter((s) => String(s?.action || "").toLowerCase() === "goto" && s?.url)
    .map((s) => String(s.url));
  const seen = new Set();
  const cookies = [];
  let allowDomains = [];
  if (gotoUrls.length === 0) {
    // Still verify profile exists and expose allowDomains, while returning zero cookies without a goto URL.
    const meta = loadScopedQaCookiesForUrl({ profile, targetUrl: "", cookiesDir, homeDir, env });
    return { profile, allowDomains: meta.allowDomains, cookies: [] };
  }
  for (const targetUrl of gotoUrls) {
    const loaded = loadScopedQaCookiesForUrl({
      profile,
      targetUrl,
      cookiesDir,
      homeDir,
      env,
    });
    allowDomains = loaded.allowDomains;
    for (const c of loaded.cookies) {
      const key = `${c.name}|${c.domain}|${c.path || "/"}`;
      if (seen.has(key)) continue;
      seen.add(key);
      cookies.push(c);
    }
  }
  return { profile, allowDomains, cookies };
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
