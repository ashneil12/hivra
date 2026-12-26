"use strict";

const fs = require("node:fs");
const path = require("node:path");

const BASELINE_PATH = path.resolve(
  __dirname,
  "../src/__tests__/fixtures/user-copy-vocabulary-baseline.json"
);

/** Each banned user-facing term, what to say instead, and the pattern that finds it. */
const BANNED_TERMS = [
  { term: "Canary", instead: 'product language ("early access", "Preview")', pattern: /\bcanary\b/gi },
  { term: "self-managed", instead: "My cloud / My server", pattern: /\bself[- ]managed\b/gi },
  { term: "customer-owned", instead: "My cloud / My server", pattern: /\bcustomer[- ]owned\b/gi },
  { term: "Command Center", instead: "Home", pattern: /\bcommand center\b/gi },
  { term: "Box Terminal", instead: "Computer terminal", pattern: /\bbox terminal\b/gi },
  { term: "the box", instead: "the computer", pattern: /\b(?:the|your|this|each) box(?:es)?\b/gi },
  { term: "New resource", instead: "agent or computer", pattern: /\bnew resource\b/gi },
  { term: "Hermes runtimes", instead: "agents", pattern: /\bhermes runtimes?\b/gi },
  { term: "instance", instead: "agent or computer", pattern: /\binstances?\b/gi },
  { term: "runtime", instead: "agent", pattern: /\bruntimes?\b/gi },
  { term: "escape hatch", instead: "plain description of the action", pattern: /\bescape hatch\b/gi },
  { term: "balloon floor", instead: '"Guaranteed" / "Can burst to"', pattern: /\bballoon floor\b/gi },
  { term: "Available alpha", instead: '"Preview"', pattern: /\bavailable alpha\b/gi },
  { term: "gVisor", instead: '"isolated cloud sandbox"', pattern: /\bgvisor\b/gi },
  { term: "runsc", instead: '"isolated cloud sandbox"', pattern: /\brunsc\b/gi },
  { term: "Web Craft Studio", instead: '"Hivra Design"', pattern: /\bweb\s+craft\s+studio\b/gi },
  { term: "8B-12B", instead: "approved model/plan copy", pattern: /\b8b\s*[-–—]\s*12b\b/gi },
  { term: "substrate", instead: '"computer type" or plain product language', pattern: /\bsubstrates?\b/gi },
];

/** Attributes whose string values people read. */
const COPY_ATTRIBUTES =
  /^(?:aria-label|aria-description|title|placeholder|alt|label|description|hint|message|summary|heading|subtitle|eyebrow|text|body|cta|helperText|emptyText|tooltip|caption|confirmLabel|cancelLabel)$/;

/** Attributes and calls that never carry copy. */
const NON_COPY_ATTRIBUTES =
  /^(?:className|class|style|key|href|src|id|type|role|name|value|htmlFor|target|rel|method|action|as|variant|size|tone|mode|kind|testId)$|^data-/;

const NON_COPY_CALLS =
  /^(?:log\.\w+|console\.\w+|require|import|fetch|new URL|URL|searchParams\.\w+|router\.\w+|redirect|jest\.\w+|expect)$/;

function isSentenceCopy(value) {
  return (
    /\s/.test(value.trim()) &&
    !/^[\w./:@#?&=%-]+$/.test(value) &&
    !/var\(--|^\s*[.#][\w-]+\s*\{/.test(value)
  );
}

let cachedBaselineMtime = -1;
let cachedBaselineData = {};

function loadUserCopyBaseline(baselinePath = BASELINE_PATH) {
  try {
    const stat = fs.statSync(baselinePath);
    if (baselinePath === BASELINE_PATH && stat.mtimeMs === cachedBaselineMtime) {
      return cachedBaselineData;
    }
    const parsed = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
    if (baselinePath === BASELINE_PATH) {
      cachedBaselineMtime = stat.mtimeMs;
      cachedBaselineData = parsed;
    }
    return parsed;
  } catch {
    return {};
  }
}

function toBaselineRelPath(filename) {
  const normalized = String(filename || "").replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/src/");
  if (idx !== -1) return normalized.slice(idx + "/src/".length);
  if (normalized.startsWith("src/")) return normalized.slice("src/".length);
  return normalized;
}

module.exports = {
  BASELINE_PATH,
  BANNED_TERMS,
  COPY_ATTRIBUTES,
  NON_COPY_ATTRIBUTES,
  NON_COPY_CALLS,
  isSentenceCopy,
  loadUserCopyBaseline,
  toBaselineRelPath,
};
