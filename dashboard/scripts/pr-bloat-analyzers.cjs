"use strict";

/**
 * Pure content-signal analyzers for `pr-bloat-ratchet.cjs` (#1870 Slice 1).
 *
 * Strictly O(N) via precomputed paren maps and assignment indices; zero
 * external dependencies and zero polynomial regex backtracking.
 */

const { scanJsTsSource } = require("./pr-bloat-lexer.cjs");

const MOCK_SPY_HEAD_RE =
  /(?:^|[^.\w$])(?:jest\s*\??\.\s*(?:mock|doMock|unstable_mockModule|spyOn|fn)|vi\s*\??\.\s*(?:mock|doMock|spyOn|fn)|mock\s*\??\.\s*(?:module|method|fn)|sinon\s*\??\.\s*(?:stub|spy|mock))\b/g;
const MOCK_SPY_BRACKET_RE =
  /(?:^|[^.\w$])(?:jest|vi|mock|sinon)\s*(?:\?\.)?\[\s*["'`](?:mock|doMock|unstable_mockModule|spyOn|fn|module|method|stub|spy)["'`]\s*\]/g;
const DESTRUCTURED_MOCK_LIB_RE =
  /\b(?:const|let|var)\s*\{([^}]{1,400})\}(?:\s*:[^=;\n]{1,120}|\s*)=(?!=)\s*(?:jest|vi|mock|sinon)(?![\w$])/g;
const ALIAS_MOCK_LIB_RE =
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:[^=;\n]{1,120}|\s*)=(?!=)\s*(?:jest|vi|mock|sinon)(?![\w$.\[])/g;
const ALIAS_MOCK_FN_RE =
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:[^=;\n]{1,120}|\s*)=(?!=)\s*(?:jest|vi|mock|sinon)\s*\??\.\s*(?:mock|doMock|unstable_mockModule|spyOn|fn|module|method|stub|spy)(?![\w$])/g;
const ALIAS_MOCK_BRACKET_FN_RE =
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:[^=;\n]{1,120}|\s*)=(?!=)\s*(?:jest|vi|mock|sinon)\s*(?:\?\.)?\[\s*["'`](?:mock|doMock|unstable_mockModule|spyOn|fn|module|method|stub|spy)["'`]\s*\]/g;
const MOCK_METHOD_NAMES = new Set([
  "mock", "doMock", "unstable_mockModule", "spyOn", "fn", "module", "method", "stub", "spy",
]);

const READ_FILE_EXPLICIT_RE =
  /(?:^|[^.\w$])(?:(?:fs\s*\??\.\s*(?:promises\s*\??\.\s*)?)?readFileSync|(?:fs\s*\??\.\s*)?promises\s*\??\.\s*readFile|fs\s*\??\.\s*readFile)\s*(?:\?\.\s*)?\(/g;
const INLINE_REQUIRE_READ_FILE_RE =
  /\brequire\s*\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\)\s*\??\.\s*(?:promises\s*\??\.\s*)?(?:readFileSync|readFile)\s*(?:\?\.\s*)?\(/g;
const FS_IMPORT_HINT_RE = /\b(?:node:)?fs(?:\/promises)?\b/;
const TMPDIR_USAGE_RE = /\b(?:mkdtempSync|mkdtemp|tmpdir)\s*\(/;
// Linear, zero-backtracking repo-root signals checked on readFile/readFileSync arguments.
const REPO_ROOT_SIGNAL_RE =
  /\b__dirname\b|\bprocess\.cwd\s*\(|\bimport\.meta\.(?:url|dirname)\b|\.\.[/\\]/;
const REPO_LITERAL_PATH_RE =
  /(?:^|\/)(?:dashboard\/)?(?:src|components|app|provisioner|services)\/|\.(?:tsx|jsx|css|scss)$|(?:^|\/)(?:route\.ts|page\.tsx|layout\.tsx)$/;

const PBT_NUM_RUNS_RE =
  /(?:["']numRuns["']|\bnumRuns)\s*:\s*(?:\(\s*)*(?:\+\s*)?(0[xX][0-9a-fA-F][0-9a-fA-F_]*|0[oO][0-7][0-7_]*|0[bB][01][01_]*|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?)\b/g;

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildMatchingParenMap(codeWithoutStrings) {
  const len = codeWithoutStrings.length;
  const matches = new Map();
  const stack = [];
  for (let i = 0; i < len; i += 1) {
    const ch = codeWithoutStrings[i];
    if (ch === "(") {
      stack.push(i);
    } else if (ch === ")" && stack.length > 0) {
      matches.set(stack.pop(), i);
    }
  }
  return matches;
}

function findMatchingParenIndex(codeWithoutStrings, openParenIdx, parenMap = null) {
  if (parenMap) {
    const hit = parenMap.get(openParenIdx);
    return hit === undefined ? -1 : hit;
  }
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
  while (idx < len) {
    if (code[idx] === "!") {
      idx += 1;
      while (idx < len && /\s/.test(code[idx])) idx += 1;
      continue;
    }
    if (code[idx] === "?" && code[idx + 1] === ".") {
      idx += 2;
      while (idx < len && /\s/.test(code[idx])) idx += 1;
      continue;
    }
    if (code[idx] === "<") {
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
      continue;
    }
    break;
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
      prevWord === "function" || prevWord === "get" || prevWord === "set" ||
      prevWord === "static" || prevWord === "public" || prevWord === "private" ||
      prevWord === "protected" || prevWord === "override" || prevWord === "readonly" ||
      prevWord === "abstract"
    ) {
      return true;
    }
  }
  return false;
}

function looksLikeMethodDeclaration(code, openParenIdx, parenMap = null, identStartIdx = -1) {
  if (identStartIdx >= 0) {
    let p = identStartIdx - 1;
    while (p >= 0 && /[ \t]/.test(code[p])) p -= 1;
    if (p >= 0) {
      const prev = code[p];
      if (/[?:=([,&|!+\-*/%]/.test(prev) || (prev === ">" && code[p - 1] === "=")) return false;
      if (/[A-Za-z0-9_$]/.test(prev)) {
        let ws = p;
        while (ws >= 0 && /[A-Za-z0-9_$]/.test(code[ws])) ws -= 1;
        const prevWord = code.slice(ws + 1, p + 1);
        if (prevWord === "return" || prevWord === "await" || prevWord === "throw" || prevWord === "yield" || prevWord === "case") {
          return false;
        }
      }
    }
  }
  const closeIdx = findMatchingParenIndex(code, openParenIdx, parenMap);
  if (closeIdx === -1) return false;
  let k = closeIdx + 1;
  while (k < code.length && (code[k] === " " || code[k] === "\t")) k += 1;
  if (code[k] === "{") return true;
  if (code[k] === ":") {
    k += 1;
    const limit = Math.min(code.length, k + 200);
    let angle = 0;
    let paren = 0;
    while (k < limit && code[k] !== "\n") {
      const c = code[k];
      if (c === "<") angle += 1;
      else if (c === ">") angle = Math.max(0, angle - 1);
      else if (c === "(") paren += 1;
      else if (c === ")") paren = Math.max(0, paren - 1);
      else if ((c === ";" || c === "}") && angle === 0 && paren === 0) return identStartIdx >= 0;
      else if (c === "{" && angle === 0 && paren === 0) return true;
      k += 1;
    }
  }
  return false;
}

/**
 * Counts mock/spy call expressions in JS/TS test files, including Prettier-wrapped
 * multi-line `jest\n  .fn()`, TypeScript generic invocations (including inline
 * `{ a: number; b: string }` object types), bracket access (`jest["fn"]()`),
 * optional/non-null calls (`jest.fn?.()`, `jest.fn!()`), and aliases (`const f = jest.fn;`,
 * `const j = jest;`, `const { fn } = jest;`).
 */
function countMockSpyCalls(source, filePath = "test.ts", isJsTsTestFilePath) {
  if (typeof isJsTsTestFilePath === "function" && !isJsTsTestFilePath(filePath)) return 0;
  const { codeWithoutComments, codeWithoutStrings } = scanJsTsSource(source, filePath);
  const code = codeWithoutStrings;
  const parenMap = buildMatchingParenMap(code);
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
    const startOffset = m.index + (m[0][0] && !/[A-Za-z_$]/.test(m[0][0]) ? 1 : 0);
    if (code[startOffset] === " ") continue;
    if (findCallOpenParenAfterOptionalTypeArgs(code, m.index + m[0].length) !== -1) {
      count += 1;
    }
  }

  const libAliases = new Set();
  ALIAS_MOCK_LIB_RE.lastIndex = 0;
  while ((m = ALIAS_MOCK_LIB_RE.exec(code)) !== null) {
    if (m[1]) libAliases.add(m[1]);
  }
  if (libAliases.size > 0) {
    const libGroup = [...libAliases].map(escapeRegex).join("|");
    const libHeadRe = new RegExp(
      `(?:^|[^.\\w$])(?:${libGroup})\\s*\\??\\.\\s*(?:mock|doMock|unstable_mockModule|spyOn|fn|module|method|stub|spy)\\b`,
      "g"
    );
    while ((m = libHeadRe.exec(code)) !== null) {
      if (findCallOpenParenAfterOptionalTypeArgs(code, m.index + m[0].length) !== -1) {
        count += 1;
      }
    }
    const libBracketRe = new RegExp(
      `(?:^|[^.\\w$])(?:${libGroup})\\s*(?:\\?\\.)?\\[\\s*["'\`](?:mock|doMock|unstable_mockModule|spyOn|fn|module|method|stub|spy)["'\`]\\s*\\]`,
      "g"
    );
    while ((m = libBracketRe.exec(codeWithoutComments)) !== null) {
      const startOffset = m.index + (m[0][0] && !/[A-Za-z_$]/.test(m[0][0]) ? 1 : 0);
      if (code[startOffset] === " ") continue;
      if (findCallOpenParenAfterOptionalTypeArgs(code, m.index + m[0].length) !== -1) {
        count += 1;
      }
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
  ALIAS_MOCK_FN_RE.lastIndex = 0;
  while ((m = ALIAS_MOCK_FN_RE.exec(code)) !== null) {
    if (findCallOpenParenAfterOptionalTypeArgs(code, m.index + m[0].length) === -1) {
      boundMockIdents.add(m[1]);
    }
  }
  ALIAS_MOCK_BRACKET_FN_RE.lastIndex = 0;
  while ((m = ALIAS_MOCK_BRACKET_FN_RE.exec(codeWithoutComments)) !== null) {
    if (code[m.index] === " ") continue;
    if (findCallOpenParenAfterOptionalTypeArgs(code, m.index + m[0].length) === -1) {
      boundMockIdents.add(m[1]);
    }
  }

  if (boundMockIdents.size > 0) {
    const escapedAliases = [...boundMockIdents].map(escapeRegex).join("|");
    const aliasRe = new RegExp(`(?:^|[^.\\w$])(${escapedAliases})(?![\\w$])`, "g");
    while ((m = aliasRe.exec(code)) !== null) {
      const identStart = m.index + m[0].length - m[1].length;
      if (isPrecededByDotOrDeclKeyword(code, identStart)) continue;
      const openParen = findCallOpenParenAfterOptionalTypeArgs(code, identStart + m[1].length);
      if (openParen !== -1 && !looksLikeMethodDeclaration(code, openParen, parenMap, identStart)) {
        count += 1;
      }
    }
  }

  return count;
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

function splitTopLevelDelimiter(text, delim) {
  const parts = [];
  let depth = 0;
  let inQuote = "";
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === inQuote || (inQuote !== "`" && ch === "\n")) inQuote = "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      inQuote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === delim && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

function splitTopLevelPlusOperands(expr) {
  const parts = splitTopLevelDelimiter(expr, "+");
  return parts.length > 1 ? parts : null;
}

function splitArgStrings(argListText) {
  return splitTopLevelDelimiter(argListText, ",");
}

function unwrapQuotedLiteral(expr) {
  const s = String(expr || "").trim();
  if (s.length < 2) return null;
  const q = s[0];
  if ((q === '"' || q === "'") && s[s.length - 1] === q) {
    return s.slice(1, -1);
  }
  if (q === "`" && s[s.length - 1] === "`" && !s.includes("${")) {
    return s.slice(1, -1);
  }
  return null;
}

function hasBalancedOuterParens(expr) {
  if (!expr.startsWith("(") || !expr.endsWith(")")) return false;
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
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      inQuote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0 && i < expr.length - 1) return false;
    }
  }
  return depth === 0;
}

function stripTsAssertions(expr) {
  let out = String(expr || "").trim();
  let changed = true;
  let guard = 0;
  while (changed && guard < 12) {
    guard += 1;
    changed = false;
    while (hasBalancedOuterParens(out)) {
      out = out.slice(1, -1).trim();
      changed = true;
    }
    while (out.endsWith("!")) {
      out = out.slice(0, -1).trim();
      changed = true;
    }
    for (const kw of [" satisfies ", " as "]) {
      const idx = out.lastIndexOf(kw);
      if (idx <= 0) continue;
      const rhs = out.slice(idx + kw.length).trim();
      if (!/^[A-Za-z_$][\w$.<>[\]|& ()?]*$/.test(rhs)) continue;
      let pDepth = 0, bDepth = 0, balanced = true, lhsP = 0;
      for (let k = 0; k < rhs.length; k += 1) {
        if (rhs[k] === "(") pDepth += 1;
        else if (rhs[k] === ")") { if (--pDepth < 0) { balanced = false; break; } }
        else if (rhs[k] === "[") bDepth += 1;
        else if (rhs[k] === "]") { if (--bDepth < 0) { balanced = false; break; } }
      }
      if (!balanced || pDepth !== 0 || bDepth !== 0) continue;
      for (let k = 0; k < idx; k += 1) {
        if (out[k] === "(") lhsP += 1;
        else if (out[k] === ")") lhsP = Math.max(0, lhsP - 1);
      }
      if (lhsP === 0) { out = out.slice(0, idx).trim(); changed = true; break; }
    }
  }
  return out;
}

function buildAssignmentIndex(codeWithoutStrings) {
  const index = new Map();
  const assignRe = /(?:^|[^.\w$])([A-Za-z_$][\w$]*)(?:[ \t]*:[^=;\n]{1,120}|[ \t]*)=(?!=)/g;
  let m;
  while ((m = assignRe.exec(codeWithoutStrings)) !== null) {
    const name = m[1];
    let arr = index.get(name);
    if (!arr) {
      arr = [];
      index.set(name, arr);
    }
    if (arr.length < 16) {
      arr.push(m.index + m[0].length);
    }
  }
  return index;
}

function trimOuterSlashes(s) {
  let start = 0;
  let end = s.length;
  while (start < end && s[start] === "/") start += 1;
  while (end > start && s[end - 1] === "/") end -= 1;
  return s.slice(start, end);
}

function exprTargetsRepoSource(rawExpr, ctx, seen) {
  const expr = stripTsAssertions(rawExpr);
  if (!expr) return false;
  if (REPO_ROOT_SIGNAL_RE.test(expr)) return true;

  const joinMatch = expr.match(
    /^(?:[A-Za-z_$][\w$]*\s*\??\.\s*){0,3}(?:join|resolve)\s*\(/
  );
  if (joinMatch) {
    const openIdx = joinMatch[0].length - 1;
    const exprNoStrings = scanJsTsSource(expr, "expr.ts").codeWithoutStrings;
    const closeIdx = findMatchingParenIndex(exprNoStrings, openIdx);
    const inner = closeIdx !== -1 ? expr.slice(openIdx + 1, closeIdx) : "";
    const args = splitArgStrings(inner);
    if (args.length === 0) return false;
    for (const a of args) {
      const lit = unwrapQuotedLiteral(stripTsAssertions(a));
      if (lit === ".." || REPO_ROOT_SIGNAL_RE.test(a)) {
        return true;
      }
    }
    const rootArg = stripTsAssertions(args[0]);
    const rootLit = unwrapQuotedLiteral(rootArg);
    if (rootLit !== null) {
      if (rootLit === ".") {
        if (args.slice(1).some((a) => exprTargetsRepoSource(a, ctx, seen))) return true;
      }
      const litSegments = [];
      for (const a of args) {
        const seg = unwrapQuotedLiteral(stripTsAssertions(a));
        if (seg === null) break;
        if (seg !== ".") litSegments.push(trimOuterSlashes(seg));
      }
      if (litSegments.length > 0 && REPO_LITERAL_PATH_RE.test(litSegments.join("/"))) {
        return true;
      }
    }
    return exprTargetsRepoSource(rootArg, ctx, seen);
  }

  if (expr.startsWith("`") && expr.endsWith("`")) {
    const body = expr.slice(1, -1);
    const firstInterp = body.indexOf("${");
    const staticHead = firstInterp !== -1 ? body.slice(0, firstInterp) : body;
    if (REPO_LITERAL_PATH_RE.test(staticHead) || REPO_ROOT_SIGNAL_RE.test(body)) return true;
    let pos = 0;
    while (pos < body.length) {
      const idx = body.indexOf("${", pos);
      if (idx === -1) break;
      const closeBrace = body.indexOf("}", idx + 2);
      if (closeBrace === -1) break;
      const innerExpr = body.slice(idx + 2, closeBrace).trim();
      if (idx === 0) {
        if (exprTargetsRepoSource(innerExpr, ctx, seen)) return true;
      } else if (
        REPO_ROOT_SIGNAL_RE.test(innerExpr) ||
        (/^[A-Za-z_$][\w$]*$/.test(innerExpr) && identifierAssignedRepoPath(innerExpr, ctx, seen))
      ) {
        return true;
      }
      pos = closeBrace + 1;
    }
    return false;
  }

  const plusParts = splitTopLevelPlusOperands(expr);
  if (plusParts !== null) {
    const firstLit = unwrapQuotedLiteral(stripTsAssertions(plusParts[0]));
    if (firstLit !== null) {
      let joined = "";
      for (const part of plusParts) {
        const lit = unwrapQuotedLiteral(stripTsAssertions(part));
        if (lit === null) break;
        joined += lit;
      }
      if (REPO_LITERAL_PATH_RE.test(joined)) return true;
      if (firstLit === "" && plusParts.length > 1 && exprTargetsRepoSource(plusParts[1], ctx, seen)) {
        return true;
      }
    }
    if (exprTargetsRepoSource(plusParts[0], ctx, seen)) return true;
    for (let k = 1; k < plusParts.length; k += 1) {
      const part = stripTsAssertions(plusParts[k]);
      if (REPO_ROOT_SIGNAL_RE.test(part)) return true;
      if (/^[A-Za-z_$][\w$]*$/.test(part) && identifierAssignedRepoPath(part, ctx, seen)) {
        return true;
      }
    }
    return false;
  }

  const singleLit = unwrapQuotedLiteral(expr);
  if (singleLit !== null) {
    return REPO_LITERAL_PATH_RE.test(singleLit);
  }

  if (/^[A-Za-z_$][\w$]*$/.test(expr)) {
    return identifierAssignedRepoPath(expr, ctx, seen);
  }

  return false;
}

function identifierAssignedRepoPath(identName, ctx, seen = new Set()) {
  if (!identName || seen.has(identName) || seen.size >= 4) return false;
  if (ctx.memo.has(identName)) return ctx.memo.get(identName);
  const offsets = ctx.assignIndex.get(identName);
  if (!offsets || offsets.length === 0) {
    if (seen.size === 0) ctx.memo.set(identName, false);
    return false;
  }
  const nextSeen = new Set(seen);
  nextSeen.add(identName);
  let matched = false;
  for (const rhsOffset of offsets) {
    const rhs = extractBalancedAssignmentRhs(
      ctx.codeWithoutStrings,
      ctx.codeWithoutComments,
      rhsOffset
    );
    if (exprTargetsRepoSource(rhs, ctx, nextSeen)) {
      matched = true;
      break;
    }
  }
  if (matched || seen.size === 0) {
    ctx.memo.set(identName, matched);
  }
  return matched;
}

function collectFsAliases(codeWithoutComments) {
  const nsAliases = new Set(["fs", "fsp", "fsPromises"]);
  const fnAliases = new Set();
  if (!FS_IMPORT_HINT_RE.test(codeWithoutComments)) {
    return { nsAliases, fnAliases };
  }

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
  const addDestructuredFs = (re) => {
    while ((im = re.exec(codeWithoutComments)) !== null) {
      for (const part of im[1].split(",")) {
        const m = part.trim().match(/^(readFileSync|readFile|promises)(?:\s*:\s*([A-Za-z_$][\w$]*))?$/);
        if (m && m[2]) {
          if (m[1] === "promises") nsAliases.add(m[2]);
          else fnAliases.add(m[2]);
        }
      }
    }
  };
  addDestructuredFs(reqNamedRe);
  const nsGroupPre = [...nsAliases].map(escapeRegex).join("|");
  addDestructuredFs(
    new RegExp(`\\b(?:const|let|var)\\s*\\{([^}]{1,400})\\}\\s*=\\s*(?:${nsGroupPre})(?:\\s*\\.\\s*promises)?(?![\\w$])`, "g")
  );
  const directAliasRe = new RegExp(
    `\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)(?:[ \\t]*:[^=;\\n]{1,120}|[ \\t]*)=(?!=)[ \\t]*(?:${nsGroupPre})\\s*\\??\\.\\s*(?:promises\\s*\\??\\.\\s*)?(readFileSync|readFile)(?![\\w$])`,
    "g"
  );
  while ((im = directAliasRe.exec(codeWithoutComments)) !== null) {
    if (im[1]) fnAliases.add(im[1]);
  }
  return { nsAliases, fnAliases };
}

function buildFsReadCallRegexes(codeWithoutComments) {
  const { nsAliases, fnAliases } = collectFsAliases(codeWithoutComments);
  const nsGroup = [...nsAliases].map(escapeRegex).join("|");
  const fnPart = fnAliases.size > 0 ? `|${[...fnAliases].map(escapeRegex).join("|")}` : "";
  const dotRe = FS_IMPORT_HINT_RE.test(codeWithoutComments)
    ? new RegExp(
        `(?:^|[^.\\w$])(?:(?:(?:${nsGroup})\\s*\\??\\.\\s*(?:promises\\s*\\??\\.\\s*)?)?readFileSync|(?:(?:${nsGroup})\\s*\\??\\.\\s*)?promises\\s*\\??\\.\\s*readFile|(?:(?:${nsGroup})\\s*\\??\\.\\s*)?readFile${fnPart})\\s*!?\\s*(?:\\?\\.\\s*)?\\(`,
        "g"
      )
    : READ_FILE_EXPLICIT_RE;
  const bracketRe = new RegExp(
    `(?:^|[^.\\w$])(?:${nsGroup})(?:\\s*\\??\\.\\s*promises)?\\s*(?:\\?\\.)?\\[\\s*["'\`](?:readFileSync|readFile)["'\`]\\s*\\]\\s*!?\\s*(?:\\?\\.\\s*)?\\(`,
    "g"
  );
  return { dotRe, bracketRe };
}

function extractFirstCallArg(codeWithoutStrings, codeWithoutComments, openParenIdx, closeParenIdx) {
  let depth = 0;
  const limit = Math.min(closeParenIdx, openParenIdx + 1024);
  for (let i = openParenIdx + 1; i < limit; i += 1) {
    const ch = codeWithoutStrings[i];
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) return codeWithoutComments.slice(openParenIdx + 1, i).trim();
  }
  return codeWithoutComments.slice(openParenIdx + 1, limit).trim();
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
  const { dotRe, bracketRe } = buildFsReadCallRegexes(codeWithoutComments);
  const hasTmpdir = TMPDIR_USAGE_RE.test(codeWithoutStrings);

  const openParenIndices = [];
  const parenMap = buildMatchingParenMap(codeWithoutStrings);
  dotRe.lastIndex = 0;
  let m;
  while ((m = dotRe.exec(codeWithoutStrings)) !== null) {
    const startOffset = m.index + (m[0][0] && !/[A-Za-z_$]/.test(m[0][0]) ? 1 : 0);
    const openParenIdx = m.index + m[0].length - 1;
    if (!m[0].includes(".")) {
      if (
        isPrecededByDotOrDeclKeyword(codeWithoutStrings, startOffset) ||
        looksLikeMethodDeclaration(codeWithoutStrings, openParenIdx, parenMap, startOffset)
      ) {
        continue;
      }
    }
    openParenIndices.push(openParenIdx);
  }
  bracketRe.lastIndex = 0;
  while ((m = bracketRe.exec(codeWithoutComments)) !== null) {
    const startOffset = m.index + (m[0][0] && !/[A-Za-z_$]/.test(m[0][0]) ? 1 : 0);
    if (codeWithoutStrings[startOffset] === " ") continue;
    openParenIndices.push(m.index + m[0].length - 1);
  }
  INLINE_REQUIRE_READ_FILE_RE.lastIndex = 0;
  while ((m = INLINE_REQUIRE_READ_FILE_RE.exec(codeWithoutComments)) !== null) {
    if (codeWithoutStrings[m.index] === " ") continue;
    openParenIndices.push(m.index + m[0].length - 1);
  }

  if (openParenIndices.length === 0) return 0;
  const ctx = hasTmpdir
    ? {
        codeWithoutStrings,
        codeWithoutComments,
        assignIndex: buildAssignmentIndex(codeWithoutStrings),
        memo: new Map(),
      }
    : null;

  let totalNonStdinReads = 0;
  let repoTargetingReads = 0;
  for (const openParenIdx of openParenIndices) {
    const closeParenIdx = findMatchingParenIndex(codeWithoutStrings, openParenIdx, parenMap);
    if (closeParenIdx === -1) continue;
    if (!ctx) {
      if (/^0\s*(?:,|\))/.test(codeWithoutComments.slice(openParenIdx + 1, openParenIdx + 24).trim())) continue;
      totalNonStdinReads += 1;
      continue;
    }
    const firstArg = extractFirstCallArg(codeWithoutStrings, codeWithoutComments, openParenIdx, closeParenIdx);
    if (firstArg === "0") continue;
    totalNonStdinReads += 1;
    if (exprTargetsRepoSource(firstArg, ctx, new Set())) {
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
    // Reject ternary false positives like `flag ? "numRuns" : 500`.
    let prev = m.index - 1;
    while (prev >= 0 && /\s/.test(codeWithoutStrings[prev])) prev -= 1;
    if (prev >= 0 && codeWithoutStrings[prev] === "?") continue;
    const valIdx = m.index + m[0].length - m[1].length;
    if (codeWithoutStrings[valIdx] === " ") continue;
    const val = Number(m[1].replace(/_/g, ""));
    if (Number.isFinite(val) && val > maxVal) maxVal = val;
  }
  return maxVal;
}

module.exports = {
  buildMatchingParenMap,
  countMockSpyCalls,
  countSourceGrepCalls,
  findMaxPbtNumRuns,
  isPrecededByDotOrDeclKeyword,
  looksLikeMethodDeclaration,
};
