"use strict";

/**
 * Zero-dependency, length-preserving JS/TS/JSX lexical scanner for
 * `pr-bloat-ratchet.cjs` (#1870 Slice 1).
 *
 * Returns `{ codeWithoutComments, codeWithoutStrings }` where BOTH strings have
 * exact 1:1 character offsets with the original source (masked characters are
 * replaced with spaces while newlines are preserved). Handles:
 *   - `//` and `/* ... *\/` comments
 *   - Single/double-quoted strings (terminated at unescaped `\n`)
 *   - JSX closing tags (`</tag>`, `</>`) and JSX text apostrophes / unclosed quotes
 *   - Arbitrarily nested template literals (`` `${`...`}` ``) and JSX bare backticks
 *   - Regex literals after control parens (`if (x) /re/`), blocks (`}`), keywords,
 *     and operators, while keeping division after postfix `++`/`--`, `)`, and `!`
 */

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "break",
  "continue",
  "debugger",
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

const PAREN_REGEX_KEYWORDS = new Set(["if", "while", "for", "with"]);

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

function maskKeepingNewlines(slice) {
  let out = "";
  for (let k = 0; k < slice.length; k += 1) {
    out += slice[k] === "\n" ? "\n" : " ";
  }
  return out;
}

function stripRegexCharClasses(body) {
  let out = "";
  let inClass = false;
  for (let k = 0; k < body.length; k += 1) {
    const c = body[k];
    if (c === "\\") {
      k += 1;
      continue;
    }
    if (!inClass && c === "[") {
      inClass = true;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    out += c;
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
  let unclosedRegexClassLimit = -1;

  const hasClosingQuoteOnLine = (startIdx, quote) => {
    let j = startIdx + 1;
    while (j < len && text[j] !== "\n") {
      if (text[j] === "\\") {
        j += 2;
        continue;
      }
      if (text[j] === quote) return true;
      j += 1;
    }
    return false;
  };

  const isAfterJsxOpenTagOnLine = (startIdx) => {
    const lineStart = Math.max(text.lastIndexOf("\n", startIdx - 1) + 1, startIdx - 512);
    const linePrefix = text.slice(lineStart, startIdx);
    const lastGt = linePrefix.lastIndexOf(">");
    if (lastGt === -1) return false;
    if (lastGt > 0 && linePrefix[lastGt - 1] === "=") return false;
    const afterGt = linePrefix.slice(lastGt + 1);
    if (/[=({[\];]|=>/.test(afterGt)) return false;
    const beforeGt = linePrefix.slice(0, lastGt);
    const lastLt = beforeGt.lastIndexOf("<");
    if (lastLt === -1) return false;
    // Reject TS generic calls/comparisons like `tag<Props>` or `a<b && c >`
    if (lastLt > 0 && /[A-Za-z0-9_$]/.test(beforeGt[lastLt - 1])) return false;
    const tagHead = beforeGt.slice(lastLt + 1);
    if (/&&|\|\||;/.test(tagHead)) return false;
    if (lastLt === beforeGt.length - 1) return true; // `<>` fragment
    return /[A-Za-z]/.test(beforeGt[lastLt + 1]);
  };

  const isMultilineJsxTextQuote = (startIdx, quote) => {
    const lineStart = Math.max(text.lastIndexOf("\n", startIdx - 1) + 1, startIdx - 512);
    const linePrefix = text.slice(lineStart, startIdx);
    if (/[=({[\];,]|=>|\b(?:return|case|const|let|var|import|export|throw)\b/.test(linePrefix)) {
      return false;
    }
    // Check that we are inside indented JSX text (preceded by JSX text or newline)
    // and the quote span contains `{...}` (JSX expression interpolation).
    const trimmed = linePrefix.trim();
    if (trimmed && !/[A-Za-z0-9.,!?:;\-]$/.test(trimmed)) return false;
    let j = startIdx + 1;
    let sawOpenBrace = false;
    let sawCloseBrace = false;
    while (j < len && text[j] !== "\n") {
      const c = text[j];
      if (c === "\\") {
        j += 2;
        continue;
      }
      if (c === quote) {
        return sawOpenBrace && sawCloseBrace;
      }
      if (c === "{") sawOpenBrace = true;
      else if (c === "}" && sawOpenBrace) sawCloseBrace = true;
      j += 1;
    }
    return false;
  };

  const quoteSpanContainsJsxExpr = (startIdx, quote) => {
    let j = startIdx + 1;
    while (j < len && text[j] !== "\n") {
      const c = text[j];
      if (c === "\\") {
        j += 2;
        continue;
      }
      if (c === quote) return false;
      if (c === "{") return true;
      j += 1;
    }
    return false;
  };

  const looksLikeJsxTextBacktick = (startIdx) => {
    if (!isJsx) return false;
    const inJsxText = isAfterJsxOpenTagOnLine(startIdx);
    if (!inJsxText) {
      if (canStartRegex) return false;
      if (startIdx > 0 && /[A-Za-z0-9_$)\]]/.test(text[startIdx - 1])) return false;
      const lineStart = Math.max(text.lastIndexOf("\n", startIdx - 1) + 1, startIdx - 512);
      const linePrefix = text.slice(lineStart, startIdx);
      const lastGt = linePrefix.lastIndexOf(">");
      const lastExprAssign = Math.max(
        linePrefix.lastIndexOf("="),
        linePrefix.lastIndexOf("("),
        linePrefix.lastIndexOf(","),
        linePrefix.lastIndexOf("{"),
        linePrefix.search(/\breturn\s+/)
      );
      if (lastExprAssign > lastGt) return false;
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
      const start = i;
      i += 2;
      while (i < len && text[i] !== "\n" && text[i] !== "\u2028" && text[i] !== "\u2029") i += 1;
      const masked = " ".repeat(i - start);
      outNoComments += masked;
      outNoStrings += masked;
      continue;
    }

    if (ch === "/" && next === "*") {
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
      if (
        isJsx &&
        ((ch === "'" &&
          i > 0 &&
          /[A-Za-z0-9]/.test(text[i - 1]) &&
          !REGEX_PRECEDING_KEYWORDS.has(lastWord)) ||
          !hasClosingQuoteOnLine(i, ch) ||
          (isAfterJsxOpenTagOnLine(i) && quoteSpanContainsJsxExpr(i, ch)) ||
          isMultilineJsxTextQuote(i, ch))
      ) {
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

    if (ch === "/" && canStartRegex && i >= unclosedRegexClassLimit) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      let hitTrailingBackslash = false;
      while (j < len && text[j] !== "\n") {
        const rc = text[j];
        if (rc === "\\") {
          if (j + 1 >= len || text[j + 1] === "\n") {
            hitTrailingBackslash = true;
            break;
          }
          j += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) {
          if (regexPositionIsAmbiguous) {
            const body = text.slice(i + 1, j);
            const hitsLineCommentAfterRegex = text[j + 1] === "/" && text[j + 2] === "/" && !/^\s/.test(body);
            const hitsComment =
              !hitsLineCommentAfterRegex && (text[j + 1] === "*" || text[j + 1] === "/");
            let afterFlags = j + 1;
            while (afterFlags < len && /[dgimsuvy]/.test(text[afterFlags])) afterFlags += 1;
            const nextAfterRegex = afterFlags < len ? text[afterFlags] : "";
            const invalidPostRegexToken = /[A-Za-z0-9_$'"`]/.test(nextAfterRegex);
            // Strip `[...]` character classes linearly so `/[/*].*[*/]/` passes without regex backtracking.
            const bodyOutsideClasses = stripRegexCharClasses(body);
            const hasCommentInBody =
              (bodyOutsideClasses.includes("/*") && bodyOutsideClasses.includes("*/")) ||
              /(?:^|\s)\/\//.test(bodyOutsideClasses);
            const openQuoteInBody = findUnbalancedQuote(body);
            let closesQuoteAfterSlash = false;
            if (openQuoteInBody) {
              const qIdx = body.indexOf(openQuoteInBody);
              const prefix = qIdx > 0 ? body.slice(0, qIdx) : "";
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
                  if (tc === openQuoteInBody) {
                    inTarget = true;
                  } else if (tc === "'" || tc === '"' || tc === "`") {
                    otherQuote = tc;
                  }
                }
                closesQuoteAfterSlash = !inTarget;
              }
            }
            const hasCodeAfterSemicolon =
              /^\s/.test(body) && /;\s*\S/.test(body) && nextAfterRegex !== ".";
            const hitsJsxClosingTag =
              isJsx &&
              text[j - 1] === "<" &&
              (text[j + 1] === ">" || /[A-Za-z]/.test(text[j + 1] || ""));
            const hasJsxExprInBody = isJsx && regexAfterGt && hasNonQuantifierBraceExpr(body);
            if (
              hitsComment ||
              invalidPostRegexToken ||
              hasCommentInBody ||
              closesQuoteAfterSlash ||
              hasCodeAfterSemicolon ||
              hitsJsxClosingTag ||
              hasJsxExprInBody
            ) {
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
      if (!closed && (j >= len || text[j] === "\n" || hitTrailingBackslash)) {
        const semiIdx = text.indexOf(";", i + 1);
        unclosedRegexClassLimit = semiIdx !== -1 && semiIdx < j ? semiIdx : j;
      }
      if (closed) {
        const slice = text.slice(i, j);
        outNoComments += slice;
        outNoStrings += maskKeepingNewlines(slice);
        i = j;
        canStartRegex = false;
        regexPositionIsAmbiguous = false;
        regexAfterGt = false;
        justClosedBrace = false;
        canPostfixBang = false;
        afterDot = false;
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
          (word === "of" &&
            parenRegexStack[parenRegexStack.length - 1] === "for" &&
            (!canStartRegex || justClosedBrace));
        lastWord = lastWord === "for" && word === "await" ? "for" : word;
        canStartRegex = isPrefixKeyword;
        canPostfixBang = !isPrefixKeyword;
      }
      regexPositionIsAmbiguous = false;
      justClosedBrace = false;
      afterDot = false;
      continue;
    }

    if (ch === "\n") {
      canPostfixBang = false;
      if (justClosedBrace) {
        canStartRegex = true;
        regexPositionIsAmbiguous = true;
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
        outNoComments += "...";
        outNoStrings += "...";
        i += 3;
        canStartRegex = true;
        regexPositionIsAmbiguous = false;
        regexAfterGt = false;
        canPostfixBang = false;
        afterDot = false;
        lastWord = "";
        continue;
      }
      afterDot = ch === "." && next !== ".";
      if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
        outNoComments += ch + next;
        outNoStrings += ch + next;
        i += 2;
        canStartRegex = false;
        regexPositionIsAmbiguous = false;
        canPostfixBang = false;
        lastWord = "";
        continue;
      }
      if (ch === "=" && next === ">") {
        outNoComments += "=>";
        outNoStrings += "=>";
        i += 2;
        canStartRegex = true;
        regexPositionIsAmbiguous = false;
        canPostfixBang = false;
        lastWord = "";
        continue;
      }
      if (ch === "(") {
        parenRegexStack.push(PAREN_REGEX_KEYWORDS.has(lastWord) ? lastWord : "");
        canStartRegex = true;
        regexPositionIsAmbiguous = false;
        canPostfixBang = false;
      } else if (ch === ")") {
        const afterControlParen = Boolean(parenRegexStack.length > 0 ? parenRegexStack.pop() : "");
        canStartRegex = afterControlParen;
        regexPositionIsAmbiguous = false;
        canPostfixBang = !afterControlParen;
      } else if (ch === ";") {
        if (parenRegexStack.length > 0 && parenRegexStack[parenRegexStack.length - 1] === "for") {
          parenRegexStack[parenRegexStack.length - 1] = "for;";
        }
        canStartRegex = true;
        regexPositionIsAmbiguous = false;
        canPostfixBang = false;
      } else if (ch === "}") {
        canStartRegex = true;
        regexPositionIsAmbiguous = true;
        regexAfterGt = false;
        justClosedBrace = true;
        canPostfixBang = false;
      } else if (ch === "!" && canPostfixBang && next !== "=") {
        canStartRegex = false;
        regexPositionIsAmbiguous = false;
        regexAfterGt = false;
        canPostfixBang = true;
      } else {
        canStartRegex = REGEX_PRECEDING_CHARS.has(ch);
        regexPositionIsAmbiguous = ch === ">";
        regexAfterGt = ch === ">";
        canPostfixBang = ch === "]";
      }
      lastWord = "";
    }

    outNoComments += ch;
    outNoStrings += ch;
    i += 1;
  }

  return {
    codeWithoutComments: outNoComments,
    codeWithoutStrings: outNoStrings,
  };
}

function stripJsCommentsAndStrings(source, filePath = "test.ts") {
  return scanJsTsSource(source, filePath).codeWithoutStrings;
}

module.exports = {
  scanJsTsSource,
  stripJsCommentsAndStrings,
};
