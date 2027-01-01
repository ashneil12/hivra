#!/usr/bin/env node
"use strict";

/**
 * Diff-Scoped PR Bloat & Anti-Mock-Spam Ratchet (#1870 Slice 1).
 *
 * Zero external dependencies (runs before `npm ci` in both Dashboard CI and
 * Public release safety). Mechanically enforces:
 *   1. No net line growth on grandfathered >500-LOC source/test files
 *      (extract a cohesive helper/hook/subcomponent instead; P0/CVE hotfixes
 *      may pass `--hotfix-exempt` from trusted CI PR labels).
 *   2. New-file size caps: <=500 lines for UI (.tsx/.jsx) and test files;
 *      <=800 lines for other new source files.
 *   3. Anti-mock-spam ratchet (`mockSpyCalls`): 0 mocks in new UI
 *      (`dashboard/src/components/**`) and API (`dashboard/src/app/api/**`)
 *      tests; <=2 external boundary fakes in other new tests; zero net mock
 *      growth on touched grandfathered tests.
 *   4. Narrowed `sourceGrepTests` ban: 0 new `readFileSync`/`readFile`
 *      private-implementation regex mirrors in non-exempt tests (explicitly
 *      exempting compliance/route-inventory/migration/CI-guard scanners such
 *      as `token-geo-surfaces.test.ts`, `public-tree-hygiene`,
 *      `user-copy-vocabulary`, and guard meta-tests).
 *   5. `fast-check` PR CI `numRuns` budget (<=300 on new/increased literals).
 *
 * Also exports shared test classification helpers reused by
 * `check-slop-ratchet.cjs` and `check-anti-gaming.cjs` v2.
 */

const { execFileSync } = require("node:child_process");
const path = require("node:path");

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

const TEST_SEGMENTS_RE = /(?:^|\/)(?:__tests__|e2e)(?:\/|$)/i;
const TEST_SUFFIX_RE =
  /\.(?:test|spec)\.(?:[cm]?[jt]sx?|rs)$|\.pglite\.ts$|_test\.(?:py|rs|go)$/i;
const TEST_PREFIX_RE = /(?:^|\/)test[-_][^/]+\.(?:py|cjs|mjs|js|ts|sh)$/i;
const TEST_CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|rs|go|swift|sh)$/i;

const UI_TEST_DIR_RE = /^dashboard\/src\/components\//;
const API_TEST_DIR_RE = /^dashboard\/src\/app\/api\//;

const COMPLIANCE_OR_GUARD_SCANNER_PATTERNS = Object.freeze([
  /^dashboard\/src\/lib\/compliance\//,
  /^dashboard\/src\/__tests__\/user-copy-vocabulary\.test\.ts$/,
  /^dashboard\/src\/lib\/compare\/__tests__\/global-framing-guard\.test\.ts$/,
  /^dashboard\/src\/lib\/docs\/__tests__\/docs-registry\.test\.ts$/,
  /^dashboard\/src\/components\/vesper-app\/__tests__\/vesper-(?:button-system|ui-consistency)\.test\.ts$/,
  /^dashboard\/scripts\//,
  /^dashboard\/__tests__\/check-[^/]+\.test\.ts$/,
  /^dashboard\/__tests__\/(?:slop-ratchet-guards|pr-bloat-ratchet|preflight|hivra-eslint-guards|feature-map-and-verify-cli|pglite-timeout-floor|api-structured-logging-coverage|dependency-security|ast-mutator)\.test\.ts$/,
  /^dashboard\/__tests__\/[^/]+-(?:migration|schema)\.test\.ts$/,
  /^dashboard\/__tests__\/scripts\//,
  /^scripts\//,
  /^formal\//,
]);

const MOCK_SPY_CALL_RE =
  /\b(?:jest\.(?:mock|doMock|unstable_mockModule|spyOn|fn)|vi\.(?:mock|doMock|spyOn|fn)|mock\.(?:module|method|fn)|sinon\.(?:stub|spy|mock))\s*\(/g;

const READ_FILE_CALL_RE = /\b(?:(?:fs\.(?:promises\.)?)?readFileSync|(?:fs\.)?promises\.readFile|fs\.readFile)\s*\(/g;
const STDIN_READ_FILE_RE = /\b(?:fs\.)?readFileSync\s*\(\s*0\s*[,)]/g;
const TMPDIR_USAGE_RE = /\b(?:mkdtempSync|mkdtemp|tmpdir)\s*\(/;
const REPO_SOURCE_PATH_HINT_RE =
  /(?:\b__dirname\b|\bprocess\.cwd\s*\(|\.\.[/\\]|["'`](?:[^"'`\n]*(?:(?:^|[/"'`])(?:src|components|app|provisioner)\/|\.(?:tsx|jsx|css|scss)\b|route\.ts|page\.tsx|layout\.tsx))[^"'`\n]*["'`])/;

const PBT_NUM_RUNS_RE = /\bnumRuns\s*:\s*(\d+)\b/g;

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "default",
  "in",
  "typeof",
  "void",
  "delete",
  "new",
  "else",
  "do",
  "yield",
  "await",
]);
const REGEX_PRECEDING_CHARS = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "!",
  "?",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">",
]);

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
      const oldPath = normalizePath(tokens[i + 1]);
      const newPath = normalizePath(tokens[i + 2]);
      if (oldPath && newPath) {
        records.push({ status: status[0], oldPath, newPath });
      }
      i += 3;
    } else {
      const p = normalizePath(tokens[i + 1]);
      if (p) {
        records.push({ status: status[0], oldPath: p, newPath: p });
      }
      i += 2;
    }
  }
  return records;
}

function isTestFilePath(filePath) {
  const p = normalizePath(filePath);
  if (!p || SKIP_DIR_RE.test(p) || FIXTURE_DIR_RE.test(p)) return false;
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
  if (!p || SKIP_DIR_RE.test(p) || FIXTURE_DIR_RE.test(p)) return false;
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
  if (!p || SKIP_DIR_RE.test(p) || GENERATED_PATH_RE.test(p) || FIXTURE_DIR_RE.test(p)) {
    return false;
  }
  if (p.endsWith(".d.ts")) return false;
  return CODE_FILE_EXT_RE.test(p);
}

function stripJsCommentsAndStrings(source) {
  const src = String(source || "");
  let out = "";
  let i = 0;
  const len = src.length;
  let canStartRegex = true;
  let lastWord = "";
  const templateBraceDepths = [];

  while (i < len) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      while (i < len && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "/" && canStartRegex) {
      out += " ";
      i += 1;
      let inClass = false;
      while (i < len) {
        const rc = src[i];
        if (rc === "\\") {
          i += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) {
          i += 1;
          while (i < len && /[a-z]/i.test(src[i])) i += 1;
          break;
        } else if (rc === "\n") {
          out += "\n";
          break;
        }
        i += 1;
      }
      out += " ";
      canStartRegex = false;
      lastWord = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += " ";
      i += 1;
      while (i < len && src[i] !== quote) {
        if (src[i] === "\\") {
          if (src[i + 1] === "\n") out += "\n";
          i += 2;
          continue;
        }
        if (src[i] === "\n") out += "\n";
        i += 1;
      }
      out += " ";
      i += 1;
      canStartRegex = false;
      lastWord = "";
      continue;
    }
    if (ch === "`") {
      out += " ";
      i += 1;
      while (i < len && src[i] !== "`") {
        if (src[i] === "\\") {
          if (src[i + 1] === "\n") out += "\n";
          i += 2;
          continue;
        }
        if (src[i] === "$" && src[i + 1] === "{") {
          out += " ";
          i += 2;
          templateBraceDepths.push(0);
          canStartRegex = true;
          lastWord = "";
          break;
        }
        if (src[i] === "\n") out += "\n";
        i += 1;
      }
      if (i < len && src[i] === "`") {
        out += " ";
        i += 1;
        canStartRegex = false;
        lastWord = "";
      }
      continue;
    }
    if (ch === "{" && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1] += 1;
    } else if (ch === "}" && templateBraceDepths.length > 0) {
      if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
        templateBraceDepths.pop();
        out += " ";
        i += 1;
        while (i < len && src[i] !== "`") {
          if (src[i] === "\\") {
            if (src[i + 1] === "\n") out += "\n";
            i += 2;
            continue;
          }
          if (src[i] === "$" && src[i + 1] === "{") {
            out += " ";
            i += 2;
            templateBraceDepths.push(0);
            canStartRegex = true;
            lastWord = "";
            break;
          }
          if (src[i] === "\n") out += "\n";
          i += 1;
        }
        if (i < len && src[i] === "`") {
          out += " ";
          i += 1;
          canStartRegex = false;
          lastWord = "";
        }
        continue;
      }
      templateBraceDepths[templateBraceDepths.length - 1] -= 1;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      lastWord += ch;
      canStartRegex = false;
    } else if (!/\s/.test(ch)) {
      if (lastWord && REGEX_PRECEDING_KEYWORDS.has(lastWord)) {
        canStartRegex = true;
      }
      canStartRegex = REGEX_PRECEDING_CHARS.has(ch);
      lastWord = "";
    } else if (lastWord) {
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(lastWord);
      lastWord = "";
    }
    out += ch;
    i += 1;
  }
  return out;
}

function countLines(text) {
  const s = String(text || "");
  if (s.length === 0) return 0;
  const parts = s.split("\n");
  return s.endsWith("\n") ? parts.length - 1 : parts.length;
}

function countMatches(text, re) {
  const m = text.match(re);
  return m ? m.length : 0;
}

function countMockSpyCalls(source, filePath = "test.ts") {
  if (!isJsTsTestFilePath(filePath)) return 0;
  const code = stripJsCommentsAndStrings(source);
  return countMatches(code, MOCK_SPY_CALL_RE);
}

function countSourceGrepCalls(source, filePath = "test.ts") {
  const p = normalizePath(filePath);
  if (!isJsTsTestFilePath(p)) return 0;
  if (isComplianceOrGuardScannerTest(p) || /\.pglite\.ts$/i.test(p)) return 0;
  const code = stripJsCommentsAndStrings(source);
  const rawReads = countMatches(code, READ_FILE_CALL_RE);
  if (rawReads === 0) return 0;
  const stdinReads = countMatches(code, STDIN_READ_FILE_RE);
  const netReads = Math.max(0, rawReads - stdinReads);
  if (netReads === 0) return 0;
  if (TMPDIR_USAGE_RE.test(code) && !REPO_SOURCE_PATH_HINT_RE.test(String(source || ""))) {
    return 0;
  }
  return netReads;
}

function findMaxPbtNumRuns(source, filePath = "test.ts") {
  if (!isJsTsTestFilePath(filePath)) return 0;
  const code = stripJsCommentsAndStrings(source);
  let maxVal = 0;
  PBT_NUM_RUNS_RE.lastIndex = 0;
  let m;
  while ((m = PBT_NUM_RUNS_RE.exec(code)) !== null) {
    const val = Number.parseInt(m[1], 10);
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

function analyzePrBloatDiff({
  repoRoot,
  baseRef,
  headRef = "HEAD",
  hotfixExempt = false,
}) {
  const { effectiveBase, headSha } = resolveCommitRange(repoRoot, baseRef, headRef);
  if (effectiveBase === headSha) {
    return { ok: true, base: effectiveBase, head: headSha, hotfixExempt, violations: [] };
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

  for (const rec of records) {
    if (rec.status === "D") continue;
    const file = rec.newPath;
    if (!isLineCappedCodeFile(file)) continue;

    const headBlob = readGitBlob(repoRoot, headSha, file);
    if (headBlob === null) continue;
    const isNewFile = rec.status === "A" || rec.status === "C";
    const baseBlob = isNewFile ? null : readGitBlob(repoRoot, effectiveBase, rec.oldPath);
    const headLines = countLines(headBlob);
    const baseLines = baseBlob === null ? 0 : countLines(baseBlob);

    if (isNewFile) {
      const { cap, kind } = maxNewFileCapFor(file);
      if (headLines > cap) {
        violations.push({
          code: "new_file_line_cap",
          file,
          actual: headLines,
          allowed: cap,
          message: `New ${kind} file ${file} has ${headLines} lines (max ${cap}). Split into cohesive helpers/modules or focused tests.`,
        });
      }
    } else if (baseLines > GRANDFATHERED_GROWTH_THRESHOLD && headLines > baseLines && !hotfixExempt) {
      violations.push({
        code: "grandfathered_file_growth",
        file,
        actual: headLines,
        allowed: baseLines,
        message: `Grandfathered >${GRANDFATHERED_GROWTH_THRESHOLD}L file ${file} grew ${baseLines} -> ${headLines} lines (+${headLines - baseLines}). Extract a cohesive helper, hook, or subcomponent instead of appending (P0/CVE hotfixes may use the p0-hotfix/cve-hotfix PR label).`,
      });
    }

    if (!isJsTsTestFilePath(file)) continue;

    const headMocks = countMockSpyCalls(headBlob, file);
    const baseMocks = baseBlob === null ? 0 : countMockSpyCalls(baseBlob, rec.oldPath);
    if (isNewFile) {
      const isUiOrApi = UI_TEST_DIR_RE.test(file) || API_TEST_DIR_RE.test(file);
      const allowedMocks = isUiOrApi ? 0 : MAX_NEW_OTHER_TEST_MOCKS;
      if (headMocks > allowedMocks) {
        violations.push({
          code: "mock_spy_spam",
          file,
          actual: headMocks,
          allowed: allowedMocks,
          message: isUiOrApi
            ? `New UI/API test ${file} has ${headMocks} mock/spy call(s) (max 0). Use Playwright E2E + assertUiContract for UI and real PGlite (*.pglite.ts) for API/DB behavior.`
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
    } else if (arg === "--base") {
      opts.base = requireFlagValue(argv, i, "--base");
      i += 1;
    } else if (arg === "--head") {
      opts.head = requireFlagValue(argv, i, "--head");
      i += 1;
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
  stripJsCommentsAndStrings,
  validateGitRef,
};
