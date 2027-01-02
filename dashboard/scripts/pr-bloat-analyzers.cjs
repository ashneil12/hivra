"use strict";

/**
 * Pure content-signal analyzers for `pr-bloat-ratchet.cjs` (#1870 Slice 1).
 *
 * Separated from the git-diff/CLI driver so both modules stay concise (< 700 lines)
 * and zero-dependency.
 */

const { scanJsTsSource } = require("./pr-bloat-lexer.cjs");

const MOCK_SPY_HEAD_RE =
  /\b(?:jest\s*\??\.\s*(?:mock|doMock|unstable_mockModule|spyOn|fn)|vi\s*\??\.\s*(?:mock|doMock|spyOn|fn)|mock\s*\??\.\s*(?:module|method|fn)|sinon\s*\??\.\s*(?:stub|spy|mock))\b/g;
const MOCK_SPY_BRACKET_RE =
  /\b(?:jest|vi|mock|sinon)\s*(?:\?\.)?\[\s*["'`](?:mock|doMock|unstable_mockModule|spyOn|fn|module|method|stub|spy)["'`]\s*\]/g;
const DESTRUCTURED_MOCK_LIB_RE =
  /\b(?:const|let|var)\s*\{([^}]{1,400})\}(?:[ \t]*:[^=;\n]{1,120}|[ \t]*)=(?!=)[ \t]*(?:jest|vi|mock|sinon)(?![\w$])/g;
const MOCK_METHOD_NAMES = new Set([
  "mock",
  "doMock",
  "unstable_mockModule",
  "spyOn",
  "fn",
  "module",
  "method",
  "stub",
  "spy",
]);

const READ_FILE_EXPLICIT_RE =
  /(?:^|[^.\w$])(?:(?:fs\s*\??\.\s*(?:promises\s*\??\.\s*)?)?readFileSync|(?:fs\s*\??\.\s*)?promises\s*\??\.\s*readFile|fs\s*\??\.\s*readFile)\s*\(/g;
const INLINE_REQUIRE_READ_FILE_RE =
  /\brequire\s*\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\)\s*\??\.\s*(?:promises\s*\??\.\s*)?(?:readFileSync|readFile)\s*\(/g;
const FS_IMPORT_HINT_RE = /\b(?:node:)?fs(?:\/promises)?\b/;
const TMPDIR_USAGE_RE = /\b(?:mkdtempSync|mkdtemp|tmpdir)\s*\(/;
// Linear, zero-backtracking repo-root signals checked on readFile/readFileSync arguments.
const REPO_ROOT_SIGNAL_RE =
  /\b__dirname\b|\bprocess\.cwd\s*\(|\bimport\.meta\.(?:url|dirname)\b|\.\.[/\\]/;
const REPO_LITERAL_PATH_RE =
  /(?:^|\/)(?:dashboard\/)?(?:src|components|app|provisioner|services)\/|\.(?:tsx|jsx|css|scss)$|(?:^|\/)(?:route\.ts|page\.tsx|layout\.tsx)$/;

const PBT_NUM_RUNS_RE =
  /(?:["']numRuns["']|\bnumRuns)\s*:\s*(0[xX][0-9a-fA-F][0-9a-fA-F_]*|0[oO][0-7][0-7_]*|0[bB][01][01_]*|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?)\b/g;

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findMatchingParenIndex(codeWithoutStrings, openParenIdx) {
  const len = codeWithoutStrings.length;
  let depth = 0;
  for (let i = openParenIdx; i < len; i += 1) {
    const ch = codeWithoutStrings[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findCallOpenParenAfterOptionalTypeArgs(code, startIdx) {
  const len = code.length;
  let idx = startIdx;
  while (idx < len && /\s/.test(code[idx])) idx += 1;
  if (idx < len && code[idx] === "<") {
    let depth = 0;
    let braceDepth = 0;
    let scanned = 0;
    const MAX_GENERIC_SCAN = 2048;
    while (idx < len && scanned < MAX_GENERIC_SCAN) {
      const ch = code[idx];
      if (ch === "{") {
        braceDepth += 1;
      } else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (ch === ";" && braceDepth === 0) {
        break;
      } else if (ch === "=" && code[idx + 1] === ">") {
        idx += 2;
        scanned += 2;
        continue;
      } else if (ch === "<") {
        depth += 1;
      } else if (ch === ">") {
        depth -= 1;
        if (depth === 0) {
          idx += 1;
          break;
        }
      }
      idx += 1;
      scanned += 1;
    }
    if (depth !== 0) return -1;
    while (idx < len && /\s/.test(code[idx])) idx += 1;
  }
  if (idx + 1 < len && code[idx] === "?" && code[idx + 1] === ".") {
    idx += 2;
    while (idx < len && /\s/.test(code[idx])) idx += 1;
  }
  return idx < len && code[idx] === "(" ? idx : -1;
}

function isPrecededByDotOrDeclKeyword(code, identStartIdx) {
  let k = identStartIdx - 1;
  while (k >= 0 && /\s/.test(code[k])) k -= 1;
  if (k < 0) return false;
  if (code[k] === ".") return true;
  if (/[A-Za-z0-9_$]/.test(code[k])) {
    const end = k + 1;
    while (k >= 0 && /[A-Za-z0-9_$]/.test(code[k])) k -= 1;
    const prevWord = code.slice(k + 1, end);
    if (
      prevWord === "function" ||
      prevWord === "get" ||
      prevWord === "set" ||
      prevWord === "static" ||
      prevWord === "public" ||
      prevWord === "private" ||
      prevWord === "protected" ||
      prevWord === "override" ||
      prevWord === "readonly" ||
      prevWord === "abstract"
    ) {
      return true;
    }
  }
  return false;
}

function looksLikeMethodDeclaration(code, openParenIdx) {
  const closeIdx = findMatchingParenIndex(code, openParenIdx);
  if (closeIdx === -1) return false;
  let k = closeIdx + 1;
  while (k < code.length && /\s/.test(code[k])) k += 1;
  return code[k] === "{";
}

/**
 * Counts mock/spy call expressions in JS/TS test files, including Prettier-wrapped
 * multi-line `jest\n  .fn()`, TypeScript generic invocations (including inline
 * `{ a: number; b: string }` object types), bracket access (`jest["fn"]()`),
 * optional calls (`jest.fn?.()`), and destructured aliases (`const { fn } = jest; fn()`).
 */
function countMockSpyCalls(source, filePath = "test.ts", isJsTsTestFilePath) {
  if (typeof isJsTsTestFilePath === "function" && !isJsTsTestFilePath(filePath)) return 0;
  const { codeWithoutComments, codeWithoutStrings } = scanJsTsSource(source, filePath);
  const code = codeWithoutStrings;
  let count = 0;

  MOCK_SPY_HEAD_RE.lastIndex = 0;
  let m;
  while ((m = MOCK_SPY_HEAD_RE.exec(code)) !== null) {
    if (findCallOpenParenAfterOptionalTypeArgs(code, m.index + m[0].length) !== -1) {
      count += 1;
    }
  }

  MOCK_SPY_BRACKET_RE.lastIndex = 0;
  while ((m = MOCK_SPY_BRACKET_RE.exec(codeWithoutComments)) !== null) {
    if (code[m.index] === " ") continue;
    if (findCallOpenParenAfterOptionalTypeArgs(code, m.index + m[0].length) !== -1) {
      count += 1;
    }
  }

  const boundMockIdents = new Set();
  DESTRUCTURED_MOCK_LIB_RE.lastIndex = 0;
  while ((m = DESTRUCTURED_MOCK_LIB_RE.exec(code)) !== null) {
    for (const rawPart of m[1].split(",")) {
      const cleaned = rawPart.split("=")[0].trim();
      if (!cleaned) continue;
      const parts = cleaned.split(":").map((s) => s.trim());
      const prop = parts[0];
      const local = parts.length > 1 ? parts[1] : prop;
      if (MOCK_METHOD_NAMES.has(prop) && /^[A-Za-z_$][\w$]*$/.test(local)) {
        boundMockIdents.add(local);
      }
    }
  }
  if (boundMockIdents.size > 0) {
    const escapedAliases = [...boundMockIdents].map(escapeRegex).join("|");
    const aliasRe = new RegExp(`(?:^|[^.\\w$])(${escapedAliases})(?![\\w$])`, "g");
    while ((m = aliasRe.exec(code)) !== null) {
      const identStart = m.index + m[0].length - m[1].length;
      if (isPrecededByDotOrDeclKeyword(code, identStart)) continue;
      const openParen = findCallOpenParenAfterOptionalTypeArgs(code, identStart + m[1].length);
      if (openParen !== -1 && !looksLikeMethodDeclaration(code, openParen)) {
        count += 1;
      }
    }
  }

  return count;
}

function splitTopLevelCallArgs(codeWithoutStrings, codeWithoutComments, startIdx, endIdx) {
  const args = [];
  let depth = 0;
  let argStart = startIdx;
  for (let i = startIdx; i < endIdx; i += 1) {
    const ch = codeWithoutStrings[i];
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      args.push({
        start: argStart,
        end: i,
        text: codeWithoutComments.slice(argStart, i).trim(),
      });
      argStart = i + 1;
    }
  }
  args.push({
    start: argStart,
    end: endIdx,
    text: codeWithoutComments.slice(argStart, endIdx).trim(),
  });
  return args;
}

function extractBalancedAssignmentRhs(codeWithoutStrings, codeWithoutComments, startIdx) {
  const len = codeWithoutStrings.length;
  let i = startIdx;
  while (i < len && /[ \t\n\r]/.test(codeWithoutStrings[i])) i += 1;
  const exprStart = i;
  const limit = Math.min(len, exprStart + 800);
  let depth = 0;
  while (i < limit) {
    const ch = codeWithoutStrings[i];
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) break;
      depth -= 1;
    } else if (ch === ";" && depth === 0) {
      break;
    } else if (ch === "\n" && depth === 0) {
      const soFar = codeWithoutComments.slice(exprStart, i).trim();
      let peek = i + 1;
      while (peek < limit && /[ \t\r]/.test(codeWithoutStrings[peek])) peek += 1;
      const nextCh = codeWithoutStrings[peek] || "";
      const continuesChain =
        nextCh === "." || (nextCh === "?" && codeWithoutStrings[peek + 1] === ".");
      if (soFar && !continuesChain && !/[+,(\[{?:=.-]$/.test(soFar)) {
        break;
      }
    }
    i += 1;
  }
  return codeWithoutComments.slice(exprStart, i).trim();
}

function splitTopLevelPlusLeft(expr) {
  let depth = 0;
  let inQuote = "";
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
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
    else if (ch === "+" && depth === 0) {
      return expr.slice(0, i).trim();
    }
  }
  return null;
}

function splitArgStrings(argListText) {
  const parts = [];
  let depth = 0;
  let inQuote = "";
  let start = 0;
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
      parts.push(argListText.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(argListText.slice(start).trim());
  return parts;
}

function stripTsAssertions(expr) {
  let out = String(expr || "").trim();
  while (out.endsWith("!")) out = out.slice(0, -1).trim();
  const asIdx = out.lastIndexOf(" as ");
  if (asIdx > 0) {
    const rhs = out.slice(asIdx + 4).trim();
    if (/^[A-Za-z_$][\w$.<>[\]|& ]*$/.test(rhs)) {
      out = out.slice(0, asIdx).trim();
    }
  }
  while (out.endsWith("!")) out = out.slice(0, -1).trim();
  return out;
}

function exprTargetsRepoSource(rawExpr, codeWithoutStrings, codeWithoutComments, seen) {
  const expr = stripTsAssertions(rawExpr);
  if (!expr) return false;
  if (REPO_ROOT_SIGNAL_RE.test(expr)) return true;

  const joinMatch = expr.match(/^(?:[A-Za-z_$][\w$]*\s*\??\.\s*)?(?:join|resolve)\s*\(/);
  if (joinMatch) {
    const openIdx = joinMatch[0].length - 1;
    const exprNoStrings = scanJsTsSource(expr, "expr.ts").codeWithoutStrings;
    const closeIdx = findMatchingParenIndex(exprNoStrings, openIdx);
    const inner = closeIdx !== -1 ? expr.slice(openIdx + 1, closeIdx) : "";
    const args = splitArgStrings(inner);
    if (args.length === 0) return false;
    // Any explicit `".."` segment or repo-root signal in any arg targets outside tmpdir.
    for (const a of args) {
      if (a === '".."' || a === "'..'" || a === "`..`" || REPO_ROOT_SIGNAL_RE.test(a)) {
        return true;
      }
    }
    const rootArg = args[0];
    // `path.join(".", "dashboard/src/a.ts")` is cwd-relative -> check subsequent segments too.
    if (rootArg === '"."' || rootArg === "'.'" || rootArg === "`.`") {
      return args.slice(1).some((a) => exprTargetsRepoSource(a, codeWithoutStrings, codeWithoutComments, seen));
    }
    return exprTargetsRepoSource(rootArg, codeWithoutStrings, codeWithoutComments, seen);
  }

  if (expr.startsWith("`${")) {
    const closeBrace = expr.indexOf("}", 3);
    if (closeBrace !== -1) {
      return exprTargetsRepoSource(expr.slice(3, closeBrace), codeWithoutStrings, codeWithoutComments, seen);
    }
  } else if (expr.startsWith("`") && expr.endsWith("`")) {
    const interpIdx = expr.indexOf("${");
    const staticHead = interpIdx !== -1 ? expr.slice(1, interpIdx) : expr.slice(1, -1);
    return REPO_LITERAL_PATH_RE.test(staticHead);
  }

  const plusLeft = splitTopLevelPlusLeft(expr);
  if (plusLeft !== null) {
    return exprTargetsRepoSource(plusLeft, codeWithoutStrings, codeWithoutComments, seen);
  }

  if (
    (expr.startsWith('"') && expr.endsWith('"')) ||
    (expr.startsWith("'") && expr.endsWith("'"))
  ) {
    return REPO_LITERAL_PATH_RE.test(expr.slice(1, -1));
  }

  if (/^[A-Za-z_$][\w$]*$/.test(expr)) {
    return identifierAssignedRepoPath(codeWithoutStrings, codeWithoutComments, expr, seen);
  }

  return false;
}

function identifierAssignedRepoPath(codeWithoutStrings, codeWithoutComments, identName, seen = new Set()) {
  if (!identName || seen.has(identName) || seen.size >= 4) return false;
  const nextSeen = new Set(seen);
  nextSeen.add(identName);
  const escaped = escapeRegex(identName);
  // Strictly non-overlapping quantifiers (zero polynomial ReDoS) and `$`-safe boundaries.
  const assignRe = new RegExp(`(?:^|[^.\\w$])${escaped}(?:[ \\t]*:[^=;\\n]{1,120}|[ \\t]*)=(?!=)`, "g");
  let am;
  while ((am = assignRe.exec(codeWithoutStrings)) !== null) {
    const rhs = extractBalancedAssignmentRhs(
      codeWithoutStrings,
      codeWithoutComments,
      am.index + am[0].length
    );
    if (exprTargetsRepoSource(rhs, codeWithoutStrings, codeWithoutComments, nextSeen)) {
      return true;
    }
  }
  return false;
}

function buildFsReadCallRegex(codeWithoutComments) {
  if (!FS_IMPORT_HINT_RE.test(codeWithoutComments)) {
    return READ_FILE_EXPLICIT_RE;
  }
  const nsAliases = new Set(["fs", "fsp", "fsPromises"]);
  const fnAliases = new Set();

  const nsImportRe =
    /\bimport\s+(?!type\b)(?:\*\s+as\s+([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)(?:\s*,\s*\{[^}]{0,400}\})?)\s+from\s*["'](?:node:)?fs(?:\/promises)?["']/g;
  let im;
  while ((im = nsImportRe.exec(codeWithoutComments)) !== null) {
    const alias = im[1] || im[2];
    if (alias) nsAliases.add(alias);
  }

  const reqNsRe =
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\)/g;
  while ((im = reqNsRe.exec(codeWithoutComments)) !== null) {
    if (im[1]) nsAliases.add(im[1]);
  }

  const namedImportRe =
    /\bimport\s+(?!type\b)(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]{1,400})\}\s*from\s*["'](?:node:)?fs(?:\/promises)?["']/g;
  while ((im = namedImportRe.exec(codeWithoutComments)) !== null) {
    for (const part of im[1].split(",")) {
      const m = part.trim().match(/^(readFileSync|readFile|promises)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
      if (m && m[2]) {
        if (m[1] === "promises") nsAliases.add(m[2]);
        else fnAliases.add(m[2]);
      }
    }
  }

  const reqNamedRe =
    /\b(?:const|let|var)\s*\{([^}]{1,400})\}\s*=\s*require\s*\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\)/g;
  while ((im = reqNamedRe.exec(codeWithoutComments)) !== null) {
    for (const part of im[1].split(",")) {
      const m = part.trim().match(/^(readFileSync|readFile|promises)(?:\s*:\s*([A-Za-z_$][\w$]*))?$/);
      if (m && m[2]) {
        if (m[1] === "promises") nsAliases.add(m[2]);
        else fnAliases.add(m[2]);
      }
    }
  }

  const nsGroup = [...nsAliases].map(escapeRegex).join("|");
  const fnPart = fnAliases.size > 0 ? `|${[...fnAliases].map(escapeRegex).join("|")}` : "";
  return new RegExp(
    `(?:^|[^.\\w$])(?:(?:(?:${nsGroup})\\s*\\??\\.\\s*(?:promises\\s*\\??\\.\\s*)?)?readFileSync|(?:(?:${nsGroup})\\s*\\??\\.\\s*)?promises\\s*\\??\\.\\s*readFile|(?:(?:${nsGroup})\\s*\\??\\.\\s*)?readFile${fnPart})\\s*\\(`,
    "g"
  );
}

function countSourceGrepCalls(
  source,
  filePath = "test.ts",
  { normalizePath, isJsTsTestFilePath, isComplianceOrGuardScannerTest }
) {
  const p = normalizePath(filePath);
  if (!isJsTsTestFilePath(p)) return 0;
  if (isComplianceOrGuardScannerTest(p) || /\.pglite\.ts$/i.test(p)) return 0;
  const { codeWithoutComments, codeWithoutStrings } = scanJsTsSource(source, p);
  const callRe = buildFsReadCallRegex(codeWithoutComments);
  const hasTmpdir = TMPDIR_USAGE_RE.test(codeWithoutStrings);

  const openParenIndices = [];
  callRe.lastIndex = 0;
  let m;
  while ((m = callRe.exec(codeWithoutStrings)) !== null) {
    openParenIndices.push(m.index + m[0].length - 1);
  }
  INLINE_REQUIRE_READ_FILE_RE.lastIndex = 0;
  while ((m = INLINE_REQUIRE_READ_FILE_RE.exec(codeWithoutComments)) !== null) {
    if (codeWithoutStrings[m.index] === " ") continue;
    openParenIndices.push(m.index + m[0].length - 1);
  }

  let totalNonStdinReads = 0;
  let repoTargetingReads = 0;
  for (const openParenIdx of openParenIndices) {
    const closeParenIdx = findMatchingParenIndex(codeWithoutStrings, openParenIdx);
    if (closeParenIdx === -1) continue;
    const args = splitTopLevelCallArgs(
      codeWithoutStrings,
      codeWithoutComments,
      openParenIdx + 1,
      closeParenIdx
    );
    const firstArg = args.length > 0 ? args[0].text : "";
    if (firstArg === "0") continue;
    totalNonStdinReads += 1;
    if (hasTmpdir && exprTargetsRepoSource(firstArg, codeWithoutStrings, codeWithoutComments, new Set())) {
      repoTargetingReads += 1;
    }
  }
  if (totalNonStdinReads === 0) return 0;
  return hasTmpdir ? repoTargetingReads : totalNonStdinReads;
}

function findMaxPbtNumRuns(source, filePath = "test.ts", isJsTsTestFilePath) {
  if (typeof isJsTsTestFilePath === "function" && !isJsTsTestFilePath(filePath)) return 0;
  const { codeWithoutComments, codeWithoutStrings } = scanJsTsSource(source, filePath);
  let maxVal = 0;
  PBT_NUM_RUNS_RE.lastIndex = 0;
  let m;
  while ((m = PBT_NUM_RUNS_RE.exec(codeWithoutComments)) !== null) {
    // Verify the `:` and numeric literal sit in live code (not masked inside a string).
    const valIdx = m.index + m[0].length - m[1].length;
    if (codeWithoutStrings[valIdx] === " ") continue;
    const val = Number(m[1].replace(/_/g, ""));
    if (Number.isFinite(val) && val > maxVal) maxVal = val;
  }
  return maxVal;
}

module.exports = {
  countMockSpyCalls,
  countSourceGrepCalls,
  findMaxPbtNumRuns,
};
