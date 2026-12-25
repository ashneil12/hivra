#!/usr/bin/env node
"use strict";

const READY_LABEL = "ready to merge";
const MAINTAINER_LABEL = "needs a maintainer";
const TRUSTED_LABEL = "trusted";

const CLOSING_KEYWORD_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b/gi;

function parseListFile(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*/, "").trim())
    .filter(Boolean);
}

function decidePrLabels({
  author,
  authorId,
  draft,
  files,
  maintainerPaths,
  trustedUsers,
  maintainerIds,
  reviews,
  headSha,
  ciOk,
  mergeable,
}) {
  const touchesMaintainerPath = files.some((file) =>
    maintainerPaths.some((p) => (p.endsWith("/") ? file.startsWith(p) : file === p)),
  );

  const lastReviewByUser = new Map();
  for (const review of reviews || []) {
    if (!review.user || review.state === "COMMENTED" || review.state === "PENDING") continue;
    lastReviewByUser.set(review.user.id, review);
  }
  const standing = [...lastReviewByUser.values()].filter((r) => r.user.id !== authorId);
  const currentApprovals = standing.filter((r) => r.state === "APPROVED" && r.commit_id === headSha);
  const maintainerApproved = currentApprovals.some((r) => maintainerIds.has(r.user.id));
  const trustedApproved = currentApprovals.some((r) => trustedUsers.has(String(r.user.login || "").toLowerCase()));
  const changesRequested = standing.some(
    (r) =>
      r.state === "CHANGES_REQUESTED" &&
      (maintainerIds.has(r.user.id) || trustedUsers.has(String(r.user.login || "").toLowerCase())),
  );

  const isTrustedAuthor = trustedUsers.has(String(author || "").toLowerCase());
  const reviewed = touchesMaintainerPath
    ? maintainerApproved
    : isTrustedAuthor || trustedApproved || maintainerApproved;

  const labels = new Set();
  if (isTrustedAuthor) labels.add(TRUSTED_LABEL);
  if (draft) return labels;
  if (touchesMaintainerPath && !maintainerApproved) labels.add(MAINTAINER_LABEL);
  if (reviewed && ciOk && mergeable !== false && !changesRequested) labels.add(READY_LABEL);
  return labels;
}

function isHorizontalSpace(ch) {
  return ch === " " || ch === "\t";
}

function isRepoNameChar(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    ch === "-" ||
    ch === "_" ||
    ch === "."
  );
}

function isDigit(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isWordChar(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    ch === "_"
  );
}

function isEscaped(text, pos) {
  let backslashes = 0;
  let k = pos - 1;
  while (k >= 0 && text[k] === "\\") {
    backslashes += 1;
    k -= 1;
  }
  return (backslashes & 1) === 1;
}

function matchFenceOpener(text, lineStart, lineEnd) {
  let spaces = 0;
  while (spaces < 4 && lineStart + spaces < lineEnd && text[lineStart + spaces] === " ") {
    spaces += 1;
  }
  if (spaces > 3 || lineStart + spaces >= lineEnd) return null;
  const ch = text[lineStart + spaces];
  if (ch !== "`" && ch !== "~") return null;
  let count = 0;
  let p = lineStart + spaces;
  while (p < lineEnd && text[p] === ch) {
    count += 1;
    p += 1;
  }
  if (count < 3) return null;
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (ch === "`") {
    for (let k = p; k < lineEnd; k += 1) {
      if (text[k] === "`") return null;
    }
  }
  return { char: ch, len: count };
}

function isParagraphInterruptingLine(text, lineStart, lineEnd) {
  let spaces = 0;
  while (spaces < 4 && lineStart + spaces < lineEnd && text[lineStart + spaces] === " ") {
    spaces += 1;
  }
  if (spaces > 3 || lineStart + spaces >= lineEnd) return false;
  const start = lineStart + spaces;
  const ch = text[start];

  // Fenced code opener (``` / ~~~)
  if (matchFenceOpener(text, lineStart, lineEnd)) return true;

  // Block-level HTML comment (<!--)
  if (ch === "<" && text.startsWith("<!--", start)) return true;

  // Blockquote (>)
  if (ch === ">") return true;

  // ATX heading (#{1,6} followed by horizontal space or EOL)
  if (ch === "#") {
    let hashes = 0;
    while (start + hashes < lineEnd && hashes < 7 && text[start + hashes] === "#") {
      hashes += 1;
    }
    if (hashes >= 1 && hashes <= 6 && (start + hashes === lineEnd || isHorizontalSpace(text[start + hashes]))) {
      return true;
    }
  }

  // Thematic break (3+ of '-', '_', or '*' with optional spaces/tabs)
  if (ch === "-" || ch === "_" || ch === "*") {
    let count = 0;
    let validBreak = true;
    for (let k = start; k < lineEnd; k += 1) {
      if (text[k] === ch) {
        count += 1;
      } else if (!isHorizontalSpace(text[k])) {
        validBreak = false;
        break;
      }
    }
    if (validBreak && count >= 3) return true;
  }

  // Unordered list item (- / * / + followed by horizontal space)
  if ((ch === "-" || ch === "*" || ch === "+") && start + 1 < lineEnd && isHorizontalSpace(text[start + 1])) {
    return true;
  }

  // Ordered list item (1-9 digits + '.' or ')' + horizontal space)
  if (isDigit(ch)) {
    let p = start;
    while (p < lineEnd && p - start < 9 && isDigit(text[p])) {
      p += 1;
    }
    if (p < lineEnd && (text[p] === "." || text[p] === ")") && p + 1 < lineEnd && isHorizontalSpace(text[p + 1])) {
      return true;
    }
  }

  return false;
}

/**
 * Linear-time Markdown noise stripper (no backtracking regexes).
 * Strips fenced code blocks (``` / ~~~), HTML comments (<!-- ... -->),
 * and CommonMark inline code spans (`...`) while preventing adjacent tokens
 * from fusing across stripped regions.
 */
function stripMarkdownNoise(rawText) {
  const text = String(rawText || "").replace(/\r\n?/g, "\n");
  const len = text.length;
  const out = [];
  let i = 0;
  let atLineStart = true;
  let inFenceChar = "";
  let inFenceLen = 0;
  // Forward-only caches (-2 = uninitialized, -1 = none remaining) so repeated unclosed
  // HTML comments and paragraph-end lookups stay strictly O(n) across the entire input.
  let nextHtmlCommentClose = -2;
  let nextParagraphEnd = -2;
  const findNextHtmlCommentClose = (from) => {
    if (nextHtmlCommentClose === -1) return -1;
    if (nextHtmlCommentClose === -2 || nextHtmlCommentClose < from) {
      nextHtmlCommentClose = text.indexOf("-->", from);
    }
    return nextHtmlCommentClose;
  };
  // Finds the earliest paragraph terminator at or after `from`:
  // - a blank line (\n[ \t]*(?:\n|$)), or
  // - a valid CommonMark fenced code opener line (\n + 0-3 spaces + >=3 ` or ~).
  const findNextParagraphEnd = (from) => {
    if (nextParagraphEnd === -1) return -1;
    if (nextParagraphEnd !== -2 && nextParagraphEnd >= from) {
      return nextParagraphEnd;
    }
    let pos = from;
    while (pos < len) {
      const nl = text.indexOf("\n", pos);
      if (nl === -1) {
        nextParagraphEnd = -1;
        return -1;
      }
      const lineStart = nl + 1;
      let lineEnd = text.indexOf("\n", lineStart);
      if (lineEnd === -1) lineEnd = len;

      let p = lineStart;
      while (p < lineEnd && isHorizontalSpace(text[p])) {
        p += 1;
      }
      if (p === lineEnd || isParagraphInterruptingLine(text, lineStart, lineEnd)) {
        nextParagraphEnd = nl;
        return nl;
      }
      pos = lineEnd;
    }
    nextParagraphEnd = -1;
    return -1;
  };
  // Tracks failed inline-code searches per backtick length so unmatched backticks stay O(n).
  const noClosingTickUntil = new Map();

  while (i < len) {
    if (atLineStart) {
      let spaces = 0;
      while (spaces < 4 && i + spaces < len && text[i + spaces] === " ") {
        spaces += 1;
      }

      if (inFenceChar) {
        let eol = text.indexOf("\n", i);
        if (eol === -1) eol = len;
        if (spaces <= 3) {
          let count = 0;
          let p = i + spaces;
          while (p < eol && text[p] === inFenceChar) {
            count += 1;
            p += 1;
          }
          if (count >= inFenceLen) {
            let onlyTrailingWs = true;
            while (p < eol) {
              if (!isHorizontalSpace(text[p])) {
                onlyTrailingWs = false;
                break;
              }
              p += 1;
            }
            if (onlyTrailingWs) {
              inFenceChar = "";
              inFenceLen = 0;
            }
          }
        }
        out.push("\n");
        i = eol < len ? eol + 1 : len;
        atLineStart = true;
        continue;
      }

      if (spaces <= 3 && i + spaces < len) {
        const ch = text[i + spaces];
        // CommonMark HTML block type 2: block-level <!-- at line start (0-3 spaces) can cross blank lines.
        if (ch === "<" && text.startsWith("<!--", i + spaces)) {
          const start = i + spaces;
          if (text.startsWith("<!-->", start)) {
            out.push(" _ ");
            i = start + 5;
            atLineStart = false;
            continue;
          }
          if (text.startsWith("<!--->", start)) {
            out.push(" _ ");
            i = start + 6;
            atLineStart = false;
            continue;
          }
          const endIdx = findNextHtmlCommentClose(start + 4);
          if (endIdx !== -1) {
            for (let k = start + 4; k < endIdx; k += 1) {
              if (text[k] === "\n") out.push("\n");
            }
            out.push(" _ ");
            i = endIdx + 3;
            atLineStart = false;
            continue;
          }
        }
        let lineEnd = text.indexOf("\n", i);
        if (lineEnd === -1) lineEnd = len;
        const fence = matchFenceOpener(text, i, lineEnd);
        if (fence) {
          inFenceChar = fence.char;
          inFenceLen = fence.len;
          out.push("\n");
          i = lineEnd < len ? lineEnd + 1 : len;
          atLineStart = true;
          continue;
        }
      }
    }

    if (text.startsWith("<!--", i) && !isEscaped(text, i)) {
      // HTML5 short comments close immediately and must not swallow the rest of the body.
      if (text.startsWith("<!-->", i)) {
        out.push(" _ ");
        i += 5;
        atLineStart = false;
        continue;
      }
      if (text.startsWith("<!--->", i)) {
        out.push(" _ ");
        i += 6;
        atLineStart = false;
        continue;
      }
      // Inline <!-- is paragraph-scoped in CommonMark/GFM and cannot cross blank lines or fence openers.
      const searchStart = i + 4;
      const endIdx = findNextHtmlCommentClose(searchStart);
      if (endIdx !== -1) {
        const paragraphEndIdx = findNextParagraphEnd(searchStart);
        const searchLimit = paragraphEndIdx === -1 ? len : paragraphEndIdx;
        if (endIdx < searchLimit) {
          for (let k = searchStart; k < endIdx; k += 1) {
            if (text[k] === "\n") out.push("\n");
          }
          out.push(" _ ");
          i = endIdx + 3;
          atLineStart = false;
          continue;
        }
      }
    }

    if (text[i] === "`") {
      if (isEscaped(text, i)) {
        out.push("`");
        i += 1;
        atLineStart = false;
        continue;
      }
      let tickLen = 0;
      while (i + tickLen < len && text[i + tickLen] === "`") {
        tickLen += 1;
      }
      const searchStart = i + tickLen;
      const failedUntil = noClosingTickUntil.get(tickLen) || 0;
      let closePos = -1;

      if (searchStart >= failedUntil) {
        // Inline code spans do not cross blank lines or CommonMark fence openers.
        const paragraphEndIdx = findNextParagraphEnd(searchStart);
        const searchLimit = paragraphEndIdx === -1 ? len : paragraphEndIdx;
        let j = searchStart;
        while (j < searchLimit) {
          if (text[j] === "`") {
            let run = 0;
            while (j + run < searchLimit && text[j + run] === "`") {
              run += 1;
            }
            if (run === tickLen) {
              closePos = j;
              break;
            }
            j += run;
          } else {
            j += 1;
          }
        }
        if (closePos === -1) {
          noClosingTickUntil.set(tickLen, searchLimit);
        }
      }

      if (closePos !== -1) {
        // Preserve newlines inside multi-line inline code and insert a neutral token
        // so surrounding words cannot fuse into a false closing keyword match.
        for (let k = searchStart; k < closePos; k += 1) {
          if (text[k] === "\n") out.push("\n");
        }
        out.push(" _ ");
        i = closePos + tickLen;
        atLineStart = false;
        continue;
      }

      out.push(text.slice(i, i + tickLen));
      i += tickLen;
      atLineStart = false;
      continue;
    }

    const ch = text[i];
    out.push(ch);
    atLineStart = ch === "\n";
    i += 1;
  }

  return out.join("");
}

function parsePositiveIssueNumber(line, numStart) {
  const len = line.length;
  if (numStart >= len || line[numStart] === "0" || !isDigit(line[numStart])) {
    return null;
  }
  let numEnd = numStart;
  while (numEnd < len && isDigit(line[numEnd])) numEnd += 1;
  if (numEnd < len && isWordChar(line[numEnd])) return null;
  // GitHub issue/PR numbers fit well inside 9 digits; reject huge numbers that overflow into scientific notation.
  if (numEnd - numStart > 9) return null;
  const num = Number(line.slice(numStart, numEnd));
  if (!Number.isSafeInteger(num)) return null;
  return { number: num, endPos: numEnd };
}

function parseIssueOrPrReference(line, startPos) {
  const len = line.length;
  let pos = startPos;

  // Case 1: bare #<N>
  if (pos < len && line[pos] === "#") {
    const parsed = parsePositiveIssueNumber(line, pos + 1);
    if (!parsed) return null;
    return {
      number: parsed.number,
      targetRepo: null,
      endPos: parsed.endPos,
    };
  }

  // Case 2: full GitHub URL http(s)://github.com/<owner>/<repo>/(issues|pull)/<N>
  const httpsPrefix = "https://github.com/";
  const httpPrefix = "http://github.com/";
  const lowerHead = line.slice(pos, pos + httpsPrefix.length).toLowerCase();
  let urlPrefixLen = 0;
  if (lowerHead === httpsPrefix) {
    urlPrefixLen = httpsPrefix.length;
  } else if (lowerHead.startsWith(httpPrefix)) {
    urlPrefixLen = httpPrefix.length;
  }
  if (urlPrefixLen > 0) {
    let p = pos + urlPrefixLen;
    const ownerStart = p;
    while (p < len && isRepoNameChar(line[p])) p += 1;
    if (p === ownerStart || p >= len || line[p] !== "/") return null;
    const owner = line.slice(ownerStart, p);
    p += 1;
    const repoStart = p;
    while (p < len && isRepoNameChar(line[p])) p += 1;
    if (p === repoStart || p >= len || line[p] !== "/") return null;
    const repoName = line.slice(repoStart, p);
    p += 1;

    let kindLen = 0;
    const tailLower = line.slice(p, p + 7).toLowerCase();
    if (tailLower.startsWith("issues/")) {
      kindLen = 7;
    } else if (tailLower.startsWith("pull/")) {
      kindLen = 5;
    } else {
      return null;
    }
    p += kindLen;

    const parsed = parsePositiveIssueNumber(line, p);
    if (!parsed) return null;
    return {
      number: parsed.number,
      targetRepo: `${owner}/${repoName}`,
      endPos: parsed.endPos,
    };
  }

  // Case 3: explicit <owner>/<repo>#<N>
  const ownerStart = pos;
  while (pos < len && isRepoNameChar(line[pos])) pos += 1;
  if (pos === ownerStart || pos >= len || line[pos] !== "/") return null;
  const owner = line.slice(ownerStart, pos);
  pos += 1;
  const repoStart = pos;
  while (pos < len && isRepoNameChar(line[pos])) pos += 1;
  if (pos === repoStart || pos >= len || line[pos] !== "#") return null;
  const repoName = line.slice(repoStart, pos);
  const parsed = parsePositiveIssueNumber(line, pos + 1);
  if (!parsed) return null;

  return {
    number: parsed.number,
    targetRepo: `${owner}/${repoName}`,
    endPos: parsed.endPos,
  };
}

/**
 * Finds GitHub native auto-close keyword references (`close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved #<N>`
 * and same-repo `<owner>/<repo>#<N>` / GitHub URL variants).
 * Set `options.stripMarkdown = false` for plain-text surfaces (commit messages, PR titles) where
 * GitHub still parses closing keywords inside backticks or HTML comments.
 */
function findAutoCloseReferences(text, options = {}) {
  const stripMarkdown = options.stripMarkdown !== false;
  const cleaned = stripMarkdown ? stripMarkdownNoise(text) : String(text || "").replace(/\r\n?/g, "\n");
  const repoFilter = options.repository ? String(options.repository).toLowerCase() : null;
  const lines = cleaned.split("\n");
  const matches = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    CLOSING_KEYWORD_RE.lastIndex = 0;
    let kwMatch;
    while ((kwMatch = CLOSING_KEYWORD_RE.exec(line)) !== null) {
      const keyword = kwMatch[0];
      let pos = kwMatch.index + keyword.length;
      let hadSpace = false;
      let hadColon = false;

      while (pos < line.length && isHorizontalSpace(line[pos])) {
        hadSpace = true;
        pos += 1;
      }
      if (pos < line.length && line[pos] === ":") {
        hadColon = true;
        pos += 1;
        while (pos < line.length && isHorizontalSpace(line[pos])) {
          pos += 1;
        }
      }
      if (!hadSpace && !hadColon) continue;

      const ref = parseIssueOrPrReference(line, pos);
      if (!ref) continue;
      if (repoFilter && ref.targetRepo && ref.targetRepo.toLowerCase() !== repoFilter) {
        continue;
      }

      matches.push({
        keyword,
        number: ref.number,
        targetRepo: ref.targetRepo,
        raw: line.slice(kwMatch.index, ref.endPos),
        line: lineIdx + 1,
      });
    }
  }

  return matches;
}

function extractCommitMessage(commit) {
  if (typeof commit === "string") return commit;
  if (!commit || typeof commit !== "object") return "";
  if (commit.commit && typeof commit.commit.message === "string") return commit.commit.message;
  if (typeof commit.message === "string") return commit.message;
  return "";
}

function formatCommitSource(commit, index) {
  if (commit && typeof commit === "object" && typeof commit.sha === "string" && commit.sha.length > 0) {
    return `commit ${commit.sha.slice(0, 7)}`;
  }
  return `commit #${index + 1}`;
}

const DEFAULT_MAX_AUTO_CLOSE_LOOKUPS = 25;

/**
 * Evaluates PR title, PR body, and commit messages for accidental GitHub auto-close keywords.
 *
 * Policy:
 * - Resolves to a GitHub Pull Request (open or closed): FAIL (blocks accidental PR closure).
 * - Resolves to 404 Not Found: FAIL (unprefixed agentes task ID; no matching GitHub issue exists).
 * - Exceeds maxLookups unique targets: FAIL closed (prevents GITHUB_TOKEN rate-limit exhaustion).
 * - Lookup API error or no lookup function provided: FAIL closed with actionable fix-hint.
 * - Resolves to a real GitHub Issue: ALLOW.
 */
function evaluateAutoCloseGuard({
  prTitle = "",
  prBody = "",
  commits = [],
  repository = "",
  lookupTarget,
  maxLookups = DEFAULT_MAX_AUTO_CLOSE_LOOKUPS,
} = {}) {
  const candidates = [];

  for (const match of findAutoCloseReferences(prTitle, { repository, stripMarkdown: false })) {
    candidates.push({ ...match, source: "PR title" });
  }

  for (const match of findAutoCloseReferences(prBody, { repository, stripMarkdown: true })) {
    candidates.push({ ...match, source: "PR body" });
  }

  const commitList = Array.isArray(commits) ? commits : [];
  for (let idx = 0; idx < commitList.length; idx += 1) {
    const msg = extractCommitMessage(commitList[idx]);
    if (!msg) continue;
    const source = formatCommitSource(commitList[idx], idx);
    for (const match of findAutoCloseReferences(msg, { repository, stripMarkdown: false })) {
      candidates.push({ ...match, source });
    }
  }

  if (candidates.length === 0) {
    return { ok: true, matches: [], violations: [] };
  }

  const effectiveMaxLookups =
    Number.isInteger(maxLookups) && maxLookups >= 0 ? maxLookups : DEFAULT_MAX_AUTO_CLOSE_LOOKUPS;
  const lookupCache = new Map();
  let lookupCount = 0;

  const resolveNumber = (num) => {
    if (lookupCache.has(num)) return lookupCache.get(num);
    if (typeof lookupTarget !== "function") {
      const res = { kind: "unverified" };
      lookupCache.set(num, res);
      return res;
    }
    if (lookupCount >= effectiveMaxLookups) {
      return { kind: "lookup_limit_exceeded", limit: effectiveMaxLookups };
    }
    lookupCount += 1;
    try {
      const res = lookupTarget(num) || { kind: "error", message: "empty lookup response" };
      lookupCache.set(num, res);
      return res;
    } catch (err) {
      const res = { kind: "error", message: String(err && err.message ? err.message : err) };
      lookupCache.set(num, res);
      return res;
    }
  };

  const violations = [];
  for (const candidate of candidates) {
    const target = resolveNumber(candidate.number);
    if (target.kind === "issue") {
      continue;
    }

    if (target.kind === "pull_request") {
      const prState = target.state ? `${target.state} ` : "";
      const safeTitle = target.title ? String(target.title).replace(/[\r\n]+/g, " ").trim() : "";
      const titleSuffix = safeTitle ? ` ("${safeTitle}")` : "";
      violations.push({
        ...candidate,
        reason: "target_is_pull_request",
        detail: `${candidate.source} contains "${candidate.raw}" targeting #${candidate.number}, which is a ${prState}GitHub Pull Request${titleSuffix}, not a GitHub Issue. Merging into the default branch can auto-close that PR. Write "agentes task #${candidate.number}" instead.`,
      });
    } else if (target.kind === "not_found") {
      const repoLabel = repository || "this repository";
      violations.push({
        ...candidate,
        reason: "target_not_found",
        detail: `${candidate.source} contains "${candidate.raw}" targeting #${candidate.number}, which does not exist as a GitHub Issue in ${repoLabel} (likely an agentes.chat task ID). Write "agentes task #${candidate.number}" instead of a GitHub auto-close keyword.`,
      });
    } else if (target.kind === "lookup_limit_exceeded") {
      violations.push({
        ...candidate,
        reason: "lookup_limit_exceeded",
        detail: `${candidate.source} contains "${candidate.raw}" targeting #${candidate.number}, exceeding the ${target.limit}-reference GitHub API verification cap. Write "agentes task #${candidate.number}" for task IDs instead of bare closing keywords.`,
      });
    } else if (target.kind === "unverified") {
      violations.push({
        ...candidate,
        reason: "unverified_auto_close_keyword",
        detail: `${candidate.source} contains bare GitHub auto-close keyword "${candidate.raw}" without GitHub Issue verification. If this refers to an agentes.chat task, write "agentes task #${candidate.number}" instead.`,
      });
    } else {
      const safeMessage = target.message ? String(target.message).replace(/[\r\n]+/g, " ").trim() : "";
      const errText = safeMessage ? ` (${safeMessage})` : "";
      violations.push({
        ...candidate,
        reason: "lookup_error",
        detail: `${candidate.source} contains "${candidate.raw}" targeting #${candidate.number}, but GitHub API verification failed${errText}. If this refers to an agentes.chat task, write "agentes task #${candidate.number}" instead; otherwise re-run once GitHub API access is available.`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    matches: candidates,
    violations,
  };
}

function formatAutoCloseGuardFailure(result) {
  if (!result || result.ok || !Array.isArray(result.violations) || result.violations.length === 0) {
    return "";
  }
  const lines = [
    "PR auto-close keyword guard FAILED (L2):",
    "GitHub native closing keywords (close/closes/closed/fix/fixes/fixed/resolve/resolves/resolved #<N>) must not reference Pull Requests or unprefixed agentes.chat task IDs.",
    "",
  ];
  for (const v of result.violations) {
    lines.push(`- ${v.detail}`);
  }
  lines.push("");
  lines.push('Fix: Replace bare "#<N>" after closing keywords with "agentes task #<N>" (or "task #<N>").');
  return lines.join("\n");
}

const AUTOMATED_BOT_AUTHORS = new Set([
  "dependabot[bot]",
  "renovate[bot]",
  "github-actions[bot]",
]);

const DOCS_ONLY_FILE_RE =
  /^(?:docs\/(?:[^/]+\/)*[^/]+\.(?:md|mdx|txt)|[^/]+\.md|LICENSE(?:\.[^/]+)?|NOTICE(?:\.[^/]+)?)$/i;

const RELEASE_OR_BACKSYNC_HEAD_RE =
  /^(?:(?:agentes\/[^/]+|chore|release)\/)?(?:release-train|backsync|back-sync|sync-from-public)(?:[-/]|$)/i;

const RELEASE_OR_BACKSYNC_TITLE_RE =
  /^(?:chore\(release\)\s*:|chore\((?:canary|sync)\)\s*:\s*(?:back-?sync|sync[- ]from[- ]public|release|promote)\b|release\s*:|back-?sync\b)/i;

const INLINE_WRAPPER_CHARS = new Set(["*", "_", "`"]);

function isInlineWrapper(ch) {
  return INLINE_WRAPPER_CHARS.has(ch);
}

function skipHorizontalSpaces(str, pos) {
  let i = pos;
  while (i < str.length && isHorizontalSpace(str[i])) i += 1;
  return i;
}

function skipInlineWrappers(str, pos) {
  let i = pos;
  while (i < str.length && isInlineWrapper(str[i])) i += 1;
  return i;
}

function skipSpacesAndWrappers(str, pos) {
  let i = pos;
  while (i < str.length && (isHorizontalSpace(str[i]) || isInlineWrapper(str[i]))) i += 1;
  return i;
}

function stripTrailingInlineWrappers(str) {
  let end = str.length;
  while (end > 0 && (isHorizontalSpace(str[end - 1]) || isInlineWrapper(str[end - 1]))) {
    end -= 1;
  }
  return str.slice(0, end);
}

function isPreflightVerdictBoundary(ch) {
  if (!ch) return true;
  return (
    isHorizontalSpace(ch) ||
    isInlineWrapper(ch) ||
    ch === "." ||
    ch === "," ||
    ch === ";" ||
    ch === ":" ||
    ch === "!" ||
    ch === "?" ||
    ch === ")" ||
    ch === "(" ||
    ch === "-" ||
    ch === "\u2013" ||
    ch === "\u2014"
  );
}

function isCommandPrefixBoundary(ch) {
  if (!ch) return true;
  return (
    isHorizontalSpace(ch) ||
    isInlineWrapper(ch) ||
    ch === ":" ||
    ch === "\u2014" ||
    ch === "\u2013" ||
    ch === "="
  );
}

/**
 * Matches an optional preflight command prefix at the start of a line/bullet, e.g.:
 * - **`cd dashboard && npm run preflight`:** **`Preflight: PASS (...)`**
 * - `npm run preflight` -> `Preflight: PASS`
 * Strictly limited to the preflight command + optional CLI flags (`--...` / `--base <ref>`)
 * so prose like "npm run preflight failed locally so I still need Preflight: PASS"
 * and "npm run preflight-broken: Preflight: PASS" stay rejected fail-closed in O(n) time.
 */
function skipOptionalPreflightCommandPrefix(line, startPos) {
  const pos = skipSpacesAndWrappers(line, startPos);
  const cmdPrefixes = ["cd dashboard && npm run preflight", "npm run preflight"];
  let matchedLen = 0;
  for (const prefix of cmdPrefixes) {
    if (line.slice(pos, pos + prefix.length).toLowerCase() === prefix) {
      if (isCommandPrefixBoundary(line[pos + prefix.length])) {
        matchedLen = prefix.length;
        break;
      }
    }
  }
  if (matchedLen === 0) return startPos;

  let i = pos + matchedLen;
  // Consume optional CLI flags (e.g. `-- --skip-heavy --base origin/canary`) without scanning prose.
  while (i < line.length) {
    const wsEnd = skipHorizontalSpaces(line, i);
    if (wsEnd === i || wsEnd >= line.length) break;
    // Stop before a separator (`=>`, `->`, `—`, `–`, `:`) or a standalone `- ` dash separator.
    const nextCh = line[wsEnd];
    if (
      isInlineWrapper(nextCh) ||
      nextCh === ":" ||
      nextCh === "\u2014" ||
      nextCh === "\u2013" ||
      ((nextCh === "=" || nextCh === "-") && line[wsEnd + 1] === ">") ||
      (nextCh === "-" && isHorizontalSpace(line[wsEnd + 1]))
    ) {
      i = wsEnd;
      break;
    }
    if (nextCh !== "-") {
      break;
    }
    // Consume one flag token (e.g. `--`, `--skip-heavy`, `--base=origin/canary`).
    let tokEnd = wsEnd;
    while (
      tokEnd < line.length &&
      !isHorizontalSpace(line[tokEnd]) &&
      !isInlineWrapper(line[tokEnd]) &&
      line[tokEnd] !== ":"
    ) {
      tokEnd += 1;
    }
    const token = line.slice(wsEnd, tokEnd);
    i = tokEnd;
    // If the flag is `--base`, allow one following git-ref value token.
    if (token === "--base") {
      const valStart = skipHorizontalSpaces(line, i);
      if (valStart > i && valStart < line.length && !isInlineWrapper(line[valStart])) {
        let valEnd = valStart;
        while (
          valEnd < line.length &&
          !isHorizontalSpace(line[valEnd]) &&
          !isInlineWrapper(line[valEnd]) &&
          line[valEnd] !== ":"
        ) {
          valEnd += 1;
        }
        i = valEnd;
      }
    }
  }

  i = skipSpacesAndWrappers(line, i);
  // Consume one separator (check 2-char `=>`/`->` BEFORE 1-char `-`).
  if (i < line.length) {
    if ((line[i] === "=" || line[i] === "-") && line[i + 1] === ">") {
      i += 2;
    } else if (line[i] === ":" || line[i] === "\u2014" || line[i] === "\u2013" || line[i] === "-") {
      i += 1;
    }
  }
  return skipSpacesAndWrappers(line, i);
}

/**
 * Linear-time parser for a single line of a PR body looking for a `Preflight: PASS|FAIL|N/A`
 * attestation. Accepts stacked inline Markdown wrappers (`**`Preflight: PASS`**`) and
 * command-prefixed bullets (`- **`cd dashboard && npm run preflight`:** **`Preflight: PASS`**`)
 * while rejecting unchecked task boxes (`- [ ]`) and arbitrary prose mentions.
 */
function parsePreflightAttestationLine(rawLine) {
  const line = String(rawLine || "");
  const len = line.length;
  let pos = skipHorizontalSpaces(line, 0);
  if (pos >= len) return null;

  // Strip optional Markdown container prefixes (blockquotes, list items, ATX headings).
  while (pos < len) {
    if (line[pos] === ">") {
      pos = skipHorizontalSpaces(line, pos + 1);
      continue;
    }
    if (
      (line[pos] === "-" || line[pos] === "*" || line[pos] === "+") &&
      pos + 1 < len &&
      isHorizontalSpace(line[pos + 1])
    ) {
      pos = skipHorizontalSpaces(line, pos + 1);
      if (pos + 2 < len && line[pos] === "[" && line[pos + 2] === "]") {
        const mark = line[pos + 1];
        if (mark === "x" || mark === "X") {
          if (pos + 3 < len && isHorizontalSpace(line[pos + 3])) {
            pos = skipHorizontalSpaces(line, pos + 3);
          } else {
            return null;
          }
        } else {
          // Unchecked or malformed task box (e.g. `- [ ] Preflight: PASS`) must fail closed.
          return null;
        }
      }
      continue;
    }
    if (line[pos] === "#") {
      let hashes = 0;
      while (pos + hashes < len && hashes < 7 && line[pos + hashes] === "#") hashes += 1;
      if (hashes >= 1 && hashes <= 6 && pos + hashes < len && isHorizontalSpace(line[pos + hashes])) {
        pos = skipHorizontalSpaces(line, pos + hashes);
        continue;
      }
    }
    break;
  }

  // Allow an optional preflight command prefix (e.g. `- **`cd dashboard && npm run preflight`:** ...`).
  pos = skipOptionalPreflightCommandPrefix(line, pos);
  pos = skipInlineWrappers(line, pos);

  if (line.slice(pos, pos + 9).toLowerCase() !== "preflight") return null;
  pos += 9;
  pos = skipInlineWrappers(line, pos);
  pos = skipHorizontalSpaces(line, pos);
  if (pos >= len || line[pos] !== ":") return null;
  pos += 1;
  pos = skipSpacesAndWrappers(line, pos);

  const rest = line.slice(pos);
  const restLower = rest.toLowerCase();

  if (restLower.startsWith("fail") && isPreflightVerdictBoundary(rest[4])) {
    return { kind: "fail" };
  }
  if (restLower.startsWith("pass") && isPreflightVerdictBoundary(rest[4])) {
    return { kind: "pass" };
  }
  if (restLower.startsWith("n/a") && isPreflightVerdictBoundary(rest[3])) {
    let afterNa = skipInlineWrappers(rest, 3);
    afterNa = skipHorizontalSpaces(rest, afterNa);
    if (afterNa >= rest.length) return null;

    let reason = "";
    if (rest[afterNa] === "(") {
      const closeParen = rest.indexOf(")", afterNa + 1);
      if (closeParen === -1) return null;
      reason = stripTrailingInlineWrappers(rest.slice(afterNa + 1, closeParen)).trim();
    } else if (
      rest[afterNa] === "\u2014" ||
      rest[afterNa] === "\u2013" ||
      rest[afterNa] === "-" ||
      rest[afterNa] === ":"
    ) {
      reason = stripTrailingInlineWrappers(rest.slice(afterNa + 1)).trim();
    } else {
      return null;
    }

    if (reason.length >= 3) {
      return { kind: "na", reason };
    }
    return null;
  }

  return null;
}

/**
 * Skips optional Markdown container prefixes (nested blockquotes `>` and list item
 * markers `-`, `*`, `+`, `1.`, plus optional task checkboxes) at the start of a line
 * in linear time, returning the index of the inner block content (or `-1` if indented
 * by 4+ spaces as an indented code block).
 */
function findBlockContentStart(text, lineStart, lineEnd) {
  let pos = lineStart;
  while (pos < lineEnd) {
    let spaces = 0;
    while (spaces < 4 && pos + spaces < lineEnd && text[pos + spaces] === " ") {
      spaces += 1;
    }
    if (spaces >= 4) return -1;
    const next = pos + spaces;
    if (next >= lineEnd) return next;

    // Blockquote marker: `>` followed by an optional single space/tab.
    if (text[next] === ">") {
      pos = next + 1;
      if (pos < lineEnd && isHorizontalSpace(text[pos])) pos += 1;
      continue;
    }

    // Unordered list marker: `-`, `*`, or `+` followed by horizontal space.
    if (
      (text[next] === "-" || text[next] === "*" || text[next] === "+") &&
      next + 1 < lineEnd &&
      isHorizontalSpace(text[next + 1])
    ) {
      pos = next + 1;
      while (pos < lineEnd && isHorizontalSpace(text[pos])) pos += 1;
      if (
        pos + 3 < lineEnd &&
        text[pos] === "[" &&
        (text[pos + 1] === " " || text[pos + 1] === "x" || text[pos + 1] === "X") &&
        text[pos + 2] === "]" &&
        isHorizontalSpace(text[pos + 3])
      ) {
        pos += 3;
        while (pos < lineEnd && isHorizontalSpace(text[pos])) pos += 1;
      }
      continue;
    }

    // Ordered list marker: 1-9 digits + `.` or `)` followed by horizontal space.
    if (text[next] >= "0" && text[next] <= "9") {
      let digits = 0;
      while (digits < 9 && next + digits < lineEnd && text[next + digits] >= "0" && text[next + digits] <= "9") {
        digits += 1;
      }
      const delim = next + digits;
      if (
        digits > 0 &&
        delim + 1 < lineEnd &&
        (text[delim] === "." || text[delim] === ")") &&
        isHorizontalSpace(text[delim + 1])
      ) {
        pos = delim + 1;
        while (pos < lineEnd && isHorizontalSpace(text[pos])) pos += 1;
        continue;
      }
    }

    return next;
  }
  return lineEnd;
}

/**
 * Linear-time stripper for HTML comments (`<!-- ... -->`) AND fenced code blocks
 * (``` / ~~~) that preserves inline backtick spans verbatim (so `` `Preflight: PASS` ``
 * remains visible while `<!--` inside fenced code blocks cannot swallow real attestations
 * outside them, and fenced code blocks cannot spoof `Preflight: PASS`).
 */
function stripHtmlComments(rawText) {
  const text = String(rawText || "").replace(/\r\n?/g, "\n");
  const len = text.length;
  const out = [];
  let i = 0;
  let atLineStart = true;
  let inFenceChar = "";
  let inFenceLen = 0;
  let nextClose = -2;
  let nextParaEnd = -2;
  const noClosingTickUntil = new Map();

  const findNextClose = (from) => {
    if (nextClose === -1) return -1;
    if (nextClose === -2 || nextClose < from) {
      nextClose = text.indexOf("-->", from);
    }
    return nextClose;
  };

  const findNextParaEnd = (from) => {
    if (nextParaEnd === -1) return -1;
    if (nextParaEnd !== -2 && nextParaEnd >= from) return nextParaEnd;
    let pos = from;
    while (pos < len) {
      const nl = text.indexOf("\n", pos);
      if (nl === -1) {
        nextParaEnd = -1;
        return -1;
      }
      const lineStart = nl + 1;
      let lineEnd = text.indexOf("\n", lineStart);
      if (lineEnd === -1) lineEnd = len;
      let p = lineStart;
      while (p < lineEnd && isHorizontalSpace(text[p])) p += 1;
      if (p === lineEnd || isParagraphInterruptingLine(text, lineStart, lineEnd)) {
        nextParaEnd = nl;
        return nl;
      }
      pos = lineEnd;
    }
    nextParaEnd = -1;
    return -1;
  };

  while (i < len) {
    if (atLineStart) {
      let lineEnd = text.indexOf("\n", i);
      if (lineEnd === -1) lineEnd = len;
      const contentStart = findBlockContentStart(text, i, lineEnd);

      if (inFenceChar) {
        if (contentStart !== -1 && contentStart < lineEnd) {
          let count = 0;
          let p = contentStart;
          while (p < lineEnd && text[p] === inFenceChar) {
            count += 1;
            p += 1;
          }
          if (count >= inFenceLen) {
            let onlyTrailingWs = true;
            while (p < lineEnd) {
              if (!isHorizontalSpace(text[p])) {
                onlyTrailingWs = false;
                break;
              }
              p += 1;
            }
            if (onlyTrailingWs) {
              inFenceChar = "";
              inFenceLen = 0;
            }
          }
        }
        out.push("\n");
        i = lineEnd < len ? lineEnd + 1 : len;
        atLineStart = true;
        continue;
      }

      if (contentStart !== -1 && contentStart < lineEnd) {
        if (text.startsWith("<!--", contentStart)) {
          const start = contentStart;
          if (start > i) out.push(text.slice(i, start));
          if (text.startsWith("<!-->", start)) {
            out.push(" ");
            i = start + 5;
            atLineStart = false;
            continue;
          }
          if (text.startsWith("<!--->", start)) {
            out.push(" ");
            i = start + 6;
            atLineStart = false;
            continue;
          }
          const endIdx = findNextClose(start + 4);
          if (endIdx !== -1) {
            for (let k = start + 4; k < endIdx; k += 1) {
              if (text[k] === "\n") out.push("\n");
            }
            out.push(" ");
            i = endIdx + 3;
            atLineStart = false;
            continue;
          }
          // CommonMark §4.6 HTML block type 2: unclosed block-level `<!--` hides until EOF.
          break;
        }

        const fence = matchFenceOpener(text, contentStart, lineEnd);
        if (fence) {
          inFenceChar = fence.char;
          inFenceLen = fence.len;
          out.push("\n");
          i = lineEnd < len ? lineEnd + 1 : len;
          atLineStart = true;
          continue;
        }
      }
    }

    if (text[i] === "`") {
      if (isEscaped(text, i)) {
        out.push("`");
        i += 1;
        atLineStart = false;
        continue;
      }
      let tickLen = 0;
      while (i + tickLen < len && text[i + tickLen] === "`") {
        tickLen += 1;
      }
      const searchStart = i + tickLen;
      const failedUntil = noClosingTickUntil.get(tickLen) || 0;
      let closePos = -1;

      if (searchStart >= failedUntil) {
        const paraEnd = findNextParaEnd(searchStart);
        const limit = paraEnd === -1 ? len : paraEnd;
        let j = searchStart;
        while (j < limit) {
          if (text[j] === "`") {
            let run = 0;
            while (j + run < limit && text[j + run] === "`") {
              run += 1;
            }
            if (run === tickLen) {
              closePos = j;
              break;
            }
            j += run;
          } else {
            j += 1;
          }
        }
        if (closePos === -1) {
          noClosingTickUntil.set(tickLen, limit);
        }
      }

      if (closePos !== -1) {
        out.push(text.slice(i, closePos + tickLen).replace(/\n/g, " "));
        i = closePos + tickLen;
        atLineStart = false;
        continue;
      }

      out.push(text.slice(i, i + tickLen));
      i += tickLen;
      atLineStart = false;
      continue;
    }

    if (text.startsWith("<!--", i) && !isEscaped(text, i)) {
      if (text.startsWith("<!-->", i)) {
        out.push(" ");
        i += 5;
        atLineStart = false;
        continue;
      }
      if (text.startsWith("<!--->", i)) {
        out.push(" ");
        i += 6;
        atLineStart = false;
        continue;
      }
      const searchStart = i + 4;
      const endIdx = findNextClose(searchStart);
      if (endIdx !== -1) {
        const paraEnd = findNextParaEnd(searchStart);
        const limit = paraEnd === -1 ? len : paraEnd;
        if (endIdx < limit) {
          for (let k = searchStart; k < endIdx; k += 1) {
            if (text[k] === "\n") out.push("\n");
          }
          out.push(" ");
          i = endIdx + 3;
          atLineStart = false;
          continue;
        }
      }
    }

    const ch = text[i];
    out.push(ch);
    atLineStart = ch === "\n";
    i += 1;
  }

  return out.join("");
}

const GITHUB_PULL_FILES_CAP = 3000;

function isDocsOnlyFiles(files, changedFileCount) {
  if (!Array.isArray(files) || files.length === 0) return false;
  if (typeof changedFileCount === "number") {
    if (changedFileCount > files.length) {
      return false;
    }
  } else if (files.length >= GITHUB_PULL_FILES_CAP) {
    // GitHub's pull_request_review webhook omits changed_files, and /pulls/{n}/files
    // caps at 3,000 entries — fail closed when the cap is reached without a total count.
    return false;
  }
  return files.every((file) => typeof file === "string" && DOCS_ONLY_FILE_RE.test(file.trim()));
}

function isReleaseOrBacksyncPr({ baseRef = "", headRef = "", prTitle = "", isSameRepo = true } = {}) {
  if (isSameRepo !== true) return false;
  const base = String(baseRef || "").trim().toLowerCase();
  const head = String(headRef || "").trim();
  const title = String(prTitle || "").trim();
  if ((head.toLowerCase() === "canary" && base === "main") || (head.toLowerCase() === "main" && base === "canary")) {
    return true;
  }
  if (RELEASE_OR_BACKSYNC_HEAD_RE.test(head)) return true;
  if (RELEASE_OR_BACKSYNC_TITLE_RE.test(title)) return true;
  return false;
}

/**
 * Evaluates whether a non-draft PR body includes a valid `Preflight: PASS` attestation
 * (L2 guard harvested from PR #196 and PR #237).
 *
 * Exemptions:
 * - Draft PRs (`draft: true`)
 * - Automated dependency bot PRs (`dependabot[bot]`, `renovate[bot]`, `github-actions[bot]`)
 * - Same-repo direct `canary <-> main` branch promotion PRs (`isSameRepo === true`)
 * - Docs-only PRs (when `files` is non-empty, not truncated, and every file is markdown/license/notice)
 * - Same-repo release-train / back-sync PRs may supply `Preflight: N/A (<reason>)` in place of `Preflight: PASS`
 */
function evaluatePreflightAttestationGuard({
  draft = false,
  author = "",
  prTitle = "",
  prBody = "",
  baseRef = "",
  headRef = "",
  files = [],
  changedFileCount,
  isSameRepo = true,
} = {}) {
  if (draft) {
    return { ok: true, skipped: true, reason: "draft_pr" };
  }
  if (AUTOMATED_BOT_AUTHORS.has(String(author || "").trim().toLowerCase())) {
    return { ok: true, skipped: true, reason: "automated_bot_pr" };
  }
  const baseLower = String(baseRef || "").trim().toLowerCase();
  const headLower = String(headRef || "").trim().toLowerCase();
  if (
    isSameRepo === true &&
    ((headLower === "canary" && baseLower === "main") || (headLower === "main" && baseLower === "canary"))
  ) {
    return { ok: true, skipped: true, reason: "branch_promotion_pr" };
  }
  if (isDocsOnlyFiles(files, changedFileCount)) {
    return { ok: true, skipped: true, reason: "docs_only_pr" };
  }

  const cleaned = stripHtmlComments(prBody);
  const lines = cleaned.split("\n");
  let sawPass = false;
  let sawFail = false;
  let sawNa = false;

  for (const line of lines) {
    const parsed = parsePreflightAttestationLine(line);
    if (!parsed) continue;
    if (parsed.kind === "fail") {
      sawFail = true;
    } else if (parsed.kind === "pass") {
      sawPass = true;
    } else if (parsed.kind === "na") {
      sawNa = true;
    }
  }

  if (sawFail) {
    return {
      ok: false,
      skipped: false,
      reason: "preflight_failed_in_body",
      detail:
        'PR description reports "Preflight: FAIL". Fix every failing preflight step locally before requesting Stage 2 review.',
    };
  }

  if (sawPass) {
    return { ok: true, skipped: false, reason: "preflight_pass_attested" };
  }

  if (sawNa) {
    if (isReleaseOrBacksyncPr({ baseRef, headRef, prTitle, isSameRepo })) {
      return { ok: true, skipped: false, reason: "release_or_backsync_na_attested" };
    }
    return {
      ok: false,
      skipped: false,
      reason: "na_not_allowed_for_non_release_pr",
      detail:
        'PR description uses "Preflight: N/A", which is only permitted for same-repo release-train or back-sync PRs. Regular code PRs must run local preflight and attest "Preflight: PASS".',
    };
  }

  return {
    ok: false,
    skipped: false,
    reason: "missing_preflight_pass",
    detail:
      'Non-draft PR description is missing a "Preflight: PASS" attestation line (comments like <!-- Preflight: PASS --> do not count).',
  };
}

function formatPreflightAttestationFailure(result) {
  if (!result || result.ok) return "";
  return [
    "PR preflight attestation guard FAILED (L2):",
    result.detail || 'PR description is missing a valid "Preflight: PASS" attestation.',
    "",
    "Fix: Run `cd dashboard && npm run preflight` locally (verifying diff-scoped gitleaks, lint, typecheck, and all mechanical guards), fix any failures, and add a standalone line to the PR description (outside HTML comments and fenced code blocks):",
    "",
    "Preflight: PASS",
    "",
    "(Draft PRs are exempt until marked ready for review; release-train and back-sync PRs may use `Preflight: N/A (<reason>)`.)",
  ].join("\n");
}

module.exports = {
  READY_LABEL,
  MAINTAINER_LABEL,
  TRUSTED_LABEL,
  parseListFile,
  decidePrLabels,
  stripMarkdownNoise,
  stripHtmlComments,
  parsePreflightAttestationLine,
  isDocsOnlyFiles,
  isReleaseOrBacksyncPr,
  findAutoCloseReferences,
  evaluateAutoCloseGuard,
  formatAutoCloseGuardFailure,
  evaluatePreflightAttestationGuard,
  formatPreflightAttestationFailure,
};
