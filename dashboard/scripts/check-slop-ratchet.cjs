#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  analyzePrBloatDiff,
  countLines,
  formatPrBloatFailure,
  isTestFilePath,
  readGitBlob,
  resolveCommitRange,
  stripJsCommentsAndStrings,
} = require("./pr-bloat-ratchet.cjs");
let ts = null;
try {
  ts = require("typescript");
} catch {
  ts = null;
}

const DASHBOARD_ROOT = path.resolve(__dirname, "..");
const BASELINE_PATH = path.join(__dirname, "slop-ratchet-baseline.json");
const MAX_NEW_FILE_LINES = 800;
const EXTRA_GOD_FILE_ROOTS = Object.freeze([
  "services",
  "dashboard/provisioner",
  "apps/desktop/HivraDesktop/src-tauri/src",
  "agent-overlay",
]);
const EXTRA_GOD_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|rs|py)$/i;
const EXTRA_SKIP_DIRS = new Set([
  "node_modules",
  ".next",
  "dist",
  "build",
  "target",
  "vendor",
  "fixtures",
  "testdata",
  "__tests__",
  "__mocks__",
  "test",
  "tests",
]);

const TEST_PATH_RE = /(?:^|\/)(?:__tests__|__mocks__|e2e)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/;
const GENERATED_PATH_RE = /(?:^|\/)lib\/generated(?:\/|$)/;
const PRIMITIVES_PATH_RE = /(?:^|\/)hooks\/primitives(?:\/|$)/;
const UI_PATH_RE = /^src\/(?:components|app|hooks|lib\/client)\//;
const API_PATH_RE = /^src\/app\/api\//;

function stripCommentsAndStrings(source, relPath = "file.tsx") {
  if (!ts) return stripJsCommentsAndStrings(source, relPath);
  const text = String(source || "");
  const isTsx = relPath.endsWith(".tsx") || relPath.endsWith(".jsx");
  const sf = ts.createSourceFile(
    relPath,
    text,
    ts.ScriptTarget.Latest,
    false,
    isTsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const ranges = [];
  const collectTriviaComments = (fullStart, start) => {
    if (fullStart < 0 || start <= fullStart || start > text.length) return;
    let idx = fullStart;
    while (idx < start) {
      const ch = text[idx];
      const next = text[idx + 1];
      if (ch === "/" && next === "/") {
        const s = idx;
        idx += 2;
        while (idx < start && text[idx] !== "\n" && text[idx] !== "\u2028" && text[idx] !== "\u2029") {
          idx += 1;
        }
        ranges.push([s, idx]);
      } else if (ch === "/" && next === "*") {
        const s = idx;
        idx += 2;
        while (idx < start && !(text[idx] === "*" && text[idx + 1] === "/")) {
          idx += 1;
        }
        idx = idx + 1 < start ? idx + 2 : start;
        ranges.push([s, idx]);
      } else {
        idx += 1;
      }
    }
  };
  const stack = [sf];
  while (stack.length > 0) {
    const node = stack.pop();
    if (ts.isJsxText(node)) {
      ranges.push([node.pos, node.end]);
      continue;
    }
    const children = node.getChildren(sf);
    if (children.length === 0) {
      const start = node.getStart(sf, false);
      collectTriviaComments(node.pos, start);
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isRegularExpressionLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        ranges.push([start, node.end]);
      }
      continue;
    }
    for (let idx = children.length - 1; idx >= 0; idx -= 1) {
      stack.push(children[idx]);
    }
  }
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const r of ranges) {
    if (merged.length === 0 || r[0] > merged[merged.length - 1][1]) {
      merged.push([r[0], r[1]]);
    } else if (r[1] > merged[merged.length - 1][1]) {
      merged[merged.length - 1][1] = r[1];
    }
  }
  let out = "";
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) out += text.slice(cursor, start);
    const chunk = text.slice(start, end);
    const newlines = chunk.match(/\n/g);
    out += newlines ? " " + "\n".repeat(newlines.length) + " " : " ";
    cursor = end;
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out;
}

function countMatches(text, regex) {
  const m = text.match(regex);
  return m ? m.length : 0;
}

function isUiFile(relPath) {
  return UI_PATH_RE.test(relPath) && !API_PATH_RE.test(relPath);
}

function scanSourceMetrics(relPath, source) {
  const codeOnly = stripCommentsAndStrings(source, relPath);
  const lines = countLines(source);
  const ui = isUiFile(relPath) && !PRIMITIVES_PATH_RE.test(relPath);
  return {
    useEffect: ui ? countMatches(codeOnly, /\buseEffect\s*\(/g) : 0,
    rawTimers: ui
      ? countMatches(
          codeOnly,
          /\b(?:setTimeout|setInterval|requestAnimationFrame|requestIdleCallback)\s*\(/g
        )
      : 0,
    eslintDisable: countMatches(source, /eslint-disable(?:-next-line|-line)?\b/g),
    tsSuppress: countMatches(source, /@ts-(?:ignore|expect-error|nocheck)\b/g),
    explicitAny: countMatches(codeOnly, /(?:\:\s*any\b|\bas\s+any\b)/g),
    godFileLines: lines > MAX_NEW_FILE_LINES ? lines : 0,
  };
}

function collectSourceFiles(dir, rootDir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".next") continue;
      collectSourceFiles(full, rootDir, acc);
    } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      const rel = path.relative(rootDir, full).split(path.sep).join("/");
      if (TEST_PATH_RE.test(rel) || GENERATED_PATH_RE.test(rel)) continue;
      acc.push({ full, rel });
    }
  }
  return acc;
}

function collectExtraGodFiles(dir, repoRoot, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXTRA_SKIP_DIRS.has(entry.name)) continue;
      collectExtraGodFiles(full, repoRoot, acc);
    } else if (EXTRA_GOD_FILE_EXT_RE.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      const rel = path.relative(repoRoot, full).split(path.sep).join("/");
      if (isTestFilePath(rel) || GENERATED_PATH_RE.test(rel)) continue;
      acc.push({ full, rel });
    }
  }
  return acc;
}

function scanWorkspace(dashboardRoot = DASHBOARD_ROOT) {
  const srcRoot = path.join(dashboardRoot, "src");
  const files = collectSourceFiles(srcRoot, dashboardRoot).sort((a, b) =>
    a.rel.localeCompare(b.rel)
  );
  const metrics = {
    useEffect: {},
    rawTimers: {},
    eslintDisable: {},
    tsSuppress: {},
    explicitAny: {},
    godFileLines: {},
  };
  for (const { full, rel } of files) {
    const source = fs.readFileSync(full, "utf8");
    const m = scanSourceMetrics(rel, source);
    for (const key of Object.keys(metrics)) {
      if (m[key] > 0) {
        metrics[key][rel] = m[key];
      }
    }
  }

  const repoRoot = path.resolve(dashboardRoot, "..");
  const extraFiles = [];
  for (const relDir of EXTRA_GOD_FILE_ROOTS) {
    collectExtraGodFiles(path.join(repoRoot, relDir), repoRoot, extraFiles);
  }
  extraFiles.sort((a, b) => a.rel.localeCompare(b.rel));
  for (const { full, rel } of extraFiles) {
    const source = fs.readFileSync(full, "utf8");
    const lines = countLines(source);
    if (lines > MAX_NEW_FILE_LINES) {
      metrics.godFileLines[rel] = lines;
    }
  }
  return metrics;
}

const REMEDIATION = {
  useEffect:
    'Derive state during render, run side effects in event handlers, or use a blessed primitive from "@/hooks/primitives" (usePolling, useManagedTimer, useStateMachine).',
  rawTimers:
    'Replace raw setTimeout/setInterval/rAF with useManagedTimer or usePolling from "@/hooks/primitives".',
  eslintDisable:
    "Fix the underlying lint issue instead of adding an eslint-disable suppression.",
  tsSuppress:
    "Model the types cleanly at the boundary instead of adding @ts-ignore/@ts-expect-error/@ts-nocheck.",
  explicitAny:
    "Use unknown + boundary parsing or a discriminated union instead of explicit any.",
  godFileLines: `Extract pure state transitions, helpers, or subcomponents so files stay <= ${MAX_NEW_FILE_LINES} lines.`,
};

function evaluateRatchet(baseline, current) {
  const violations = [];
  const reductions = [];
  const categories = Object.keys(REMEDIATION);

  for (const category of categories) {
    const baseMap = baseline?.[category] ?? {};
    const currMap = current?.[category] ?? {};
    const allFiles = new Set([...Object.keys(baseMap), ...Object.keys(currMap)]);

    for (const file of [...allFiles].sort()) {
      const allowed = baseMap[file] ?? 0;
      const actual = currMap[file] ?? 0;
      if (actual > allowed) {
        violations.push({
          category,
          file,
          allowed,
          actual,
          remediation: REMEDIATION[category],
        });
      } else if (actual < allowed) {
        reductions.push({ category, file, allowed, actual });
      }
    }
  }

  return { ok: violations.length === 0, violations, reductions };
}

function loadBaseline(baselinePath = BASELINE_PATH) {
  if (!fs.existsSync(baselinePath)) {
    return {
      version: 1,
      maxNewFileLines: MAX_NEW_FILE_LINES,
      useEffect: {},
      rawTimers: {},
      eslintDisable: {},
      tsSuppress: {},
      explicitAny: {},
      godFileLines: {},
    };
  }
  return JSON.parse(fs.readFileSync(baselinePath, "utf8"));
}

function sortKeys(obj) {
  const out = {};
  for (const key of Object.keys(obj).sort()) {
    out[key] = obj[key];
  }
  return out;
}

function buildBaselinePayload(metrics) {
  return {
    version: 1,
    maxNewFileLines: MAX_NEW_FILE_LINES,
    useEffect: sortKeys(metrics.useEffect),
    rawTimers: sortKeys(metrics.rawTimers),
    eslintDisable: sortKeys(metrics.eslintDisable),
    tsSuppress: sortKeys(metrics.tsSuppress),
    explicitAny: sortKeys(metrics.explicitAny),
    godFileLines: sortKeys(metrics.godFileLines),
  };
}

function extractFlagValue(argv, flagName) {
  const eqPrefix = `${flagName}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === flagName) {
      const val = argv[i + 1];
      if (!val || val.startsWith("-")) {
        throw new Error(`Missing value for ${flagName}.`);
      }
      return val;
    }
    if (arg.startsWith(eqPrefix)) {
      const val = arg.slice(eqPrefix.length);
      if (!val || val.startsWith("-")) {
        throw new Error(`Missing value for ${flagName}.`);
      }
      return val;
    }
  }
  return "";
}

function main(argv = process.argv.slice(2)) {
  const isInit = argv.includes("--init");
  const isWrite = argv.includes("--write");
  const allowIncrease = argv.includes("--allow-increase");
  const baseRef = extractFlagValue(argv, "--base");
  const headRef = extractFlagValue(argv, "--head") || "HEAD";
  const hotfixExempt =
    argv.includes("--hotfix-exempt") || process.env.HIVRA_PR_BLOAT_HOTFIX_EXEMPT === "1";

  const current = scanWorkspace(DASHBOARD_ROOT);

  if (isInit) {
    const payload = buildBaselinePayload(current);
    fs.writeFileSync(BASELINE_PATH, JSON.stringify(payload, null, 2) + "\n", "utf8");
    const totals = Object.fromEntries(
      Object.keys(REMEDIATION).map((k) => [
        k,
        Object.values(payload[k]).reduce((sum, n) => sum + n, 0),
      ])
    );
    console.log("Initialized slop-ratchet baseline:", JSON.stringify(totals));
    return 0;
  }

  const baseline = loadBaseline(BASELINE_PATH);
  const result = evaluateRatchet(baseline, current);

  const repoRoot = path.resolve(DASHBOARD_ROOT, "..");
  let effectiveBaseForHotfix = "";
  if (hotfixExempt && baseRef) {
    try {
      effectiveBaseForHotfix = resolveCommitRange(repoRoot, baseRef, headRef).effectiveBase;
    } catch {
      effectiveBaseForHotfix = "";
    }
  }
  const isHotfixWaivableGodFile = (v) => {
    if (v.category !== "godFileLines") return false;
    if (v.allowed > 0) return true;
    if (!effectiveBaseForHotfix) return false;
    const repoRel = v.file.startsWith("src/") ? `dashboard/${v.file}` : v.file;
    return readGitBlob(repoRoot, effectiveBaseForHotfix, repoRel) !== null;
  };

  const exemptedGodFiles = hotfixExempt ? result.violations.filter(isHotfixWaivableGodFile) : [];
  const blockingViolations = hotfixExempt
    ? result.violations.filter((v) => !isHotfixWaivableGodFile(v))
    : result.violations;

  if (exemptedGodFiles.length > 0) {
    const summary = exemptedGodFiles
      .map((v) => `${v.file} (${v.allowed}->${v.actual})`)
      .join(", ");
    console.log(
      `AUDIT [slop-ratchet hotfix-exempt] waived godFileLines ceiling for: ${summary} (bump slop-ratchet-baseline.json or split before/immediately after merge so post-merge push to canary stays green)`
    );
  }

  if (blockingViolations.length > 0 && !(isWrite && allowIncrease)) {
    console.error("FAIL slop-ratchet: new anti-pattern regressions detected:\n");
    for (const v of blockingViolations) {
      console.error(
        `  [${v.category}] ${v.file}: ${v.actual} > ceiling ${v.allowed}\n    -> ${v.remediation}`
      );
    }
    return 1;
  }

  if (isWrite && exemptedGodFiles.length > 0 && !allowIncrease) {
    console.error(
      "FAIL slop-ratchet: refusing --write while --hotfix-exempt waived godFileLines ceilings without explicit --allow-increase."
    );
    return 1;
  }

  if (baseRef) {
    const repoRoot = path.resolve(DASHBOARD_ROOT, "..");
    const bloatResult = analyzePrBloatDiff({
      repoRoot,
      baseRef,
      headRef,
      hotfixExempt,
    });
    if (!bloatResult.ok) {
      console.error(formatPrBloatFailure(bloatResult));
      return 1;
    }
    if (bloatResult.hotfixExemptedFiles && bloatResult.hotfixExemptedFiles.length > 0) {
      const summary = bloatResult.hotfixExemptedFiles
        .map((e) => `${e.file} (${e.baseLines}->${e.headLines}, ${e.code})`)
        .join(", ");
      console.log(`AUDIT [pr-bloat-ratchet hotfix-exempt] waived line-growth checks for: ${summary}`);
    }
  }

  if (isWrite) {
    const payload = buildBaselinePayload(current);
    fs.writeFileSync(BASELINE_PATH, JSON.stringify(payload, null, 2) + "\n", "utf8");
    console.log(
      `Updated slop-ratchet baseline (${result.reductions.length} file ceilings tightened).`
    );
    return 0;
  }

  if (result.reductions.length > 0) {
    console.log(
      `PASS slop-ratchet (${result.reductions.length} file ceilings improved — run "node scripts/check-slop-ratchet.cjs --write" to lock in the lower floor).`
    );
  } else {
    console.log("PASS slop-ratchet: zero regressions across all guarded categories.");
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exit(main());
  } catch (err) {
    console.error(`slop-ratchet error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

module.exports = {
  BASELINE_PATH,
  EXTRA_GOD_FILE_ROOTS,
  MAX_NEW_FILE_LINES,
  REMEDIATION,
  buildBaselinePayload,
  collectExtraGodFiles,
  evaluateRatchet,
  isUiFile,
  loadBaseline,
  scanSourceMetrics,
  scanWorkspace,
  stripCommentsAndStrings,
};
