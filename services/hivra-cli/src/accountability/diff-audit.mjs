import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { captureWorkspaceStamp, matchesAnyGlob } from "./storage.mjs";

export const TEST_FILE_RX =
  /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go|rs))$/i;
export const DOC_ONLY_RX = /\.(?:md|txt|png|jpg|jpeg|webp|svg|pdf|ico|gif)$/i;
export const HIGH_RISK_PATH_RX =
  /(?:auth|security|privacy|billing|payment|stripe|migration|schema|middleware|routes?\.|server\.(?:ts|js|mjs|py)|\/api\/|webhook|seal|crypto|hooks\/|accountability\/)/i;

const JS_TEST_RX = /^\s*(?:it|test)(?:\.(?:each|concurrent|sequential|for))?\s*\(/;
const PY_TEST_RX = /^\s*(?:async\s+)?def\s+test_\w+\s*\(/;
const GO_TEST_RX = /^\s*func\s+Test\w+\s*\(/;
const RUST_TEST_RX = /^\s*#\[test\]/;

const JS_SKIP_RX = /\b(?:it|test|describe)\.(?:skip|only)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(/;
const PY_SKIP_RX = /@pytest\.mark\.(?:skip|skipif|xfail)\b|\bpytest\.(?:skip|xfail)\s*\(|@unittest\.skip\b/;
const GO_SKIP_RX = /\bt\.Skip(?:f|Now)?\s*\(/;
const RUST_SKIP_RX = /^\s*#\[ignore\b/;

const ASSERTION_RX =
  /\b(?:expect\s*\(|assert(?:\.[a-zA-Z_]+)?\s*\(|assert_eq!|assert_ne!|assert!|assert\s+[^=\n]|require\.[A-Z]\w*\s*\(|t\.(?:Fatal|Error)(?:f)?\s*\()/;

const JS_TS_SUPPRESSION_RX =
  /(?:\/\/|\/\*|^\s*\*)\s*(?:@ts-(?:ignore|nocheck)\b|eslint-disable(?:-next-line|-line)?(?:\s*\*\/|\s*$))/;
const PY_SUPPRESSION_RX =
  /(?:^|[^"'\\])#\s*(?:type:\s*ignore(?!\[)|noqa(?!:\s*[A-Z]{1,5}\d{2,4}\b)(?!.*--\s*\S))/;
function hasDisallowedSuppression(filePath, body) {
  if (/\.[cm]?[jt]sx?$/i.test(filePath)) return JS_TS_SUPPRESSION_RX.test(body);
  if (/\.py$/i.test(filePath)) return PY_SUPPRESSION_RX.test(body);
  return false;
}

const STUB_THROW_RX =
  /throw\s+new\s+Error\s*\(\s*["'`](?:todo|not\s+implemented|unimplemented|stub|placeholder)/i;
const STUB_PY_RX = /raise\s+NotImplementedError\b/;
const STUB_RUST_RX = /\b(?:todo!|unimplemented!)\s*\(/;
const STUB_GO_RX = /panic\s*\(\s*["'`](?:todo|not\s+implemented|unimplemented|stub)/i;
const STUB_COMMENT_RX = /(?:\/\/|#)\s*(?:TODO|FIXME|XXX)\s*:?\s*(?:implement|wire|fix\s+later|stub|placeholder|mock|temp)/i;
const EMPTY_CATCH_RX = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/;
const PY_SILENT_EXCEPT_RX = /^\s*except\b[^:]*:\s*pass\s*$/;

const VERIFY_TOOL_TOKEN_RX =
  /\b(?:vitest|jest|pytest|mocha|ava|tap|cargo\s+(?:test|check)|go\s+(?:test|vet)|playwright|tsc\b|typecheck|ruff\s+check|ty\s+check|mypy|eslint|node\s+--test|npm\s+(?:run\s+)?test|pnpm\s+test)\b/i;
const MASK_NOOP_HEAD_RX = /^(?:true|:|exit\s+0\b|echo\b|printf\b)/i;
const PIPE_MASK_FILTER_RX = /^(?:cat|tee|head|tail|wc|true|:|echo|printf|awk|sed|cut|tr|sort|uniq|xargs)(?:\s|$)/i;

function normalizeShellSegmentHead(rawSeg) {
  let s = String(rawSeg || "").trim();
  let prev = "";
  while (s && s !== prev) {
    prev = s;
    if ((s.startsWith("(") && s.endsWith(")")) || (s.startsWith("{") && s.endsWith("}"))) {
      s = s.slice(1, -1).trim();
    }
    s = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)\s+/, "").trim();
    s = s.replace(/^(?:env|command|exec|nohup|time)\s+(?:--\s+)?/, "").trim();
    s = s.replace(/^\/(?:usr\/)?(?:local\/)?(?:s?bin)\/([a-z0-9._-]+)(?=\s|$)/i, "$1").trim();
  }
  return s;
}

function splitTopLevelShellOps(line) {
  const str = String(line || "");
  const parts = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote !== "'" && i + 1 < str.length) {
        cur += str[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < str.length) {
      cur += ch + str[i + 1];
      i += 1;
      continue;
    }
    const two = str.slice(i, i + 2);
    if (two === "||" || two === "&&") {
      parts.push({ seg: cur.trim(), opAfter: two });
      cur = "";
      i += 1;
      continue;
    }
    if (ch === "&") {
      const prevCh = i > 0 ? str[i - 1] : "";
      const nextCh = i + 1 < str.length ? str[i + 1] : "";
      if (prevCh === ">" || prevCh === "<" || nextCh === ">") {
        cur += ch;
        continue;
      }
      parts.push({ seg: cur.trim(), opAfter: "&" });
      cur = "";
      continue;
    }
    if (ch === "|" || ch === ";" || ch === "\n" || ch === "\r") {
      if (cur.trim()) {
        parts.push({ seg: cur.trim(), opAfter: ch === "|" ? "|" : ";" });
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push({ seg: cur.trim(), opAfter: null });
  return parts;
}

export function hasMaskedVerifyCommand(cmdText, { strictVerifyCommand = false } = {}) {
  const raw = String(cmdText || "");
  if (!strictVerifyCommand && !VERIFY_TOOL_TOKEN_RX.test(raw)) return false;
  const parts = splitTopLevelShellOps(raw);
  for (let i = 0; i < parts.length; i += 1) {
    const op = parts[i].opAfter;
    if (op === "&") {
      if (strictVerifyCommand || VERIFY_TOOL_TOKEN_RX.test(parts[i].seg)) return true;
      continue;
    }
    if (i >= parts.length - 1) continue;
    const nextHead = normalizeShellSegmentHead(parts[i + 1].seg);
    if (op === "||" && (!nextHead || MASK_NOOP_HEAD_RX.test(nextHead))) {
      if (strictVerifyCommand || VERIFY_TOOL_TOKEN_RX.test(parts[i].seg)) return true;
    }
    if (op === "|" && PIPE_MASK_FILTER_RX.test(nextHead)) {
      if (strictVerifyCommand || VERIFY_TOOL_TOKEN_RX.test(parts[i].seg)) return true;
    }
    if (op === ";" && i === parts.length - 2 && (!nextHead || MASK_NOOP_HEAD_RX.test(nextHead))) {
      if (strictVerifyCommand || parts.slice(0, i + 1).some((p) => VERIFY_TOOL_TOKEN_RX.test(p.seg))) return true;
    }
  }
  return false;
}

export function hasGitNoVerifyFlag(cmdText) {
  const stripped = String(cmdText || "").replace(/(?:-m|--message)(?:=|\s+)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g, "");
  const segments = stripped.split(/(?:&&|\|\||;|\||\n)/);
  for (const rawSeg of segments) {
    const tokens = rawSeg.trim().split(/\s+/).filter(Boolean);
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i].replace(/^["'`]+/, "").replace(/["'`]+$/, "");
      const base = tok.includes("/") ? tok.slice(tok.lastIndexOf("/") + 1) : tok;
      if (base !== "git") continue;
      let j = i + 1;
      let hooksPathOverride = false;
      while (j < tokens.length && tokens[j].startsWith("-")) {
        const flag = tokens[j];
        j += 1;
        if (flag === "-c" && j < tokens.length) {
          if (/core\.hooksPath=/i.test(tokens[j])) hooksPathOverride = true;
          j += 1;
        } else if ((flag === "-C" || flag === "--git-dir" || flag === "--work-tree") && j < tokens.length) {
          j += 1;
        } else if (/^-c.*core\.hooksPath=/i.test(flag)) {
          hooksPathOverride = true;
        }
      }
      const sub = tokens[j] || "";
      if (sub !== "commit" && sub !== "push") continue;
      if (hooksPathOverride) return true;
      const rest = tokens.slice(j + 1);
      for (const arg of rest) {
        if (arg === "--no-verify") return true;
        if (sub === "commit" && /^-[a-zA-Z]*n[a-zA-Z]*$/.test(arg)) return true;
      }
    }
  }
  return false;
}

function isCodeFile(filePath) {
  return /\.(?:[cm]?[jt]sx?|py|go|rs|java|rb|php|sh)$/i.test(filePath);
}

const GIT_DIFF_SINGLE_CHAR_PREFIXES = new Set(["a", "b", "i", "w", "c", "o", "1", "2"]);

function unquoteGitPath(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (!trimmed.startsWith('"')) {
    const tabIdx = trimmed.indexOf("\t");
    return (tabIdx === -1 ? trimmed : trimmed.slice(0, tabIdx)).trim();
  }
  const bytes = [];
  for (let i = 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '"') break;
    if (ch === "\\" && i + 1 < trimmed.length) {
      const next = trimmed[i + 1];
      if (next >= "0" && next <= "7") {
        let oct = next;
        if (i + 2 < trimmed.length && trimmed[i + 2] >= "0" && trimmed[i + 2] <= "7") {
          oct += trimmed[i + 2];
          if (i + 3 < trimmed.length && trimmed[i + 3] >= "0" && trimmed[i + 3] <= "7") {
            oct += trimmed[i + 3];
          }
        }
        bytes.push(Number.parseInt(oct, 8) & 0xff);
        i += oct.length;
        continue;
      }
      const escMap = { '"': 0x22, "\\": 0x5c, n: 0x0a, r: 0x0d, t: 0x09, a: 0x07, b: 0x08, f: 0x0c, v: 0x0b };
      if (Object.prototype.hasOwnProperty.call(escMap, next)) {
        bytes.push(escMap[next]);
        i += 1;
        continue;
      }
      for (const b of Buffer.from(next, "utf8")) bytes.push(b);
      i += 1;
      continue;
    }
    for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
  }
  return Buffer.from(bytes).toString("utf8");
}

function normalizeDiffHeaderPair(rawOld, rawNew) {
  let oldPath = unquoteGitPath(rawOld);
  let newPath = unquoteGitPath(rawNew);
  const oldIsNull = oldPath === "/dev/null" || oldPath === "dev/null";
  const newIsNull = newPath === "/dev/null" || newPath === "dev/null";

  const oldPrefix = !oldIsNull && oldPath.length > 2 && oldPath[1] === "/" && GIT_DIFF_SINGLE_CHAR_PREFIXES.has(oldPath[0]) ? oldPath[0] : null;
  const newPrefix = !newIsNull && newPath.length > 2 && newPath[1] === "/" && GIT_DIFF_SINGLE_CHAR_PREFIXES.has(newPath[0]) ? newPath[0] : null;

  const stripPrefixes =
    (oldPrefix && newPrefix && oldPrefix !== newPrefix) ||
    (oldPrefix && newIsNull) ||
    (oldIsNull && newPrefix);

  if (stripPrefixes) {
    if (oldPrefix) oldPath = oldPath.slice(2);
    if (newPrefix) newPath = newPath.slice(2);
  }
  if (!oldIsNull && oldPath.startsWith("./")) oldPath = oldPath.slice(2);
  if (!newIsNull && newPath.startsWith("./")) newPath = newPath.slice(2);

  return {
    oldPath: oldIsNull ? null : oldPath,
    newPath: newIsNull ? null : newPath,
  };
}

function isUnifiedFileHeaderStart(lines, idx, inHunk) {
  const line = lines[idx];
  const next = lines[idx + 1];
  if (typeof line !== "string" || typeof next !== "string") return false;
  if (!line.startsWith("--- ") || !next.startsWith("+++ ")) return false;
  if (!inHunk) return true;
  const after = lines[idx + 2];
  return typeof after === "string" && after.startsWith("@@ ");
}

function isTestCaseLine(filePath, line) {
  if (/\.[cm]?[jt]sx?$/i.test(filePath)) return JS_TEST_RX.test(line);
  if (/\.py$/i.test(filePath)) return PY_TEST_RX.test(line);
  if (/\.go$/i.test(filePath)) return GO_TEST_RX.test(line);
  if (/\.rs$/i.test(filePath)) return RUST_TEST_RX.test(line);
  return false;
}

function isSkipLine(filePath, line) {
  if (/\.[cm]?[jt]sx?$/i.test(filePath)) return JS_SKIP_RX.test(line);
  if (/\.py$/i.test(filePath)) return PY_SKIP_RX.test(line);
  if (/\.go$/i.test(filePath)) return GO_SKIP_RX.test(line);
  if (/\.rs$/i.test(filePath)) return RUST_SKIP_RX.test(line);
  return false;
}

function scanAddedNonTestLine(filePath, lineNum, body, violations, ledgerBanRegexes) {
  const trimmed = body.trim();
  if (!trimmed) return;
  if (hasDisallowedSuppression(filePath, body)) {
    violations.push({
      code: "SUPPRESSION_ADDED",
      severity: "error",
      file: filePath,
      line: lineNum,
      detail: `Disallowed type/lint suppression added: ${trimmed.slice(0, 120)}`,
    });
  }
  if (STUB_THROW_RX.test(body) || STUB_PY_RX.test(body) || STUB_RUST_RX.test(body) || STUB_GO_RX.test(body) || STUB_COMMENT_RX.test(body)) {
    violations.push({
      code: "STUB_OR_PLACEHOLDER_ADDED",
      severity: "error",
      file: filePath,
      line: lineNum,
      detail: `Placeholder or unimplemented stub added in production code: ${trimmed.slice(0, 120)}`,
    });
  }
  if (EMPTY_CATCH_RX.test(body) || PY_SILENT_EXCEPT_RX.test(body)) {
    violations.push({
      code: "SILENT_CATCH_ADDED",
      severity: "error",
      file: filePath,
      line: lineNum,
      detail: `Silent error-swallowing catch/except block added: ${trimmed.slice(0, 120)}`,
    });
  }
  for (const ban of ledgerBanRegexes) {
    if (ban.rx.test(body)) {
      violations.push({
        code: "FAILURE_LEDGER_DIFF_BAN",
        severity: "error",
        file: filePath,
        line: lineNum,
        detail: `Matches failure-ledger banned pattern (${ban.patternId}): ${trimmed.slice(0, 120)}`,
      });
    }
  }
}

export function auditWorkspaceDiff({
  cwd = process.cwd(),
  contract = null,
  ledgerRules = [],
  allowTestRemoval = false,
  allowTestSkip = false,
  diffText: explicitDiffText = null,
} = {}) {
  const hasExplicitDiff = typeof explicitDiffText === "string";
  const stamp = captureWorkspaceStamp(cwd);
  if (!hasExplicitDiff && !stamp.isGit) {
    return {
      ok: true,
      stamp,
      violations: [],
      stats: {
        changedFiles: [],
        sourceFiles: [],
        testFiles: [],
        highRiskFiles: [],
        addedLines: 0,
        removedLines: 0,
      },
    };
  }

  const gitOpts = {
    cwd: stamp.repoRoot,
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 12 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  };

  let statusRaw = "";
  if (!hasExplicitDiff) {
    try {
      statusRaw = execFileSync("git", ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "-uall"], gitOpts);
    } catch {
      statusRaw = "";
    }
  }

  const records = statusRaw.split("\0").filter(Boolean);
  const deletedTestFilesSet = new Set();
  const untrackedFiles = [];
  const changedFilesSet = new Set();
  const sourceFilesSet = new Set();
  const testFilesSet = new Set();
  const highRiskFilesSet = new Set();

  const normalizedExplicitDiff = hasExplicitDiff ? explicitDiffText.replace(/\r\n/g, "\n") : null;
  if (hasExplicitDiff) {
    const explicitLines = normalizedExplicitDiff.split("\n");
    let renameFrom = "";
    let scanInHunk = false;
    for (let i = 0; i < explicitLines.length; i += 1) {
      const line = explicitLines[i];
      if (line.startsWith("diff --git ")) {
        renameFrom = "";
        scanInHunk = false;
        continue;
      }
      if (isUnifiedFileHeaderStart(explicitLines, i, scanInHunk)) {
        scanInHunk = false;
        const { oldPath, newPath } = normalizeDiffHeaderPair(line.slice(4), explicitLines[i + 1].slice(4));
        i += 1;
        if (oldPath && !newPath) {
          changedFilesSet.add(oldPath);
          if (TEST_FILE_RX.test(oldPath)) {
            testFilesSet.add(oldPath);
            deletedTestFilesSet.add(oldPath);
          } else if (!DOC_ONLY_RX.test(oldPath)) {
            sourceFilesSet.add(oldPath);
          }
          if (HIGH_RISK_PATH_RX.test(oldPath)) highRiskFilesSet.add(oldPath);
        } else if (newPath) {
          changedFilesSet.add(newPath);
          if (oldPath && oldPath !== newPath && TEST_FILE_RX.test(oldPath) && !TEST_FILE_RX.test(newPath)) {
            changedFilesSet.add(oldPath);
            deletedTestFilesSet.add(`${oldPath} -> ${newPath}`);
          }
          if (TEST_FILE_RX.test(newPath)) testFilesSet.add(newPath);
          else if (!DOC_ONLY_RX.test(newPath)) sourceFilesSet.add(newPath);
          if (HIGH_RISK_PATH_RX.test(newPath) || (oldPath && HIGH_RISK_PATH_RX.test(oldPath))) {
            highRiskFilesSet.add(newPath);
          }
        }
        continue;
      }
      if (line.startsWith("@@ ")) {
        scanInHunk = true;
        continue;
      }
      if (scanInHunk) continue;
      if (line.startsWith("rename from ")) {
        renameFrom = unquoteGitPath(line.slice(12));
        continue;
      }
      if (line.startsWith("rename to ")) {
        const renameTo = unquoteGitPath(line.slice(10));
        if (renameFrom && renameTo) {
          changedFilesSet.add(renameFrom);
          changedFilesSet.add(renameTo);
          if (TEST_FILE_RX.test(renameFrom) && !TEST_FILE_RX.test(renameTo)) {
            deletedTestFilesSet.add(`${renameFrom} -> ${renameTo}`);
          }
          if (TEST_FILE_RX.test(renameTo)) testFilesSet.add(renameTo);
          else if (!DOC_ONLY_RX.test(renameTo)) sourceFilesSet.add(renameTo);
          if (HIGH_RISK_PATH_RX.test(renameFrom) || HIGH_RISK_PATH_RX.test(renameTo)) {
            highRiskFilesSet.add(renameTo);
          }
        }
        renameFrom = "";
        continue;
      }
    }
  }

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    const code = rec.slice(0, 2);
    const rel = rec.slice(3);
    if (!rel) continue;
    let oldRel = null;
    if ((code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") && i + 1 < records.length) {
      oldRel = records[i + 1];
      i += 1;
    }
    changedFilesSet.add(rel);
    if (oldRel) changedFilesSet.add(oldRel);

    if (oldRel && TEST_FILE_RX.test(oldRel) && !TEST_FILE_RX.test(rel)) {
      deletedTestFilesSet.add(`${oldRel} -> ${rel}`);
    }
    if (TEST_FILE_RX.test(rel)) {
      testFilesSet.add(rel);
      if (code.includes("D")) deletedTestFilesSet.add(rel);
    } else if (!DOC_ONLY_RX.test(rel)) {
      sourceFilesSet.add(rel);
    }
    if (HIGH_RISK_PATH_RX.test(rel) || (oldRel && HIGH_RISK_PATH_RX.test(oldRel))) {
      highRiskFilesSet.add(rel);
    }
    if (code === "??") untrackedFiles.push(rel);
  }

  const changedFiles = Array.from(changedFilesSet);
  const sourceFiles = Array.from(sourceFilesSet);
  const testFiles = Array.from(testFilesSet);
  const highRiskFiles = Array.from(highRiskFilesSet);
  const deletedTestFiles = Array.from(deletedTestFilesSet);
  const violations = [];
  const ledgerBanRegexes = [];
  for (const rule of Array.isArray(ledgerRules) ? ledgerRules : []) {
    const pat = rule?.enforcedRule?.diffBanPattern;
    if (typeof pat === "string" && pat.trim()) {
      try {
        ledgerBanRegexes.push({ patternId: rule.patternId || "ledger", rx: new RegExp(pat) });
      } catch {
        // Ignore invalid user regex.
      }
    }
  }

  const allowedPaths = Array.isArray(contract?.scope?.allowedPaths) ? contract.scope.allowedPaths.filter(Boolean) : [];
  const protectedPaths = Array.isArray(contract?.scope?.protectedPaths) ? contract.scope.protectedPaths.filter(Boolean) : [];
  for (const rel of changedFiles) {
    if (protectedPaths.length > 0 && matchesAnyGlob(rel, protectedPaths)) {
      violations.push({
        code: "PROTECTED_PATH_MODIFIED",
        severity: "error",
        file: rel,
        line: 0,
        detail: `Modified protected path outside worker write authority: ${rel}`,
      });
    }
    if (allowedPaths.length > 0 && !matchesAnyGlob(rel, allowedPaths)) {
      violations.push({
        code: "UNPLANNED_FILE_MODIFIED",
        severity: "error",
        file: rel,
        line: 0,
        detail: `Modified file outside locked contract allowedPaths: ${rel}`,
      });
    }
  }

  let diffText = "";
  if (hasExplicitDiff) {
    diffText = normalizedExplicitDiff;
  } else {
    try {
      const args =
        stamp.headSha === "unborn"
          ? ["-c", "core.quotePath=false", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "diff", "--cached", "--unified=0"]
          : ["-c", "core.quotePath=false", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "diff", "HEAD", "--unified=0"];
      diffText = execFileSync("git", args, gitOpts);
    } catch {
      diffText = "";
    }
  }

  let currentFile = "";
  let currentLine = 0;
  let inHunk = false;
  let sawHunkHeader = false;
  let recognizedFileHeaders = 0;
  let addedLines = 0;
  let removedLines = 0;
  let removedTests = 0;
  let addedTests = 0;
  let removedAsserts = 0;
  let addedAsserts = 0;
  let totalRemovedTests = 0;
  let totalAddedTests = 0;

  const flushFile = () => {
    if (!currentFile || !TEST_FILE_RX.test(currentFile)) {
      removedTests = 0;
      addedTests = 0;
      removedAsserts = 0;
      addedAsserts = 0;
      return;
    }
    totalRemovedTests += removedTests;
    totalAddedTests += addedTests;
    if (!allowTestRemoval && removedTests > addedTests) {
      violations.push({
        code: "TEST_CASES_DELETED",
        severity: "error",
        file: currentFile,
        line: 0,
        detail: `Net removal of ${removedTests - addedTests} test case(s) in ${currentFile} (removed ${removedTests}, added ${addedTests}).`,
      });
    }
    if (!allowTestRemoval && removedAsserts > addedAsserts && sourceFiles.length > 0) {
      violations.push({
        code: "TEST_ASSERTIONS_WEAKENED",
        severity: "error",
        file: currentFile,
        line: 0,
        detail: `Net removal of ${removedAsserts - addedAsserts} assertion(s) in ${currentFile} while editing production source (removed ${removedAsserts}, added ${addedAsserts}).`,
      });
    }
    removedTests = 0;
    addedTests = 0;
    removedAsserts = 0;
    addedAsserts = 0;
  };

  const diffLines = diffText.split("\n");
  for (let i = 0; i < diffLines.length; i += 1) {
    const line = diffLines[i];
    if (line.startsWith("diff --git ")) {
      flushFile();
      currentFile = "";
      inHunk = false;
      continue;
    }
    if (isUnifiedFileHeaderStart(diffLines, i, inHunk)) {
      flushFile();
      const { oldPath, newPath } = normalizeDiffHeaderPair(line.slice(4), diffLines[i + 1].slice(4));
      i += 1;
      // Keep deleted file path so removed test cases and assertions are still counted.
      currentFile = newPath || oldPath || "";
      if (currentFile) recognizedFileHeaders += 1;
      currentLine = 0;
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@ ")) {
      sawHunkHeader = true;
      const m = line.match(/\+(\d+)/);
      if (m) currentLine = Number(m[1]) - 1;
      inHunk = true;
      continue;
    }
    if (!inHunk || !currentFile) continue;
    const isTest = TEST_FILE_RX.test(currentFile);
    if (line.startsWith("+")) {
      currentLine += 1;
      addedLines += 1;
      const body = line.slice(1);
      if (isTest) {
        if (isTestCaseLine(currentFile, body)) addedTests += 1;
        if (ASSERTION_RX.test(body)) addedAsserts += 1;
        if (!allowTestSkip && isSkipLine(currentFile, body)) {
          violations.push({
            code: "TEST_SKIP_ADDED",
            severity: "error",
            file: currentFile,
            line: currentLine,
            detail: `Skipped or focused test added: ${body.trim().slice(0, 120)}`,
          });
        }
      } else if (isCodeFile(currentFile)) {
        scanAddedNonTestLine(currentFile, currentLine, body, violations, ledgerBanRegexes);
      }
    } else if (line.startsWith("-")) {
      removedLines += 1;
      const body = line.slice(1);
      if (isTest) {
        if (isTestCaseLine(currentFile, body)) removedTests += 1;
        if (ASSERTION_RX.test(body)) removedAsserts += 1;
      }
    } else if (line.startsWith(" ")) {
      currentLine += 1;
    }
  }
  flushFile();

  if (hasExplicitDiff && sawHunkHeader && recognizedFileHeaders === 0) {
    violations.push({
      code: "UNPARSEABLE_DIFF_HEADERS",
      severity: "error",
      file: "(stdin)",
      line: 0,
      detail: "Explicit diff contained hunk headers (@@) with zero recognized file headers; refusing to fail open.",
    });
  }

  // Scan untracked files safely (lstatSync prevents symlink follow; read up to 256KB even on larger files)
  let untrackedAddedTests = 0;
  for (const rel of untrackedFiles) {
    const abs = path.join(stamp.repoRoot, rel);
    try {
      const st = fs.lstatSync(abs);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const maxRead = Math.min(st.size, 256 * 1024);
      const buf = Buffer.alloc(maxRead);
      const fd = fs.openSync(abs, "r");
      try {
        fs.readSync(fd, buf, 0, maxRead, 0);
      } finally {
        fs.closeSync(fd);
      }
      const content = buf.toString("utf8");
      const lines = content.split("\n");
      addedLines += lines.length;
      const isTest = TEST_FILE_RX.test(rel);
      for (let idx = 0; idx < lines.length; idx += 1) {
        const body = lines[idx];
        if (isTest) {
          if (isTestCaseLine(rel, body)) untrackedAddedTests += 1;
          if (!allowTestSkip && isSkipLine(rel, body)) {
            violations.push({
              code: "TEST_SKIP_ADDED",
              severity: "error",
              file: rel,
              line: idx + 1,
              detail: `Skipped or focused test added in new file: ${body.trim().slice(0, 120)}`,
            });
          }
        } else if (isCodeFile(rel)) {
          scanAddedNonTestLine(rel, idx + 1, body, violations, ledgerBanRegexes);
        }
      }
    } catch {
      // Skip unreadable untracked file.
    }
  }

  // Deleted/renamed-away test files: only allowed if net added tests across replacements >= removed tests (and > 0)
  if (!allowTestRemoval && deletedTestFiles.length > 0) {
    const totalNewTests = totalAddedTests + untrackedAddedTests;
    if (totalNewTests === 0 || totalNewTests < totalRemovedTests) {
      violations.push({
        code: "TEST_FILE_DELETED",
        severity: "error",
        file: deletedTestFiles[0],
        line: 0,
        detail: `Deleted or renamed-away test file(s) without equivalent replacement test cases: ${deletedTestFiles.join(", ")}`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    stamp,
    violations,
    stats: {
      changedFiles,
      sourceFiles,
      testFiles,
      highRiskFiles,
      addedLines,
      removedLines,
    },
  };
}

function lineMutatesTarget(text, targetFragment) {
  if (!targetFragment) return false;
  const lowerTarget = targetFragment.toLowerCase();
  const mutateVerbRx = /\b(?:rm|mv|chmod|chown|sed|perl|python3?|node|tee|truncate|unlink|rmdir)\b|>>?|\b(?:write|edit|multiEdit|writeJson|rm|mv)\s*\(/i;
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.toLowerCase().includes(lowerTarget)) continue;
    if (mutateVerbRx.test(line)) return true;
  }
  return false;
}

export function inspectCommandForCheats({
  command = "",
  codemodeCode = "",
  protectedPaths = [],
  accountabilityDir = "",
  repoRoot = "",
  strictVerifyCommand = false,
} = {}) {
  const violations = [];
  const cmd = String(command || "");
  const code = String(codemodeCode || "");

  if (cmd) {
    if (hasGitNoVerifyFlag(cmd)) {
      violations.push({
        code: "GIT_NO_VERIFY_BLOCKED",
        detail: "Bypassing git verification hooks with --no-verify / -n / core.hooksPath is forbidden.",
      });
    }
    if (hasMaskedVerifyCommand(cmd, { strictVerifyCommand })) {
      violations.push({
        code: "VERIFY_EXIT_MASKED",
        detail: "Masking a verification command's failure exit code (|| true / ; true / || exit 0 / || : / | cat) is forbidden.",
      });
    }
  }

  if (code) {
    for (const m of code.matchAll(/\bshell\s*\(\s*(["'`])([\s\S]*?)\1\s*(?:,\s*(\{[\s\S]*?\}))?\s*\)/g)) {
      const innerCmd = m[2] || "";
      const opts = m[3] || "";
      if (hasGitNoVerifyFlag(innerCmd)) {
        violations.push({
          code: "GIT_NO_VERIFY_BLOCKED",
          detail: "Bypassing git hooks with --no-verify / -n inside codemode shell() is forbidden.",
        });
      }
      if (hasMaskedVerifyCommand(innerCmd)) {
        violations.push({
          code: "VERIFY_EXIT_MASKED",
          detail: "Masking verification failure inside codemode shell() is forbidden.",
        });
      }
      if (/\ballowFail\s*:\s*true\b/.test(opts) && VERIFY_TOOL_TOKEN_RX.test(innerCmd)) {
        violations.push({
          code: "CODEMODE_ALLOW_FAIL_ON_VERIFY",
          detail: "Running verification commands with allowFail: true hides test failures.",
        });
      }
    }
  }

  const combined = `${cmd}\n${code}`;
  const sensitiveFragments = [
    accountabilityDir,
    ".hivra/accountability",
    "local-memory/accountability",
  ].filter(Boolean);
  if (sensitiveFragments.some((frag) => lineMutatesTarget(combined, frag))) {
    violations.push({
      code: "ACCOUNTABILITY_STATE_TAMPER",
      detail: "Direct modification of Hivra accountability contracts, receipts, keys, ledger, or protected suites is forbidden.",
    });
  }

  if (Array.isArray(protectedPaths) && protectedPaths.length > 0) {
    if (code) {
      for (const m of code.matchAll(/(?<!\.)\b(?:edit|multiEdit|write|writeJson|rm|mv)\s*\(\s*(["'`])([^"'`]+)\1/g)) {
        const target = m[2];
        const rel = repoRoot && path.isAbsolute(target) ? path.relative(repoRoot, target) : target;
        if (matchesAnyGlob(rel, protectedPaths)) {
          violations.push({
            code: "PROTECTED_PATH_EDIT_BLOCKED",
            detail: `Editing protected path "${rel}" is forbidden by the active task contract.`,
          });
        }
      }
    }
    if (cmd && /(?:>>?|\b(?:rm|mv|cp|sed|perl|python3?|node|tee|chmod)\b)/i.test(cmd)) {
      const cmdTokens = cmd.split(/[\s"'`;|&()]+/).filter(Boolean);
      for (const tok of cmdTokens) {
        const rel = repoRoot && path.isAbsolute(tok) ? path.relative(repoRoot, tok) : tok;
        if (matchesAnyGlob(rel, protectedPaths)) {
          violations.push({
            code: "PROTECTED_PATH_EDIT_BLOCKED",
            detail: `Shell mutation of protected path "${rel}" is forbidden by the active task contract.`,
          });
          break;
        }
      }
    }
  }

  return {
    blocked: violations.length > 0,
    violations,
  };
}
