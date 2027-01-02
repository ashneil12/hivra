"use strict";

/**
 * Zero-dependency, length-preserving JS/TS/JSX lexical scanner for `pr-bloat-ratchet.cjs` (#1870).
 * Returns `{ codeWithoutComments, codeWithoutStrings }` with 1:1 character offsets (preserving newlines).
 */

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return", "throw", "break", "continue", "debugger", "case", "default", "in",
  "typeof", "void", "delete", "new", "else", "do", "yield", "await",
]);

const PAREN_REGEX_KEYWORDS = new Set(["if", "while", "for", "with"]);
const NON_APOSTROPHE_PREV_WORDS = new Set([
  ...REGEX_PRECEDING_KEYWORDS, "import", "from", "export", "as", "satisfies", "extends", "implements", "of",
]);
const POST_REGEX_ALLOWED_WORDS = new Set(["in", "instanceof", "as", "satisfies", "of"]);

const REGEX_PRECEDING_CHARS = new Set([
  "(", "[", "{", ",", ";", ":", "=", "!", "?", "&", "|", "^", "~", "+", "-", "*", "%", "<", ">",
]);

function maskKeepingNewlines(slice) {
  let out = "";
  for (let k = 0; k < slice.length; k += 1) {
    out += slice[k] === "\n" ? "\n" : " ";
  }
  return out;
}

function findUnbalancedQuote(fragment) {
  let open = "";
  for (let k = 0; k < fragment.length; k += 1) {
    const c = fragment[k];
    if (c === "\\") {
      k += 1;
      continue;
    }
    if (open) {
      if (c === open) open = "";
    } else if (c === "'" || c === '"' || c === "`") {
      open = c;
    }
  }
  return open;
}

function hasNonQuantifierBraceExpr(body) {
  let j = 0;
  while (j < body.length) {
    const c = body[j];
    if (c === "\\") {
      // Skip escaped char, plus `\p{...}` / `\P{...}` / `\u{...}` property/codepoint escapes
      const escaped = body[j + 1];
      if ((escaped === "p" || escaped === "P" || escaped === "u") && body[j + 2] === "{") {
        const closeIdx = body.indexOf("}", j + 3);
        if (closeIdx !== -1) {
          j = closeIdx + 1;
          continue;
        }
      }
      j += 2;
      continue;
    }
    if (c === "{") {
      const closeIdx = body.indexOf("}", j + 1);
      if (closeIdx !== -1) {
        const inner = body.slice(j + 1, closeIdx);
        if (!/^\d+(?:,\d*)?$/.test(inner)) {
          return true;
        }
        j = closeIdx + 1;
        continue;
      }
    }
    j += 1;
  }
  return false;
}

function scanJsTsSource(source, filePath = "test.ts") {
  const text = String(source || "");
  const isJsx = /\.[jt]sx$/i.test(String(filePath || ""));
  const len = text.length;
  const templateBraceStack = [];
  const parenRegexStack = [];
  let outNoComments = "";
  let outNoStrings = "";
  let i = 0;
  let lastWord = "";
  let canStartRegex = true;
  let regexPositionIsAmbiguous = false;
  let regexAfterGt = false;
  let justClosedBrace = false;
  let canPostfixBang = false;
  let afterDot = false;
  let jsxTextQuoteSkipIdx = -1;
  let noCloseBracketFrom = -1;
  let noCloseBracketLineEnd = -1;
  let cachedBracketStart = -1;
  let cachedBracketEnd = -1;
  let noSlashFrom = -1;
  let noSlashLineEnd = -1;
  let cachedNextSlashFrom = -1;
  let cachedNextSlashAt = -1;

  const noClosingQuoteUntil = { "'": -1, '"': -1 };
  const hasClosingQuoteOnLine = (startIdx, quote) => {
    if (startIdx < noClosingQuoteUntil[quote]) return false;
    let j = startIdx + 1;
    while (j < len && text[j] !== "\n") {
      if (text[j] === "\\") { j += 2; continue; }
      if (text[j] === quote) return true;
      j += 1;
    }
    noClosingQuoteUntil[quote] = j;
    return false;
  };

  const isJsxOpenTagAtEndOfPrefix = (prefix) => {
    const trimmed = prefix.trimEnd();
    if (!trimmed.endsWith(">")) return false;
    const lastGt = trimmed.length - 1;
    const beforeGt = trimmed.slice(0, lastGt);
    if (beforeGt.endsWith("=") || beforeGt.trimEnd().endsWith("/")) return false;
    const lastLt = beforeGt.lastIndexOf("<");
    if (lastLt === -1 || (lastLt > 0 && /[A-Za-z0-9_$]/.test(beforeGt[lastLt - 1]))) return false;
    const tagHead = beforeGt.slice(lastLt + 1);
    if (/&&|\|\||;/.test(tagHead)) return false;
    let bDepth = 0;
    let q = "";
    for (let k = 0; k < tagHead.length; k += 1) {
      const c = tagHead[k];
      if (q) {
        if (c === "\\") k += 1;
        else if (c === q) q = "";
      } else if (c === "'" || c === '"' || c === "`") q = c;
      else if (c === "{") bDepth += 1;
      else if (c === "}" && bDepth === 0) return false;
      else if (c === "}") bDepth -= 1;
      else if ((c === ">" || c === ",") && bDepth === 0) return false;
    }
    if (bDepth !== 0 || q || /^[A-Za-z_$][\w$]*\s+extends\b/.test(tagHead)) return false;
    return lastLt === beforeGt.length - 1 || /[A-Za-z]/.test(beforeGt[lastLt + 1]);
  };

  const hasEnclosingJsxOpenTagAbove = (lineStart) => {
    let scanPos = lineStart - 1;
    let checked = 0;
    while (scanPos > 0 && checked < 5) {
      const prevLineStart = Math.max(text.lastIndexOf("\n", scanPos - 1) + 1, scanPos - 512);
      const prevLine = text.slice(prevLineStart, scanPos).trim();
      scanPos = prevLineStart - 1;
      if (!prevLine) continue;
      checked += 1;
      if (isJsxOpenTagAtEndOfPrefix(prevLine)) return true;
      if (
        /[[({,;=:?+&|]$|=>$|\/>$|<\/[A-Za-z0-9_$.-]*>$/.test(prevLine) ||
        /^(?:const|let|var|return|export|import|case|throw)\b/.test(prevLine)
      ) {
        return false;
      }
    }
    return false;
  };

  const isAfterJsxOpenTagOnLine = (startIdx, forJsxComment = false) => {
    const lineStart = Math.max(text.lastIndexOf("\n", startIdx - 1) + 1, startIdx - 512);
    const linePrefix = text.slice(lineStart, startIdx);
    const lastGt = linePrefix.lastIndexOf(">");
    if (lastGt === -1) return false;
    const afterGt = linePrefix.slice(lastGt + 1);
    if (forJsxComment) {
      let bDepth = 0;
      for (let k = 0; k < afterGt.length; k += 1) {
        if (afterGt[k] === "{") bDepth += 1;
        else if (afterGt[k] === "}") bDepth = Math.max(0, bDepth - 1);
      }
      if (bDepth > 0 || /[=([\];?&|]|=>/.test(afterGt)) return false;
    } else if (/[=({[\];?:&|]|=>/.test(afterGt)) {
      return false;
    }
    return isJsxOpenTagAtEndOfPrefix(linePrefix.slice(0, lastGt + 1));
  };

  const isJsxTextSlashComment = (startIdx) => {
    if (isAfterJsxOpenTagOnLine(startIdx, true)) return true;
    const lineStart = Math.max(text.lastIndexOf("\n", startIdx - 1) + 1, startIdx - 512);
    const linePrefix = text.slice(lineStart, startIdx);
    if (/[=({[\];?&|]|=>|\b(?:const|let|var|return|import|export|case|throw)\b/.test(linePrefix)) {
      return false;
    }
    return hasEnclosingJsxOpenTagAbove(lineStart);
  };

  const findMultilineJsxTextQuoteClose = (startIdx, quote) => {
    const lineStart = Math.max(text.lastIndexOf("\n", startIdx - 1) + 1, startIdx - 512);
    const linePrefix = text.slice(lineStart, startIdx);
    if (
      /[=({[\];,?:+&|]|=>|\b(?:return|case|const|let|var|import|export|throw|await|yield|typeof|void|delete|new|default)\b/.test(
        linePrefix
      )
    ) {
      return -1;
    }
    const trimmed = linePrefix.trim();
    if (trimmed && !/[A-Za-z0-9.,!\-]$/.test(trimmed)) return -1;
    let j = startIdx + 1;
    let sawOpenBrace = false;
    let sawCloseBrace = false;
    let closeQuoteIdx = -1;
    while (j < len && text[j] !== "\n") {
      const c = text[j];
      if (c === "\\") {
        j += 2;
        continue;
      }
      if (c === quote) {
        closeQuoteIdx = j;
        break;
      }
      if (c === "{" && text[j - 1] !== "$") sawOpenBrace = true;
      else if (c === "}" && sawOpenBrace) sawCloseBrace = true;
      j += 1;
    }
    if (closeQuoteIdx === -1 || !sawOpenBrace || !sawCloseBrace) return -1;
    let after = closeQuoteIdx + 1;
    while (after < len && (text[after] === " " || text[after] === "\t")) after += 1;
    if (after < len && text[after] !== "\n") {
      const ac = text[after];
      if (/[,;)\]}:?+.[\](=&|!]/.test(ac)) return -1;
      if (ac === "<" && text[after + 1] !== "/") return -1;
    }
    return hasEnclosingJsxOpenTagAbove(lineStart) ? closeQuoteIdx : -1;
  };

  const findJsxExprQuoteClose = (startIdx, quote) => {
    let j = startIdx + 1;
    let sawBrace = false;
    while (j < len && text[j] !== "\n") {
      const c = text[j];
      if (c === "\\") {
        j += 2;
        continue;
      }
      if (c === quote) return sawBrace ? j : -1;
      if (c === "{") sawBrace = true;
      j += 1;
    }
    return -1;
  };

  const looksLikeJsxTextBacktick = (startIdx) => {
    if (!isJsx) return false;
    const inJsxText = isAfterJsxOpenTagOnLine(startIdx);
    if (!inJsxText && startIdx > 0 && text[startIdx - 1] === "}") {
      const nl = text.indexOf("\n", startIdx + 1);
      const rest = text.slice(startIdx + 1, nl === -1 ? Math.min(len, startIdx + 256) : Math.min(nl, startIdx + 256));
      if (/^\s*<\/(?:[A-Za-z][A-Za-z0-9_$.-]*)?>/.test(rest)) return true;
    }
    if (!inJsxText) {
      if (canStartRegex && !justClosedBrace) return false;
      if (startIdx > 0 && /[A-Za-z0-9_$)\]]/.test(text[startIdx - 1])) return false;
      const lineStart = Math.max(text.lastIndexOf("\n", startIdx - 1) + 1, startIdx - 512);
      const linePrefix = text.slice(lineStart, startIdx);
      let bDepth = 0;
      for (let k = 0; k < linePrefix.length; k += 1) {
        const c = linePrefix[k];
        if (c === "{") bDepth += 1;
        else if (c === "}") bDepth = Math.max(0, bDepth - 1);
        else if (bDepth === 0 && (c === "=" || c === "(" || c === "," || c === "[")) return false;
      }
      if (bDepth > 0 || /\breturn\s+/.test(linePrefix)) return false;
    }
    let j = startIdx + 1;
    let depth = 0;
    let sawBareJsxBrace = false;
    const scanLimit = Math.min(len, startIdx + 2048);
    while (j < scanLimit) {
      const c = text[j];
      if (c === "\\") {
        j += 2;
        continue;
      }
      if (depth === 0) {
        if (c === "`") {
          // Paired backticks inside JSX text wrapping `{expr}` (e.g. `<p>Use `cmd {jest.fn()}`</p>`)
          return inJsxText && sawBareJsxBrace;
        }
        if (c === "$" && text[j + 1] === "{") {
          depth = 1;
          j += 2;
          continue;
        }
        if (c === "{") {
          sawBareJsxBrace = true;
        }
        if (
          c === "<" &&
          text[j + 1] === "/" &&
          (text[j + 2] === ">" || /[A-Za-z]/.test(text[j + 2] || ""))
        ) {
          let k = j + 2;
          while (k < len && text[k] !== ">" && text[k] !== "\n") k += 1;
          if (k < len && text[k] === ">") {
            k += 1;
            while (k < len && /\s/.test(text[k])) k += 1;
            if (text[k] === "`") return false;
            return true;
          }
        }
      } else if (c === "{") {
        depth += 1;
      } else if (c === "}") {
        depth -= 1;
      }
      j += 1;
    }
    return inJsxText;
  };

  const consumeTemplateChunk = () => {
    const start = i;
    while (i < len) {
      const tc = text[i];
      if (tc === "\\") {
        i = Math.min(len, i + 2);
        continue;
      }
      if (tc === "`") {
        const chunk = text.slice(start, i + 1);
        outNoComments += chunk;
        outNoStrings += maskKeepingNewlines(chunk);
        i += 1;
        canStartRegex = false;
        regexPositionIsAmbiguous = false;
        justClosedBrace = false;
        canPostfixBang = true;
        lastWord = "";
        return;
      }
      if (tc === "$" && text[i + 1] === "{") {
        const body = text.slice(start, i);
        outNoComments += body + "${";
        outNoStrings += maskKeepingNewlines(body) + "${";
        i += 2;
        templateBraceStack.push(0);
        canStartRegex = true;
        regexPositionIsAmbiguous = false;
        justClosedBrace = false;
        canPostfixBang = false;
        lastWord = "";
        return;
      }
      i += 1;
    }
    const tail = text.slice(start, i);
    outNoComments += tail;
    outNoStrings += maskKeepingNewlines(tail);
  };

  while (i < len) {
    const ch = text[i];
    const next = text[i + 1];

    if (ch === "/" && next === "/") {
      if (isJsx && isJsxTextSlashComment(i)) {
        outNoComments += "//";
        outNoStrings += "  ";
        i += 2;
        continue;
      }
      const start = i;
      i += 2;
      while (i < len && text[i] !== "\n" && text[i] !== "\u2028" && text[i] !== "\u2029") i += 1;
      const masked = " ".repeat(i - start);
      outNoComments += masked;
      outNoStrings += masked;
      continue;
    }

    if (ch === "/" && next === "*") {
      if (isJsx && isJsxTextSlashComment(i)) {
        outNoComments += "/*";
        outNoStrings += "  ";
        i += 2;
        continue;
      }
      const start = i;
      i += 2;
      let sawNewline = false;
      while (i < len && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") sawNewline = true;
        i += 1;
      }
      if (i < len) i = Math.min(len, i + 2);
      const masked = maskKeepingNewlines(text.slice(start, i));
      outNoComments += masked;
      outNoStrings += masked;
      if (sawNewline) {
        canPostfixBang = false;
        if (justClosedBrace) {
          canStartRegex = true;
          regexPositionIsAmbiguous = true;
          justClosedBrace = false;
        }
      }
      continue;
    }

    if (isJsx && ch === "<" && next === "/") {
      outNoComments += "</";
      outNoStrings += "</";
      i += 2;
      canStartRegex = false;
      regexPositionIsAmbiguous = false;
      canPostfixBang = false;
      lastWord = "";
      continue;
    }

    if (ch === "'" || ch === '"') {
      let skipAsJsxQuote = false;
      if (isJsx) {
        if (i === jsxTextQuoteSkipIdx) {
          jsxTextQuoteSkipIdx = -1;
          skipAsJsxQuote = true;
        } else if (
          (ch === "'" && i > 0 && /[A-Za-z0-9]/.test(text[i - 1]) && !NON_APOSTROPHE_PREV_WORDS.has(lastWord)) ||
          !hasClosingQuoteOnLine(i, ch)
        ) {
          skipAsJsxQuote = true;
        } else {
          const closeIdx = isAfterJsxOpenTagOnLine(i)
            ? findJsxExprQuoteClose(i, ch)
            : findMultilineJsxTextQuoteClose(i, ch);
          if (closeIdx !== -1) {
            jsxTextQuoteSkipIdx = closeIdx;
            skipAsJsxQuote = true;
          }
        }
      }
      if (skipAsJsxQuote) {
        outNoComments += ch;
        outNoStrings += " ";
        i += 1;
        canStartRegex = false;
        regexPositionIsAmbiguous = false;
        regexAfterGt = false;
        canPostfixBang = false;
        lastWord = "";
        continue;
      }
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len && text[i] !== quote && text[i] !== "\n") {
        if (text[i] === "\\") {
          i = Math.min(len, i + 2);
          continue;
        }
        i += 1;
      }
      if (i < len && text[i] === quote) i += 1;
      const slice = text.slice(start, i);
      outNoComments += slice;
      outNoStrings += maskKeepingNewlines(slice);
      canStartRegex = false;
      regexPositionIsAmbiguous = false;
      justClosedBrace = false;
      canPostfixBang = true;
      lastWord = "";
      continue;
    }

    if (ch === "`") {
      if (looksLikeJsxTextBacktick(i)) {
        outNoComments += ch;
        outNoStrings += " ";
        i += 1;
        justClosedBrace = false;
        canPostfixBang = false;
        continue;
      }
      outNoComments += "`";
      outNoStrings += " ";
      i += 1;
      justClosedBrace = false;
      consumeTemplateChunk();
      continue;
    }

    if (templateBraceStack.length > 0 && ch === "{") {
      templateBraceStack[templateBraceStack.length - 1] += 1;
      outNoComments += "{";
      outNoStrings += "{";
      i += 1;
      canStartRegex = true;
      regexPositionIsAmbiguous = false;
      justClosedBrace = false;
      canPostfixBang = false;
      lastWord = "";
      continue;
    }

    if (templateBraceStack.length > 0 && ch === "}") {
      const top = templateBraceStack[templateBraceStack.length - 1];
      outNoComments += "}";
      outNoStrings += "}";
      i += 1;
      lastWord = "";
      if (top === 0) {
        templateBraceStack.pop();
        justClosedBrace = false;
        canPostfixBang = false;
        consumeTemplateChunk();
      } else {
        templateBraceStack[templateBraceStack.length - 1] = top - 1;
        canStartRegex = true;
        regexPositionIsAmbiguous = true;
        justClosedBrace = true;
        canPostfixBang = false;
      }
      continue;
    }

    if (ch === "/" && canStartRegex) {
      let j = i + 1;
      let inClass = false;
      let classOpenIdx = -1;
      let closed = false;
      let outsideSegStart = i + 1;
      let lastPostClassStart = i + 1;
      let hitMemoizedMiss = false;
      const outsideSpans = [];
      while (j < len && text[j] !== "\n") {
        if (!inClass) {
          if (j >= noSlashFrom && j < noSlashLineEnd) {
            hitMemoizedMiss = true;
            break;
          }
          if (j >= cachedNextSlashFrom && j < cachedNextSlashAt) {
            if (j > outsideSegStart) outsideSpans.push([outsideSegStart, j]);
            j = cachedNextSlashAt;
            outsideSegStart = j;
          }
        }
        const rc = text[j];
        if (rc === "\\") {
          if (j + 1 >= len || text[j + 1] === "\n") break;
          j += 2;
          continue;
        }
        if (!inClass && rc === "[") {
          if (j >= noCloseBracketFrom && j < noCloseBracketLineEnd) {
            hitMemoizedMiss = true;
            break;
          }
          if (j > outsideSegStart) outsideSpans.push([outsideSegStart, j]);
          if (j >= cachedBracketStart && j < cachedBracketEnd) {
            j = cachedBracketEnd + 1;
            outsideSegStart = j;
            lastPostClassStart = j;
            continue;
          }
          inClass = true;
          classOpenIdx = j;
        } else if (inClass && rc === "]") {
          inClass = false;
          if (classOpenIdx !== -1 && i > cachedBracketEnd) {
            cachedBracketStart = classOpenIdx;
            cachedBracketEnd = j;
          }
          classOpenIdx = -1;
          outsideSegStart = j + 1;
          lastPostClassStart = j + 1;
        } else if (rc === "/" && !inClass) {
          if (lastPostClassStart > i + 1 && j - lastPostClassStart > 64 && cachedNextSlashAt < j) {
            cachedNextSlashFrom = lastPostClassStart;
            cachedNextSlashAt = j;
          }
          if (regexPositionIsAmbiguous) {
            const firstBodyChar = j > i + 1 ? text[i + 1] : "";
            const startsWithWs = /\s/.test(firstBodyChar);
            const hitsLineCommentAfterRegex =
              text[j + 1] === "/" && text[j + 2] === "/" && !startsWithWs;
            const hitsComment =
              !hitsLineCommentAfterRegex && (text[j + 1] === "*" || text[j + 1] === "/");
            let afterFlags = j + 1;
            while (afterFlags < len && /[dgimsuvy]/.test(text[afterFlags])) afterFlags += 1;
            const nextAfterRegex = afterFlags < len ? text[afterFlags] : "";
            let invalidPostRegexToken = /[A-Za-z0-9_$'"`]/.test(nextAfterRegex);
            if (!invalidPostRegexToken && (nextAfterRegex === " " || nextAfterRegex === "\t")) {
              let wsEnd = afterFlags;
              while (wsEnd < len && (text[wsEnd] === " " || text[wsEnd] === "\t")) wsEnd += 1;
              const afterWs = wsEnd < len ? text[wsEnd] : "";
              if (/[0-9'"`(]/.test(afterWs)) invalidPostRegexToken = true;
              else if (/[A-Za-z_$]/.test(afterWs)) {
                let wEnd = wsEnd;
                while (wEnd < len && /[A-Za-z0-9_$]/.test(text[wEnd])) wEnd += 1;
                if (!POST_REGEX_ALLOWED_WORDS.has(text.slice(wsEnd, wEnd))) invalidPostRegexToken = true;
              }
            }
            const hitsJsxClosingTag =
              isJsx &&
              text[j - 1] === "<" &&
              (text[j + 1] === ">" || /[A-Za-z]/.test(text[j + 1] || ""));
            if (hitsComment || invalidPostRegexToken || hitsJsxClosingTag) {
              closed = false;
              break;
            }
            if (j > outsideSegStart) outsideSpans.push([outsideSegStart, j]);
            let bodyOutsideClasses = "";
            for (const [s, e] of outsideSpans) bodyOutsideClasses += text.slice(s, e);
            const hasCommentInBody =
              (bodyOutsideClasses.includes("/*") && bodyOutsideClasses.includes("*/")) ||
              /(?:^|\s)\/\//.test(bodyOutsideClasses);
            const openQuoteInBody = findUnbalancedQuote(bodyOutsideClasses);
            let closesQuoteAfterSlash = false;
            if (openQuoteInBody) {
              const qIdx = bodyOutsideClasses.indexOf(openQuoteInBody);
              const prefix = qIdx > 0 ? bodyOutsideClasses.slice(0, qIdx) : "";
              const hasCodeBeforeQuote =
                qIdx > 0 &&
                /[A-Za-z0-9_$)\]]/.test(prefix) &&
                /[;,+=?:({[\])|&\-*%<>!]/.test(prefix);
              if (hasCodeBeforeQuote) {
                const tailEnd = Math.min(len, j + 1 + 512);
                let inTarget = true;
                let otherQuote = "";
                for (let k = j + 1; k < tailEnd; k += 1) {
                  const tc = text[k];
                  if (tc === "\\") {
                    k += 1;
                    continue;
                  }
                  if (openQuoteInBody !== "`" && tc === "\n") break;
                  if (inTarget) {
                    if (tc === openQuoteInBody) inTarget = false;
                    continue;
                  }
                  if (otherQuote) {
                    if (tc === otherQuote || (otherQuote !== "`" && tc === "\n")) otherQuote = "";
                    continue;
                  }
                  if (tc === "/" && text[k + 1] === "/") {
                    while (k < tailEnd && text[k] !== "\n") k += 1;
                    if (openQuoteInBody !== "`") break;
                    continue;
                  }
                  if (tc === "/" && text[k + 1] === "*") {
                    k += 2;
                    while (k < tailEnd && !(text[k] === "*" && text[k + 1] === "/")) k += 1;
                    k += 1;
                    continue;
                  }
                  if (tc === openQuoteInBody) inTarget = true;
                  else if (tc === "'" || tc === '"' || tc === "`") otherQuote = tc;
                }
                closesQuoteAfterSlash = !inTarget;
              }
            }
            const hasCodeAfterSemicolon =
              startsWithWs && /;\s*\S/.test(bodyOutsideClasses) && nextAfterRegex !== ".";
            const hasJsxExprInBody = isJsx && regexAfterGt && hasNonQuantifierBraceExpr(bodyOutsideClasses);
            if (hasCommentInBody || closesQuoteAfterSlash || hasCodeAfterSemicolon || hasJsxExprInBody) {
              closed = false;
              break;
            }
          }
          closed = true;
          j += 1;
          while (j < len && /[a-z]/i.test(text[j])) j += 1;
          break;
        }
        j += 1;
      }
      const reachedLineEnd =
        j >= len || text[j] === "\n" || (text[j] === "\\" && (j + 1 >= len || text[j + 1] === "\n"));
      if (!closed && !hitMemoizedMiss && reachedLineEnd) {
        if (inClass && classOpenIdx !== -1) {
          noCloseBracketFrom = classOpenIdx;
          noCloseBracketLineEnd = j;
        } else if (!inClass && lastPostClassStart < j) {
          noSlashFrom = lastPostClassStart;
          noSlashLineEnd = j;
        }
      }
      if (closed) {
        const slice = text.slice(i, j);
        outNoComments += slice;
        outNoStrings += maskKeepingNewlines(slice);
        i = j;
        canStartRegex = regexPositionIsAmbiguous = regexAfterGt = justClosedBrace = canPostfixBang = afterDot = false;
        lastWord = "";
        continue;
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_$]/.test(text[i])) i += 1;
      const word = text.slice(start, i);
      outNoComments += word;
      outNoStrings += word;
      if (afterDot) {
        lastWord = "";
        canStartRegex = false;
        canPostfixBang = true;
      } else {
        const isPrefixKeyword =
          REGEX_PRECEDING_KEYWORDS.has(word) ||
          (word === "of" && parenRegexStack[parenRegexStack.length - 1] === "for" && (!canStartRegex || justClosedBrace));
        lastWord = lastWord === "for" && word === "await" ? "for" : word;
        canStartRegex = isPrefixKeyword;
        canPostfixBang = !isPrefixKeyword;
      }
      regexPositionIsAmbiguous = justClosedBrace = afterDot = false;
      continue;
    }

    if (ch === "\n") {
      canPostfixBang = false;
      if (justClosedBrace) {
        canStartRegex = regexPositionIsAmbiguous = true;
        justClosedBrace = false;
      }
      outNoComments += ch;
      outNoStrings += ch;
      i += 1;
      continue;
    }

    if (!/\s/.test(ch)) {
      justClosedBrace = false;
      if (ch === "." && next === "." && text[i + 2] === ".") {
        outNoComments += "..."; outNoStrings += "..."; i += 3;
        canStartRegex = true;
        regexPositionIsAmbiguous = regexAfterGt = canPostfixBang = afterDot = false;
        lastWord = "";
        continue;
      }
      afterDot = ch === "." && next !== ".";
      if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
        outNoComments += ch + next; outNoStrings += ch + next; i += 2;
        canStartRegex = regexPositionIsAmbiguous = canPostfixBang = false;
        lastWord = "";
        continue;
      }
      if (ch === "=" && next === ">") {
        outNoComments += "=>"; outNoStrings += "=>"; i += 2;
        canStartRegex = true;
        regexPositionIsAmbiguous = canPostfixBang = false;
        lastWord = "";
        continue;
      }
      if (ch === "(") {
        parenRegexStack.push(PAREN_REGEX_KEYWORDS.has(lastWord) ? lastWord : "");
        canStartRegex = true; regexPositionIsAmbiguous = canPostfixBang = false;
      } else if (ch === ")") {
        const afterControlParen = Boolean(parenRegexStack.length > 0 ? parenRegexStack.pop() : "");
        canStartRegex = afterControlParen; regexPositionIsAmbiguous = false; canPostfixBang = !afterControlParen;
      } else if (ch === ";") {
        if (parenRegexStack.length > 0 && parenRegexStack[parenRegexStack.length - 1] === "for") {
          parenRegexStack[parenRegexStack.length - 1] = "for;";
        }
        canStartRegex = true; regexPositionIsAmbiguous = canPostfixBang = false;
      } else if (ch === "}") {
        canStartRegex = regexPositionIsAmbiguous = justClosedBrace = true;
        regexAfterGt = canPostfixBang = false;
      } else if (ch === "!" && canPostfixBang && next !== "=") {
        canStartRegex = regexPositionIsAmbiguous = regexAfterGt = false; canPostfixBang = true;
      } else {
        canStartRegex = REGEX_PRECEDING_CHARS.has(ch);
        regexPositionIsAmbiguous = regexAfterGt = ch === ">";
        canPostfixBang = ch === "]";
      }
      lastWord = "";
    }

    outNoComments += ch;
    outNoStrings += ch;
    i += 1;
  }

  return { codeWithoutComments: outNoComments, codeWithoutStrings: outNoStrings };
}

function stripJsCommentsAndStrings(source, filePath = "test.ts") {
  return scanJsTsSource(source, filePath).codeWithoutStrings;
}

module.exports = { scanJsTsSource, stripJsCommentsAndStrings };
