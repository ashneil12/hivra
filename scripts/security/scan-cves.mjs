#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CISA_KEV_URL =
  "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json";

const SEVERITY_RANK = {
  CRITICAL: 4,
  HIGH: 3,
  MEDIUM: 2,
  MODERATE: 2,
  LOW: 1,
  UNKNOWN: 0,
};

export function parseSemver(raw) {
  if (!raw || typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^[v=^~]+/, "");
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
  };
}

export function isSameMajor(installedVersion, fixedVersion) {
  const a = parseSemver(installedVersion);
  const b = parseSemver(fixedVersion);
  if (!a || !b) return false;
  if (a.major === 0 && b.major === 0) {
    return a.minor === b.minor;
  }
  return a.major === b.major;
}

export function parseSeverity(vuln, groupMaxSeverity = null) {
  const dbSev = String(vuln?.database_specific?.severity || "").toUpperCase();
  if (dbSev === "CRITICAL") return { label: "CRITICAL", score: null };
  if (dbSev === "HIGH") return { label: "HIGH", score: null };
  if (dbSev === "MODERATE" || dbSev === "MEDIUM") return { label: "MEDIUM", score: null };
  if (dbSev === "LOW") return { label: "LOW", score: null };

  const numericCandidates = [];
  if (groupMaxSeverity !== null && groupMaxSeverity !== undefined && groupMaxSeverity !== "") {
    const n = Number(groupMaxSeverity);
    if (Number.isFinite(n)) numericCandidates.push(n);
  }
  for (const s of vuln?.severity || []) {
    const n = Number(s?.score);
    if (Number.isFinite(n)) numericCandidates.push(n);
  }
  if (numericCandidates.length > 0) {
    const score = Math.max(...numericCandidates);
    if (score >= 9.0) return { label: "CRITICAL", score };
    if (score >= 7.0) return { label: "HIGH", score };
    if (score >= 4.0) return { label: "MEDIUM", score };
    if (score > 0) return { label: "LOW", score };
  }
  return { label: "UNKNOWN", score: null };
}

function compareSemverParts(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export function extractFixedVersion(vuln, packageName, ecosystem, installedVersion = null) {
  const fixedVersions = [];
  for (const affected of vuln?.affected || []) {
    const pkg = affected?.package;
    if (pkg?.name && packageName && pkg.name !== packageName) continue;
    if (pkg?.ecosystem && ecosystem && pkg.ecosystem.toLowerCase() !== ecosystem.toLowerCase()) {
      continue;
    }
    for (const range of affected?.ranges || []) {
      for (const event of range?.events || []) {
        if (event?.fixed) fixedVersions.push(event.fixed);
      }
    }
  }
  if (fixedVersions.length === 0) return null;
  const unique = [...new Set(fixedVersions)];
  const installed = parseSemver(installedVersion);
  const parsed = unique.map((raw) => ({ raw, sv: parseSemver(raw) }));
  if (installed) {
    const sameMajorAbove = parsed
      .filter((item) => item.sv && item.sv.major === installed.major && compareSemverParts(item.sv, installed) > 0)
      .sort((a, b) => compareSemverParts(a.sv, b.sv));
    if (sameMajorAbove.length > 0) return sameMajorAbove[0].raw;

    const anyAbove = parsed
      .filter((item) => item.sv && compareSemverParts(item.sv, installed) > 0)
      .sort((a, b) => compareSemverParts(a.sv, b.sv));
    if (anyAbove.length > 0) return anyAbove[0].raw;
  }
  const sortedSemver = parsed.filter((item) => item.sv).sort((a, b) => compareSemverParts(b.sv, a.sv));
  return sortedSemver.length > 0 ? sortedSemver[0].raw : unique.sort().at(-1);
}

export function matchKevSet(ids, kevSet) {
  if (!kevSet || kevSet.size === 0) return [];
  const matched = [];
  for (const id of ids || []) {
    if (typeof id === "string" && kevSet.has(id.toUpperCase())) {
      matched.push(id.toUpperCase());
    }
  }
  return matched;
}

export function classifyFinding(finding) {
  const source = String(finding.source || "").replace(/\\/g, "/").replace(/^\.\//, "");
  const severity = String(finding.severity || "UNKNOWN").toUpperCase();
  const isCriticalOrHigh = severity === "CRITICAL" || severity === "HIGH";
  const isUrgent = Boolean(finding.kev) || isCriticalOrHigh;

  if (source.startsWith("dashboard/provisioner/")) {
    return "requires-provisioner-release";
  }

  if (!finding.fixedVersion) {
    return isUrgent ? "unpatched-zero-day" : "manual-or-major";
  }

  if (
    String(finding.ecosystem || "").toLowerCase() === "npm" &&
    isUrgent &&
    isSameMajor(finding.version, finding.fixedVersion)
  ) {
    return "auto-patch-safe";
  }

  return "manual-or-major";
}

export const VULNERABLE_BASE_IMAGE_DIGESTS = Object.freeze({
  "sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694":
    "vulnerable-node-22.23.5-pre-2026-12-09 (CVE-2026-143941/143942/143943/143948; upgrade to >=22.24.0)",
  "sha256:2117f713a417f3aff682ac8f5bc2ebbdf1beed51f36e67ab1e0fd3866b6d2d8f":
    "vulnerable-node-22.23.4-pre-2026-12-09 (CVE-2026-143941/143942/143943/143948; upgrade to >=22.24.0)",
  "sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb":
    "vulnerable-node-22.23.5-pre-2026-12-09 (CVE-2026-143941/143942/143943/143948; upgrade to >=22.24.0)",
  "sha256:dd5847a04b0deee391fa145f1f4c6d214196668b6bcc7988ebed67249f226844":
    "vulnerable-node-22.23.2-pre-2026-12-09 (CVE-2026-143941/143942/143943/143948; upgrade to >=22.24.0)",
  "sha256:e6cfc3514df35d1cb534e83f9279a242ad6e578692ab7b56d73dadcc7c4354a0":
    "vulnerable-node-26.10.0-pre-2026-12-09 (CRITICAL CVE-2026-143945 + CVE-2026-143941/143942/143943/143948; upgrade to >=26.15.1)",
  "sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32":
    "vulnerable-node-22.23.2-pre-2026-12-09 (CVE-2026-143941/143942/143943/143948; upgrade to >=22.24.0)",
  "sha256:7702d8aa4d5910871692af4480eb3ba86f23047a6417a44d857d06c95d060d3f":
    "vulnerable-node-22.23.4-pre-2026-12-09 (CVE-2026-143941/143942/143943/143948; upgrade to >=22.24.0)",
  "sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5":
    "vulnerable-node-22.23.2-pre-2026-12-09 (CVE-2026-143941/143942/143943/143948; upgrade to >=22.24.0)",
});

function splitDockerfileLogicalLines(content) {
  const rawLines = content.split(/\r?\n/);
  const logical = [];
  let acc = "";
  let startLine = 0;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const trimmed = line.trim();
    if (!acc) {
      if (!trimmed || trimmed.startsWith("#")) continue;
      startLine = i + 1;
    } else if (trimmed.startsWith("#")) {
      continue;
    }

    if (line.trimEnd().endsWith("\\")) {
      const withoutSlash = line.trimEnd().slice(0, -1);
      acc = acc ? `${acc} ${withoutSlash.trimStart()}` : withoutSlash;
    } else {
      acc = acc ? `${acc} ${line.trimStart()}` : line;
      logical.push({ line: startLine, text: acc.trim() });
      acc = "";
      startLine = 0;
    }
  }
  if (acc) {
    logical.push({ line: startLine, text: acc.trim() });
  }
  return logical;
}

function parseArgDeclarations(rest) {
  const entries = [];
  let i = 0;
  const len = rest.length;
  while (i < len) {
    while (i < len && /\s/.test(rest[i])) i += 1;
    if (i >= len) break;
    let token = "";
    let quote = null;
    while (i < len) {
      const ch = rest[i];
      if (quote) {
        if (ch === "\\" && quote === '"' && i + 1 < len) {
          token += rest[i + 1];
          i += 2;
          continue;
        }
        if (ch === quote) {
          quote = null;
          i += 1;
          continue;
        }
        token += ch;
        i += 1;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        i += 1;
      } else if (/\s/.test(ch)) {
        break;
      } else {
        token += ch;
        i += 1;
      }
    }
    const eq = token.indexOf("=");
    if (eq > 0) {
      const key = token.slice(0, eq);
      const val = token.slice(eq + 1);
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        entries.push([key, val]);
      }
    }
  }
  return entries;
}

function interpolateDockerfileArgs(input, argDefaults) {
  let out = "";
  let i = 0;
  while (i < input.length) {
    if (input[i] !== "$") {
      out += input[i];
      i += 1;
      continue;
    }
    if (input[i + 1] === "{") {
      const close = input.indexOf("}", i + 2);
      if (close === -1) {
        out += input.slice(i);
        break;
      }
      const expr = input.slice(i + 2, close);
      let varName = expr;
      let fallback = null;
      let fallbackWhenEmpty = false;
      const colonDash = expr.indexOf(":-");
      const bareDash = expr.indexOf("-");
      if (colonDash !== -1) {
        varName = expr.slice(0, colonDash);
        fallback = expr.slice(colonDash + 2);
        fallbackWhenEmpty = true;
      } else if (bareDash !== -1) {
        varName = expr.slice(0, bareDash);
        fallback = expr.slice(bareDash + 1);
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) {
        const hasVal = argDefaults.has(varName);
        const val = hasVal ? argDefaults.get(varName) : "";
        if (hasVal && (!fallbackWhenEmpty || val !== "")) {
          out += val;
        } else if (fallback !== null) {
          out += fallback;
        } else {
          out += input.slice(i, close + 1);
        }
      } else {
        out += input.slice(i, close + 1);
      }
      i = close + 1;
      continue;
    }
    let j = i + 1;
    if (j < input.length && /[A-Za-z_]/.test(input[j])) {
      j += 1;
      while (j < input.length && /[A-Za-z0-9_]/.test(input[j])) j += 1;
      const varName = input.slice(i + 1, j);
      if (argDefaults.has(varName)) {
        out += argDefaults.get(varName);
      } else {
        out += input.slice(i, j);
      }
      i = j;
      continue;
    }
    out += "$";
    i += 1;
  }
  return out;
}

export function extractDockerfileIssues(filePath, content) {
  const issues = [];
  const stageAliases = new Set();
  const globalArgDefaults = new Map();
  let seenFirstFrom = false;

  for (const { line, text } of splitDockerfileLogicalLines(content)) {
    const argInstr = /^ARG\s+(.+)$/i.exec(text);
    if (argInstr) {
      // Per Dockerfile semantics, only global ARGs declared before the first
      // FROM are in scope for FROM image resolution; stage-local ARGs must not
      // clobber global defaults.
      if (!seenFirstFrom) {
        for (const [key, val] of parseArgDeclarations(argInstr[1])) {
          if (val !== "") globalArgDefaults.set(key, val);
        }
      }
      continue;
    }

    const match = /^FROM\s+(?:--platform=\S+\s+)?([^\s]+)(?:\s+AS\s+([^\s]+))?/i.exec(text);
    if (!match) continue;
    seenFirstFrom = true;

    const imageRef = interpolateDockerfileArgs(match[1], globalArgDefaults);
    const alias = match[2];
    if (alias) stageAliases.add(alias.toLowerCase());

    const lowerRef = imageRef.toLowerCase();
    if (lowerRef === "scratch") continue;
    if (stageAliases.has(lowerRef)) continue;
    if (imageRef.includes("${") || imageRef.includes("$")) continue;

    const digestMatch = /@(sha256:[a-f0-9]{64})$/i.exec(imageRef);
    if (/:latest$/i.test(imageRef)) {
      issues.push({
        file: filePath,
        line,
        image: imageRef,
        reason: "uses-latest-tag",
      });
    } else if (!digestMatch) {
      issues.push({
        file: filePath,
        line,
        image: imageRef,
        reason: "missing-sha256-digest",
      });
    } else {
      const vulnReason = VULNERABLE_BASE_IMAGE_DIGESTS[digestMatch[1].toLowerCase()];
      if (vulnReason) {
        issues.push({
          file: filePath,
          line,
          image: imageRef,
          reason: vulnReason,
        });
      }
    }
  }
  return issues;
}

function normalizeSourcePath(rawPath, root) {
  const rel = path.isAbsolute(rawPath) ? path.relative(root, rawPath) : rawPath;
  return rel.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function parseOsvResults(osvJson, root, kevSet) {
  const findings = [];
  for (const result of osvJson?.results || []) {
    const source = normalizeSourcePath(result?.source?.path || "", root);
    for (const pkgEntry of result?.packages || []) {
      const pkg = pkgEntry?.package || {};
      const groupMaxById = new Map();
      for (const group of pkgEntry?.groups || []) {
        for (const id of group?.ids || []) {
          if (group.max_severity !== undefined) {
            groupMaxById.set(id, group.max_severity);
          }
        }
      }
      for (const vuln of pkgEntry?.vulnerabilities || []) {
        const ids = [vuln.id, ...(vuln.aliases || [])].filter(Boolean);
        const kevMatches = matchKevSet(ids, kevSet);
        const severity = parseSeverity(vuln, groupMaxById.get(vuln.id) ?? null);
        const fixedVersion = extractFixedVersion(vuln, pkg.name, pkg.ecosystem, pkg.version);
        const isDev = Array.isArray(pkgEntry?.groups)
          ? pkgEntry.groups.some((g) => g.ids?.includes(vuln.id) && g.dev === true)
          : false;

        const item = {
          id: vuln.id,
          aliases: vuln.aliases || [],
          ecosystem: pkg.ecosystem || "unknown",
          package: pkg.name || "unknown",
          version: pkg.version || "unknown",
          fixedVersion,
          severity: severity.label,
          cvss: severity.score,
          kev: kevMatches.length > 0,
          kevIds: kevMatches,
          dev: isDev,
          source,
          summary: vuln.summary || "",
        };
        item.lane = classifyFinding(item);
        findings.push(item);
      }
    }
  }
  findings.sort((a, b) => {
    if (a.kev !== b.kev) return a.kev ? -1 : 1;
    const rankDiff = (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0);
    if (rankDiff !== 0) return rankDiff;
    return `${a.source}:${a.package}:${a.id}`.localeCompare(`${b.source}:${b.package}:${b.id}`);
  });
  return findings;
}

export function buildReport({
  findings,
  dockerfileIssues,
  upstreamAdvisories,
  kevStatus,
  upstreamStatus,
  scannedAt = new Date().toISOString(),
}) {
  const countsBySeverity = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
  const countsByLane = {
    "unpatched-zero-day": 0,
    "auto-patch-safe": 0,
    "requires-provisioner-release": 0,
    "manual-or-major": 0,
  };
  let kevCount = 0;

  for (const finding of findings) {
    countsBySeverity[finding.severity] = (countsBySeverity[finding.severity] ?? 0) + 1;
    countsByLane[finding.lane] = (countsByLane[finding.lane] ?? 0) + 1;
    if (finding.kev) kevCount += 1;
  }

  return {
    schema: 1,
    scannedAt,
    kevStatus,
    upstreamStatus,
    summary: {
      totalFindings: findings.length,
      kevCount,
      countsBySeverity,
      countsByLane,
      dockerfileIssueCount: dockerfileIssues.length,
      upstreamAdvisoryCount: upstreamAdvisories.length,
      actionableCount:
        kevCount +
        countsByLane["unpatched-zero-day"] +
        countsByLane["auto-patch-safe"] +
        countsByLane["requires-provisioner-release"] +
        dockerfileIssues.length +
        upstreamAdvisories.length,
    },
    findings,
    dockerfileIssues,
    upstreamAdvisories,
  };
}

export function renderMarkdown(report) {
  const s = report.summary;
  const lines = [
    "# Hivra CVE & Exploit Security Scan",
    "",
    `- Scanned at: \`${report.scannedAt}\``,
    `- CISA KEV feed: \`${report.kevStatus}\` | Upstream advisories: \`${report.upstreamStatus}\``,
    `- Total findings: **${s.totalFindings}** (Critical: **${s.countsBySeverity.CRITICAL}**, High: **${s.countsBySeverity.HIGH}**, Medium: **${s.countsBySeverity.MEDIUM}**, Low: **${s.countsBySeverity.LOW}**, CISA KEV actively exploited: **${s.kevCount}**)`,
    `- Remediation lanes: Auto-patch-safe: **${s.countsByLane["auto-patch-safe"]}** | Unpatched Zero-Day: **${s.countsByLane["unpatched-zero-day"]}** | Sealed Provisioner: **${s.countsByLane["requires-provisioner-release"]}** | Manual/Major/Low: **${s.countsByLane["manual-or-major"]}**`,
    `- Dockerfile pin issues: **${s.dockerfileIssueCount}** | Recent Upstream Runtime advisories: **${s.upstreamAdvisoryCount}**`,
    "",
  ];

  const appendTable = (title, items) => {
    if (items.length === 0) return;
    lines.push(`## ${title} (${items.length})`, "");
    lines.push("| ID | Sev | KEV | Package | Installed | Fixed | Source |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    for (const item of items.slice(0, 40)) {
      lines.push(
        `| ${item.id} | ${item.severity} | ${item.kev ? "YES" : "no"} | \`${item.package}\` | \`${item.version}\` | \`${item.fixedVersion || "NONE"}\` | \`${item.source}\` |`,
      );
    }
    if (items.length > 40) {
      lines.push(`| ... | | | _${items.length - 40} more findings in JSON report_ | | | |`);
    }
    lines.push("");
  };

  appendTable(
    "P0: Actively Exploited (CISA KEV) & Unpatched Zero-Days",
    report.findings.filter((f) => f.kev || f.lane === "unpatched-zero-day"),
  );
  appendTable(
    "Auto-Patch-Safe (Critical/High Non-Major npm)",
    report.findings.filter((f) => f.lane === "auto-patch-safe" && !f.kev),
  );
  appendTable(
    "Sealed Provisioner Bundle (Requires Sealed Provisioner Release)",
    report.findings.filter((f) => f.lane === "requires-provisioner-release"),
  );
  appendTable(
    "Manual / Major Upgrade Required (Critical/High)",
    report.findings.filter(
      (f) => f.lane === "manual-or-major" && (f.severity === "CRITICAL" || f.severity === "HIGH"),
    ),
  );

  if (report.upstreamAdvisories.length > 0) {
    lines.push(`## Upstream Runtime Security Advisories (${report.upstreamAdvisories.length})`, "");
    lines.push("| Repo | GHSA / CVE | Severity | Published | Summary |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const adv of report.upstreamAdvisories) {
      const id = adv.cveId || adv.ghsaId;
      lines.push(
        `| \`${adv.repo}\` | ${id} | ${adv.severity} | ${adv.publishedAt.slice(0, 10)} | ${adv.summary.replace(/\|/g, "/").slice(0, 90)} |`,
      );
    }
    lines.push("");
  }

  if (report.dockerfileIssues.length > 0) {
    lines.push(`## Dockerfile Base Image Pin Issues (${report.dockerfileIssues.length})`, "");
    lines.push("| File | Line | Image | Issue |");
    lines.push("| --- | --- | --- | --- |");
    for (const issue of report.dockerfileIssues) {
      lines.push(`| \`${issue.file}\` | ${issue.line} | \`${issue.image}\` | ${issue.reason} |`);
    }
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function loadKevCatalog(offline) {
  if (offline) return { status: "skipped-offline", set: new Set() };
  try {
    const data = await fetchJsonWithTimeout(CISA_KEV_URL, { "User-Agent": "hivra-cve-scanner" });
    const set = new Set(
      (data?.vulnerabilities || [])
        .map((v) => String(v?.cveID || "").toUpperCase())
        .filter(Boolean),
    );
    return { status: `loaded (${set.size} CVEs)`, set };
  } catch (err) {
    return { status: `unavailable (${err.message})`, set: new Set() };
  }
}

async function loadUpstreamAdvisories(root, offline) {
  if (offline) return { status: "skipped-offline", advisories: [] };
  const listPath = path.join(root, "docs/upstreams/upstreams.json");
  if (!existsSync(listPath)) return { status: "no-upstreams-file", advisories: [] };
  const list = JSON.parse(readFileSync(listPath, "utf8"));
  const cutoffMs = Date.now() - 90 * 24 * 60 * 60 * 1000;
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "";
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "hivra-cve-scanner",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  const advisories = [];
  let failedCount = 0;
  for (const entry of list.repos || []) {
    if (!entry?.repo || !entry.repo.includes("/")) continue;
    try {
      const data = await fetchJsonWithTimeout(
        `https://api.github.com/repos/${entry.repo}/security-advisories?per_page=10`,
        headers,
        10_000,
      );
      if (!Array.isArray(data)) continue;
      for (const adv of data) {
        const severity = String(adv?.severity || "UNKNOWN").toUpperCase();
        const publishedMs = Date.parse(adv?.published_at || "");
        if (!Number.isFinite(publishedMs) || publishedMs < cutoffMs) continue;
        if (severity !== "CRITICAL" && severity !== "HIGH") continue;
        advisories.push({
          repo: entry.repo,
          ghsaId: adv.ghsa_id || "",
          cveId: adv.cve_id || null,
          severity,
          publishedAt: adv.published_at || "",
          summary: adv.summary || "",
          url: adv.html_url || "",
        });
      }
    } catch {
      failedCount += 1;
    }
  }
  const status = failedCount > 0 ? `partial (${failedCount} repo lookups failed)` : "loaded";
  return { status, advisories };
}

function scanTrackedDockerfiles(root) {
  let tracked = [];
  try {
    tracked = execFileSync("git", ["-C", root, "ls-files", "-z"], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    })
      .split("\0")
      .filter(Boolean);
  } catch {
    return [];
  }
  const issues = [];
  for (const rel of tracked) {
    if (!/(^|\/)Dockerfile(\.[^/]+)?$/.test(rel)) continue;
    const full = path.join(root, rel);
    if (!existsSync(full)) continue;
    issues.push(...extractDockerfileIssues(rel, readFileSync(full, "utf8")));
  }
  return issues;
}

function runOsvScanner(osvBin, root) {
  try {
    const stdout = execFileSync(osvBin, ["scan", "source", "-r", root, "--format", "json"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return JSON.parse(stdout);
  } catch (err) {
    if (err && err.status === 1 && typeof err.stdout === "string" && err.stdout.trim().startsWith("{")) {
      return JSON.parse(err.stdout);
    }
    const detail = err?.stderr ? String(err.stderr).slice(0, 400) : String(err?.message || err);
    throw new Error(`osv-scanner failed (status=${err?.status ?? "unknown"}): ${detail}`);
  }
}

export function parseArgs(argv) {
  const args = {
    root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."),
    osvBin: "osv-scanner",
    offline: false,
    jsonOut: null,
    markdownOut: null,
    failOnKev: false,
    failOnCritical: false,
    failOnDockerfileIssues: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--root") args.root = path.resolve(argv[++i]);
    else if (flag === "--osv-bin") args.osvBin = argv[++i];
    else if (flag === "--offline") args.offline = true;
    else if (flag === "--json") args.jsonOut = path.resolve(argv[++i]);
    else if (flag === "--markdown") args.markdownOut = path.resolve(argv[++i]);
    else if (flag === "--fail-on-kev") args.failOnKev = true;
    else if (flag === "--fail-on-critical") args.failOnCritical = true;
    else if (flag === "--fail-on-dockerfile-issues") args.failOnDockerfileIssues = true;
    else throw new Error(`Unknown flag: ${flag}`);
  }
  return args;
}

function writeOut(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [osvJson, kev, upstreams] = await Promise.all([
    Promise.resolve().then(() => runOsvScanner(args.osvBin, args.root)),
    loadKevCatalog(args.offline),
    loadUpstreamAdvisories(args.root, args.offline),
  ]);
  const findings = parseOsvResults(osvJson, args.root, kev.set);
  const dockerfileIssues = scanTrackedDockerfiles(args.root);
  const report = buildReport({
    findings,
    dockerfileIssues,
    upstreamAdvisories: upstreams.advisories,
    kevStatus: kev.status,
    upstreamStatus: upstreams.status,
  });
  const markdown = renderMarkdown(report);

  if (args.jsonOut) writeOut(args.jsonOut, `${JSON.stringify(report, null, 2)}\n`);
  if (args.markdownOut) writeOut(args.markdownOut, markdown);
  process.stdout.write(markdown);

  if (args.failOnKev && report.summary.kevCount > 0) {
    process.exitCode = 2;
  } else if (args.failOnCritical && report.summary.countsBySeverity.CRITICAL > 0) {
    process.exitCode = 3;
  } else if (args.failOnDockerfileIssues && report.summary.dockerfileIssueCount > 0) {
    process.exitCode = 4;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`CVE scan error: ${err.message}`);
    process.exitCode = 1;
  });
}
