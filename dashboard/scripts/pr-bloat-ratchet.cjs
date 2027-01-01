#!/usr/bin/env node
"use strict";

/**
 * Diff-Scoped PR Bloat & Anti-Mock-Spam Ratchet (#1870 Slice 1).
 *
 * Zero external dependencies (runs before `npm ci` in both Dashboard CI and
 * Public release safety). Mechanically enforces:
 *   1. No net line growth on grandfathered >500-LOC source/test files, and no
 *      modified <=500-LOC file crossing its cap (>500L UI/test, >800L source)
 *      (P0/CVE hotfixes may pass `--hotfix-exempt` from trusted CI PR labels).
 *   2. New-file size caps: <=500 lines for UI (.tsx/.jsx) and test files;
 *      <=800 lines for other new source files.
 *   3. Anti-mock-spam ratchet (`mockSpyCalls`): 0 mocks in new (or moved-in)
 *      UI (`dashboard/src/components/**`, `dashboard/src/app/**`) and API
 *      (`dashboard/src/app/api/**`) tests; <=2 external boundary fakes in other
 *      new tests; zero net mock growth on touched grandfathered tests.
 *   4. Narrowed `sourceGrepTests` ban: 0 new `readFileSync`/`readFile`
 *      private-implementation regex mirrors in non-exempt tests (explicitly
 *      exempting compliance/route-inventory/migration/CI-guard scanners and
 *      pure tmpdir I/O tests).
 *   5. `fast-check` PR CI `numRuns` budget (<=300 on new/increased literals).
 *
 * Also exports shared test classification helpers reused by
 * `check-slop-ratchet.cjs`.
 */

const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { scanJsTsSource, stripJsCommentsAndStrings } = require("./pr-bloat-lexer.cjs");

const ZERO_SHA = /^0+$/;
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const GRANDFATHERED_GROWTH_THRESHOLD = 500;
const MAX_NEW_UI_LINES = 500;
const MAX_NEW_TEST_LINES = 500;
const MAX_NEW_SOURCE_LINES = 800;
const MAX_NEW_OTHER_TEST_MOCKS = 2;
const MAX_PR_PBT_NUM_RUNS = 300;
const LOW_SIGNAL_MOCK_THRESHOLD = 5;

const SKIP_DIR_RE =
  /(?:^|\/)(?:node_modules|\.next|dist|build|vendor|bin|obj|target|\.git|\.github\/pdd-kit)\//i;
const GENERATED_PATH_RE =
  /(?:^|\/)(?:lib\/generated|supabase\/migrations)(?:\/|$)|\.generated\.[cm]?[jt]sx?$/i;
const FIXTURE_DIR_RE = /(?:^|\/)(?:fixtures?|testdata|__mocks__)(?:\/|$)/i;
const CODE_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|rs|py|swift)$/i;
const UI_EXT_RE = /\.[jt]sx$/i;
const JS_TS_EXT_RE = /\.[cm]?[jt]sx?$/i;

const TEST_SEGMENTS_RE = /(?:^|\/)__tests__(?:\/|$)/i;
const TEST_SUFFIX_RE =
  /\.(?:test|spec)\.(?:[cm]?[jt]sx?|rs)$|\.pglite\.ts$|_test\.(?:py|rs|go)$/i;
const TEST_PREFIX_RE = /(?:^|\/)test[-_][^/]+\.(?:py|cjs|mjs|js|ts|sh)$/i;
const TEST_CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|rs|go|swift|sh)$/i;

const UI_TEST_DIR_RE = /^dashboard\/src\/(?:components|app)\//;
const API_TEST_DIR_RE = /^dashboard\/src\/app\/api\//;

const COMPLIANCE_OR_GUARD_SCANNER_PATTERNS = Object.freeze([
  /^dashboard\/src\/lib\/compliance\//,
  /^dashboard\/src\/__tests__\/user-copy-vocabulary\.test\.ts$/,
  /^dashboard\/src\/__tests__\/[^/]+-(?:migration|schema)\.test\.ts$/,
  /^dashboard\/src\/lib\/compare\/__tests__\/global-framing-guard\.test\.ts$/,
  /^dashboard\/src\/lib\/docs\/__tests__\/docs-registry\.test\.ts$/,
  /^dashboard\/scripts\//,
  /^dashboard\/__tests__\/check-[^/]+\.test\.ts$/,
  /^dashboard\/__tests__\/(?:slop-ratchet-guards|pr-bloat-ratchet|preflight|hivra-eslint-guards|feature-map-and-verify-cli|pglite-timeout-floor|api-structured-logging-coverage|dependency-security|ast-mutator)\.test\.ts$/,
  /^dashboard\/__tests__\/[^/]+-(?:migration|schema)\.test\.ts$/,
  /^dashboard\/__tests__\/scripts\//,
  /^services\/browser-sidecar\/tests\/dependency-security\.test\.ts$/,
  /^scripts\//,
  /^formal\//,
]);

const MOCK_SPY_HEAD_RE =
  /\b(?:jest\.(?:mock|doMock|unstable_mockModule|spyOn|fn)|vi\.(?:mock|doMock|spyOn|fn)|mock\.(?:module|method|fn)|sinon\.(?:stub|spy|mock))\b/g;

const READ_FILE_EXPLICIT_RE =
  /(?:^|[^.\w$])(?:(?:fs\.(?:promises\.)?)?readFileSync|(?:fs\.)?promises\.readFile|fs\.readFile)\s*\(/g;
const READ_FILE_WITH_BARE_RE =
  /(?:^|[^.\w$])(?:(?:fs\.(?:promises\.)?)?readFileSync|(?:fs\.)?promises\.readFile|(?:fs\.)?readFile)\s*\(/g;
const FS_IMPORT_HINT_RE = /\b(?:node:)?fs(?:\/promises)?\b/;
const TMPDIR_USAGE_RE = /\b(?:mkdtempSync|mkdtemp|tmpdir)\s*\(/;
// Linear, zero-backtracking repo-source path hint checked ONLY on actual
// readFile/readFileSync argument expressions (never on import/require statements).
const REPO_ARG_HINT_RE =
  /(?:\b__dirname\b|\bprocess\.cwd\s*\(|\bimport\.meta\.(?:url|dirname)\b|\.\.[/\\]|(?:^|[/"'`])(?:dashboard\/)?(?:src|components|app|provisioner)\/|\.(?:tsx|jsx|css|scss)(?:["'`]|$)|(?:^|[/"'`])(?:route\.ts|page\.tsx|layout\.tsx)(?:["'`]|$))/;

const PBT_NUM_RUNS_RE =
  /\bnumRuns\s*:\s*([0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?)\b/g;

function trimLeadingSlashes(s) {
  let i = 0;
  while (i < s.length && s[i] === "/") i += 1;
  return s.slice(i);
}

function normalizePath(raw) {
  const forward = String(raw || "").trim().replace(/\\/g, "/");
  let collapsed = "";
  let prevSlash = false;
  for (let i = 0; i < forward.length; i += 1) {
    const ch = forward[i];
    if (ch === "/") {
      if (!prevSlash) collapsed += ch;
      prevSlash = true;
    } else {
      collapsed += ch;
      prevSlash = false;
    }
  }
  return trimLeadingSlashes(collapsed);
}

function sanitizedGitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_PREFIX;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  return env;
}

function validateGitRef(ref, label) {
  const clean = String(ref || "").trim();
  if (!clean) throw new Error(`Missing ${label} ref.`);
  if (clean.startsWith("-")) {
    throw new Error(`Invalid ${label} ref "${clean}": must not start with "-".`);
  }
  return clean;
}

function runGit(repoRoot, args) {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: repoRoot,
    env: sanitizedGitEnv(),
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function readGitBlob(repoRoot, ref, filePath) {
  if (!ref || ref === EMPTY_TREE_SHA) return null;
  try {
    return runGit(repoRoot, ["show", `${ref}:${filePath}`]);
  } catch {
    return null;
  }
}

function getGitTreeMode(repoRoot, ref, rawFilePath) {
  if (!ref || ref === EMPTY_TREE_SHA) return null;
  try {
    const out = runGit(repoRoot, ["ls-tree", "-z", ref, "--", rawFilePath]);
    const first = String(out || "").split("\0")[0];
    if (!first) return null;
    return first.slice(0, 6);
  } catch {
    return null;
  }
}

function resolveCommitRange(repoRoot, baseRef, headRef) {
  const safeBase = validateGitRef(baseRef, "--base");
  const safeHead = validateGitRef(headRef, "--head");
  const headSha = runGit(repoRoot, ["rev-parse", "--verify", `${safeHead}^{commit}`]).trim();
  if (ZERO_SHA.test(safeBase)) {
    return { effectiveBase: EMPTY_TREE_SHA, headSha };
  }
  runGit(repoRoot, ["rev-parse", "--verify", `${safeBase}^{commit}`]);
  try {
    const effectiveBase = runGit(repoRoot, ["merge-base", safeBase, headSha]).trim();
    return { effectiveBase, headSha };
  } catch (err) {
    throw new Error(
      `Cannot compute merge-base for ${safeBase}..${safeHead} (shallow clone or unrelated history; CI requires fetch-depth: 0): ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

function parseNameStatusZ(rawOutput) {
  const tokens = String(rawOutput || "").split("\0");
  const records = [];
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i];
    if (!status) {
      i += 1;
      continue;
    }
    if (status.startsWith("R") || status.startsWith("C")) {
      const rawOldPath = tokens[i + 1] || "";
      const rawNewPath = tokens[i + 2] || "";
      const oldPath = normalizePath(rawOldPath);
      const newPath = normalizePath(rawNewPath);
      if (oldPath && newPath) {
        records.push({
          status: status[0],
          oldPath,
          newPath,
          rawOldPath,
          rawNewPath,
        });
      }
      i += 3;
    } else {
      const rawPath = tokens[i + 1] || "";
      const p = normalizePath(rawPath);
      if (p) {
        records.push({
          status: status[0],
          oldPath: p,
          newPath: p,
          rawOldPath: rawPath,
          rawNewPath: rawPath,
        });
      }
      i += 2;
    }
  }
  return records;
}

function isRunnableJestTestUnderTestsDir(p) {
  return TEST_SEGMENTS_RE.test(p) && (TEST_SUFFIX_RE.test(p) || TEST_PREFIX_RE.test(p));
}

function isTestFilePath(filePath) {
  const p = normalizePath(filePath);
  if (!p || SKIP_DIR_RE.test(p)) return false;
  // Jest executes `**/__tests__/**/*.test.{ts,tsx}` even inside nested
  // `fixtures/`, `testdata/`, `__mocks__/`, or `lib/generated/` directories.
  if (isRunnableJestTestUnderTestsDir(p)) return true;
  if (FIXTURE_DIR_RE.test(p)) return false;
  if (TEST_SUFFIX_RE.test(p) || TEST_PREFIX_RE.test(p)) return true;
  if (TEST_SEGMENTS_RE.test(p) && TEST_CODE_EXT_RE.test(p)) return true;
  const lower = p.toLowerCase();
  if (lower.endsWith(".swift") && (lower.startsWith("tests/") || lower.includes("/tests/"))) {
    return true;
  }
  return false;
}

function isJsTsTestFilePath(filePath) {
  const p = normalizePath(filePath);
  return isTestFilePath(p) && JS_TS_EXT_RE.test(p);
}

function isComplianceOrGuardScannerTest(filePath) {
  const p = normalizePath(filePath);
  return COMPLIANCE_OR_GUARD_SCANNER_PATTERNS.some((re) => re.test(p));
}

function isHigherPyramidTestFile(filePath) {
  const p = normalizePath(filePath);
  if (!p || SKIP_DIR_RE.test(p)) return false;
  if (FIXTURE_DIR_RE.test(p) && !isRunnableJestTestUnderTestsDir(p)) return false;
  return (
    /\.pglite\.ts$/i.test(p) ||
    /\.pbt\.test\.[cm]?[jt]sx?$/i.test(p) ||
    /^dashboard\/e2e\/.+\.spec\.[cm]?[jt]sx?$/i.test(p)
  );
}

function isHigherPyramidStaticRuleFile(filePath) {
  const p = normalizePath(filePath);
  if (!p || SKIP_DIR_RE.test(p) || isTestFilePath(p)) return false;
  return (
    /^formal\/models\/[^/]+\.mjs$/i.test(p) ||
    /^dashboard\/eslint-rules\/.+\.[cm]?[jt]s$/i.test(p)
  );
}

function isLineCappedCodeFile(filePath) {
  const p = normalizePath(filePath);
  if (!p || SKIP_DIR_RE.test(p) || p.endsWith(".d.ts")) return false;
  if (isTestFilePath(p)) return TEST_CODE_EXT_RE.test(p);
  if (GENERATED_PATH_RE.test(p) || FIXTURE_DIR_RE.test(p)) return false;
  return CODE_FILE_EXT_RE.test(p);
}

function countLines(text) {
  const s = String(text || "");
  if (s.length === 0) return 0;
  const parts = s.split("\n");
  return s.endsWith("\n") ? parts.length - 1 : parts.length;
}

/**
 * Counts mock/spy call expressions in JS/TS test files, including TypeScript
 * generic invocations like `jest.fn<void, []>()` and `jest.fn<() => Promise<void>>()`.
 */
function countMockSpyCalls(source, filePath = "test.ts") {
  if (!isJsTsTestFilePath(filePath)) return 0;
  const code = scanJsTsSource(source, filePath).codeWithoutStrings;
  const len = code.length;
  let count = 0;
  MOCK_SPY_HEAD_RE.lastIndex = 0;
  let m;
  while ((m = MOCK_SPY_HEAD_RE.exec(code)) !== null) {
    let idx = m.index + m[0].length;
    while (idx < len && /\s/.test(code[idx])) idx += 1;
    if (idx < len && code[idx] === "<") {
      let depth = 0;
      let scanned = 0;
      const MAX_GENERIC_SCAN = 240;
      while (idx < len && scanned < MAX_GENERIC_SCAN) {
        const ch = code[idx];
        if (ch === ";") break;
        if (ch === "=" && code[idx + 1] === ">") {
          idx += 2;
          scanned += 2;
          continue;
        }
        if (ch === "<") depth += 1;
        else if (ch === ">") {
          depth -= 1;
          if (depth === 0) {
            idx += 1;
            break;
          }
        }
        idx += 1;
        scanned += 1;
      }
      if (depth !== 0) continue;
      while (idx < len && /\s/.test(code[idx])) idx += 1;
    }
    if (idx < len && code[idx] === "(") {
      count += 1;
    }
  }
  return count;
}

function extractBalancedParenContent(text, openParenIdx) {
  const len = text.length;
  let depth = 0;
  let inQuote = "";
  let i = openParenIdx;
  while (i < len) {
    const ch = text[i];
    if (inQuote) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === inQuote) inQuote = "";
      else if (inQuote !== "`" && ch === "\n") inQuote = "";
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      inQuote = ch;
      i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(openParenIdx + 1, i);
      }
    }
    i += 1;
  }
  return "";
}

function splitFirstCallArg(argListText) {
  let depth = 0;
  let inQuote = "";
  for (let i = 0; i < argListText.length; i += 1) {
    const ch = argListText[i];
    if (inQuote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = "";
      else if (inQuote !== "`" && ch === "\n") inQuote = "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      inQuote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      return argListText.slice(0, i).trim();
    }
  }
  return argListText.trim();
}

function identifierAssignedRepoPath(codeWithoutComments, identName) {
  const escaped = identName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const assignRe = new RegExp(`\\b${escaped}\\s*=\\s*([^;\\n]+)`, "g");
  let am;
  while ((am = assignRe.exec(codeWithoutComments)) !== null) {
    if (REPO_ARG_HINT_RE.test(am[1])) return true;
  }
  return false;
}

function countSourceGrepCalls(source, filePath = "test.ts") {
  const p = normalizePath(filePath);
  if (!isJsTsTestFilePath(p)) return 0;
  if (isComplianceOrGuardScannerTest(p) || /\.pglite\.ts$/i.test(p)) return 0;
  const { codeWithoutComments, codeWithoutStrings } = scanJsTsSource(source, p);
  const useBareReadFile = FS_IMPORT_HINT_RE.test(codeWithoutComments);
  const callRe = useBareReadFile ? READ_FILE_WITH_BARE_RE : READ_FILE_EXPLICIT_RE;
  const hasTmpdir = TMPDIR_USAGE_RE.test(codeWithoutStrings);

  let totalNonStdinReads = 0;
  let repoTargetingReads = 0;
  callRe.lastIndex = 0;
  let m;
  while ((m = callRe.exec(codeWithoutStrings)) !== null) {
    const openParenIdx = m.index + m[0].length - 1;
    const argsText = extractBalancedParenContent(codeWithoutComments, openParenIdx);
    const firstArg = splitFirstCallArg(argsText);
    if (firstArg === "0") continue;
    totalNonStdinReads += 1;
    if (hasTmpdir) {
      if (REPO_ARG_HINT_RE.test(firstArg)) {
        repoTargetingReads += 1;
      } else {
        const identMatch = firstArg.match(/^([A-Za-z_$][\w$]*)$/);
        if (identMatch && identifierAssignedRepoPath(codeWithoutComments, identMatch[1])) {
          repoTargetingReads += 1;
        }
      }
    }
  }
  if (totalNonStdinReads === 0) return 0;
  return hasTmpdir ? repoTargetingReads : totalNonStdinReads;
}

function findMaxPbtNumRuns(source, filePath = "test.ts") {
  if (!isJsTsTestFilePath(filePath)) return 0;
  const code = scanJsTsSource(source, filePath).codeWithoutStrings;
  let maxVal = 0;
  PBT_NUM_RUNS_RE.lastIndex = 0;
  let m;
  while ((m = PBT_NUM_RUNS_RE.exec(code)) !== null) {
    const val = Number(m[1].replace(/_/g, ""));
    if (Number.isFinite(val) && val > maxVal) maxVal = val;
  }
  return maxVal;
}

function maxNewFileCapFor(filePath) {
  if (isTestFilePath(filePath)) {
    return { cap: MAX_NEW_TEST_LINES, kind: "test" };
  }
  if (UI_EXT_RE.test(filePath)) {
    return { cap: MAX_NEW_UI_LINES, kind: "UI" };
  }
  return { cap: MAX_NEW_SOURCE_LINES, kind: "source" };
}

function isUiOrApiTestPath(filePath) {
  const p = normalizePath(filePath);
  return UI_TEST_DIR_RE.test(p) || API_TEST_DIR_RE.test(p);
}

function analyzePrBloatDiff({
  repoRoot,
  baseRef,
  headRef = "HEAD",
  hotfixExempt = false,
}) {
  const { effectiveBase, headSha } = resolveCommitRange(repoRoot, baseRef, headRef);
  if (effectiveBase === headSha) {
    return {
      ok: true,
      base: effectiveBase,
      head: headSha,
      hotfixExempt,
      hotfixExemptedFiles: [],
      violations: [],
    };
  }

  const nameStatusRaw = runGit(repoRoot, [
    "diff",
    "-M",
    "--name-status",
    "-z",
    effectiveBase,
    headSha,
  ]);
  const records = parseNameStatusZ(nameStatusRaw);
  const violations = [];
  const hotfixExemptedFiles = [];

  for (const rec of records) {
    if (rec.status === "D") continue;
    const file = rec.newPath;
    if (!isLineCappedCodeFile(file)) continue;

    const rawNewPath = rec.rawNewPath || rec.newPath;
    const rawOldPath = rec.rawOldPath || rec.oldPath;
    const headBlob = readGitBlob(repoRoot, headSha, rawNewPath);
    if (headBlob === null) {
      const mode = getGitTreeMode(repoRoot, headSha, rawNewPath);
      if (mode === "120000" || mode === "160000") continue;
      throw new Error(
        `Fail-closed: unable to read git blob for non-deleted regular file "${rawNewPath}" at ${headSha.slice(0, 12)}.`
      );
    }
    const isNewFile = rec.status === "A" || rec.status === "C";
    const baseBlob = isNewFile ? null : readGitBlob(repoRoot, effectiveBase, rawOldPath);
    const headLines = countLines(headBlob);
    const baseLines = baseBlob === null ? 0 : countLines(baseBlob);
    const { cap, kind } = maxNewFileCapFor(file);

    if (isNewFile) {
      if (headLines > cap) {
        violations.push({
          code: "new_file_line_cap",
          file,
          actual: headLines,
          allowed: cap,
          message: `New ${kind} file ${file} has ${headLines} lines (max ${cap}). Split into cohesive helpers/modules or focused tests.`,
        });
      }
    } else if (baseLines > GRANDFATHERED_GROWTH_THRESHOLD && headLines > baseLines) {
      if (hotfixExempt) {
        hotfixExemptedFiles.push({
          file,
          code: "grandfathered_file_growth",
          baseLines,
          headLines,
        });
      } else {
        violations.push({
          code: "grandfathered_file_growth",
          file,
          actual: headLines,
          allowed: baseLines,
          message: `Grandfathered >${GRANDFATHERED_GROWTH_THRESHOLD}L file ${file} grew ${baseLines} -> ${headLines} lines (+${headLines - baseLines}). Extract a cohesive helper, hook, or subcomponent instead of appending (P0/CVE hotfixes may use the p0-hotfix/cve-hotfix PR label).`,
        });
      }
    } else if (baseLines <= GRANDFATHERED_GROWTH_THRESHOLD && headLines > cap) {
      if (hotfixExempt) {
        hotfixExemptedFiles.push({
          file,
          code: "file_line_cap",
          baseLines,
          headLines,
        });
      } else {
        violations.push({
          code: "file_line_cap",
          file,
          actual: headLines,
          allowed: cap,
          message: `Modified ${kind} file ${file} grew ${baseLines} -> ${headLines} lines (max ${cap}). Extract a cohesive helper, hook, or subcomponent instead of crossing the ${cap}-line cap.`,
        });
      }
    }

    if (!isJsTsTestFilePath(file)) continue;

    const headMocks = countMockSpyCalls(headBlob, file);
    const baseMocks = baseBlob === null ? 0 : countMockSpyCalls(baseBlob, rec.oldPath);
    const movedIntoUiOrApi =
      rec.status === "R" && !isUiOrApiTestPath(rec.oldPath) && isUiOrApiTestPath(file);
    if (isNewFile || movedIntoUiOrApi) {
      const isUiOrApi = isUiOrApiTestPath(file);
      const allowedMocks = isUiOrApi ? 0 : MAX_NEW_OTHER_TEST_MOCKS;
      if (headMocks > allowedMocks) {
        violations.push({
          code: "mock_spy_spam",
          file,
          actual: headMocks,
          allowed: allowedMocks,
          message: isUiOrApi
            ? `${movedIntoUiOrApi ? "Moved-in" : "New"} UI/API test ${file} has ${headMocks} mock/spy call(s) (max 0). Use Playwright E2E + assertUiContract for UI and real PGlite (*.pglite.ts) for API/DB behavior.`
            : `New test ${file} has ${headMocks} mock/spy call(s) (max ${allowedMocks} for external clock/network boundary fakes). Test deterministic logic directly or use real PGlite/Playwright.`,
        });
      }
    } else if (headMocks > baseMocks) {
      violations.push({
        code: "mock_spy_spam",
        file,
        actual: headMocks,
        allowed: baseMocks,
        message: `Touched grandfathered test ${file} increased mock/spy calls ${baseMocks} -> ${headMocks}. Do not add mocks; migrate changed behavior to PGlite (*.pglite.ts), Playwright E2E, or zero-mock pure unit tests.`,
      });
    }

    const headSourceGreps = countSourceGrepCalls(headBlob, file);
    const baseSourceGreps = baseBlob === null ? 0 : countSourceGrepCalls(baseBlob, rec.oldPath);
    if (isNewFile && headSourceGreps > 0) {
      violations.push({
        code: "source_grep_test",
        file,
        actual: headSourceGreps,
        allowed: 0,
        message: `New non-exempt test ${file} uses readFileSync/readFile source-grepping (${headSourceGreps} call(s)). Use ESLint (dashboard/eslint-rules/hivra-guards.cjs), TypeScript types, or real behavior tests instead (compliance/route-inventory scanners like token-geo-surfaces.test.ts are exempt).`,
      });
    } else if (!isNewFile && headSourceGreps > baseSourceGreps) {
      violations.push({
        code: "source_grep_test",
        file,
        actual: headSourceGreps,
        allowed: baseSourceGreps,
        message: `Touched test ${file} increased private-implementation readFileSync source-grep calls ${baseSourceGreps} -> ${headSourceGreps}. Use ESLint or real behavior tests instead.`,
      });
    }

    const headNumRuns = findMaxPbtNumRuns(headBlob, file);
    const baseNumRuns = baseBlob === null ? 0 : findMaxPbtNumRuns(baseBlob, rec.oldPath);
    const maxAllowedRuns = Math.max(baseNumRuns, MAX_PR_PBT_NUM_RUNS);
    if (headNumRuns > maxAllowedRuns) {
      violations.push({
        code: "pbt_num_runs_cap",
        file,
        actual: headNumRuns,
        allowed: maxAllowedRuns,
        message: `fast-check numRuns=${headNumRuns} in ${file} exceeds PR CI budget (<= ${maxAllowedRuns}). Keep PR CI numRuns <= ${MAX_PR_PBT_NUM_RUNS} or gate larger counts behind a nightly env var.`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    base: effectiveBase,
    head: headSha,
    hotfixExempt,
    hotfixExemptedFiles,
    violations,
  };
}

function formatPrBloatFailure(result) {
  if (!result || result.ok) return "";
  return [
    "FAIL pr-bloat-ratchet (#1870):",
    ...result.violations.map((v) => `  - [${v.code}] ${v.message}`),
  ].join("\n");
}

function requireFlagValue(argv, index, flagName) {
  const val = argv[index + 1];
  if (!val || val.startsWith("-")) {
    throw new Error(`Missing value for ${flagName}.`);
  }
  return val;
}

function parseCliArgs(argv) {
  const opts = {
    root: path.resolve(__dirname, "..", ".."),
    base: process.env.MIGRATION_BASE_SHA || "",
    head: process.env.MIGRATION_HEAD_SHA || "HEAD",
    hotfixExempt: process.env.HIVRA_PR_BLOAT_HOTFIX_EXEMPT === "1",
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--root") {
      opts.root = path.resolve(requireFlagValue(argv, i, "--root"));
      i += 1;
    } else if (arg.startsWith("--root=")) {
      const val = arg.slice("--root=".length);
      if (!val) throw new Error("Missing value for --root.");
      opts.root = path.resolve(val);
    } else if (arg === "--base") {
      opts.base = requireFlagValue(argv, i, "--base");
      i += 1;
    } else if (arg.startsWith("--base=")) {
      opts.base = arg.slice("--base=".length);
      if (!opts.base) throw new Error("Missing value for --base.");
    } else if (arg === "--head") {
      opts.head = requireFlagValue(argv, i, "--head");
      i += 1;
    } else if (arg.startsWith("--head=")) {
      opts.head = arg.slice("--head=".length);
      if (!opts.head) throw new Error("Missing value for --head.");
    } else if (arg === "--hotfix-exempt") {
      opts.hotfixExempt = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    console.log(
      [
        "Usage: node scripts/pr-bloat-ratchet.cjs --base <ref> --head <ref> [options]",
        "",
        "Options:",
        "  --root <dir>        Repository root (default: two levels above script)",
        "  --base <ref>        Base commit/ref for diff inspection",
        "  --head <ref>        Head commit/ref (default: HEAD)",
        "  --hotfix-exempt     Exempt grandfathered >500L growth (trusted CI P0/CVE PR labels only)",
        "  --json              Emit machine-readable JSON output",
      ].join("\n")
    );
    return 0;
  }
  if (!opts.base) {
    throw new Error("Missing --base <ref> (or MIGRATION_BASE_SHA).");
  }
  const result = analyzePrBloatDiff({
    repoRoot: opts.root,
    baseRef: opts.base,
    headRef: opts.head,
    hotfixExempt: opts.hotfixExempt,
  });
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    if (result.hotfixExemptedFiles.length > 0) {
      const summary = result.hotfixExemptedFiles
        .map((e) => `${e.file} (${e.baseLines}->${e.headLines}, ${e.code})`)
        .join(", ");
      console.log(`AUDIT [pr-bloat-ratchet hotfix-exempt] waived line-growth checks for: ${summary}`);
    }
    console.log(
      `PASS pr-bloat-ratchet (${result.base.slice(0, 10)}..${result.head.slice(0, 10)}${opts.hotfixExempt ? ", hotfix-exempt" : ""}).`
    );
  } else {
    console.error(formatPrBloatFailure(result));
  }
  return result.ok ? 0 : 1;
}

if (require.main === module) {
  try {
    process.exit(main());
  } catch (err) {
    console.error(`pr-bloat-ratchet error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

module.exports = {
  COMPLIANCE_OR_GUARD_SCANNER_PATTERNS,
  GRANDFATHERED_GROWTH_THRESHOLD,
  LOW_SIGNAL_MOCK_THRESHOLD,
  MAX_NEW_OTHER_TEST_MOCKS,
  MAX_NEW_SOURCE_LINES,
  MAX_NEW_TEST_LINES,
  MAX_NEW_UI_LINES,
  MAX_PR_PBT_NUM_RUNS,
  analyzePrBloatDiff,
  countLines,
  countMockSpyCalls,
  countSourceGrepCalls,
  findMaxPbtNumRuns,
  formatPrBloatFailure,
  isComplianceOrGuardScannerTest,
  isHigherPyramidStaticRuleFile,
  isHigherPyramidTestFile,
  isJsTsTestFilePath,
  isLineCappedCodeFile,
  isTestFilePath,
  normalizePath,
  parseCliArgs,
  parseNameStatusZ,
  readGitBlob,
  resolveCommitRange,
  sanitizedGitEnv,
  scanJsTsSource,
  stripJsCommentsAndStrings,
  validateGitRef,
};
