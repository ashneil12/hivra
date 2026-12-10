import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";

import { scrubSecretsFromText } from "../../hivra-agent-link/src/capture-hook.mjs";

const COUNT_UNIT_RX =
  /(?:apps?|parts?|items?|files?|routes?|endpoints?|tests?|checks?|pages?|services?|hosts?|targets?|prs?|tasks?|steps?|scenarios?|components?|modules?|records?|rows?|users?|jobs?|packages?|repos?|passed|passing|certified|verified|done|complete|completed|fixed|shipped|processed|updated|migrated)/i;
const NEG_COUNT_AFTER_RX = new RegExp(
  "^\\s*(?:(?:(?!(?:passed|passing|verified|certified|succeeded|ok|green|clean|without|zero|no|0|and|or|but|that|which|from|to)\\b)[a-z][a-z0-9_-]*)\\s+){0,3}(?:failed|failing|errors?|broken|missing|remaining|left|pending|blocked|skipped|incomplete|failures?)\\b",
  "i",
);
const DATE_PREP_BEFORE_RX = /\b(?:on|at|since|before|after|until|by|dated?|from)\s*$/i;
const PURE_COUNT_LHS_RE =
  /^(count|total|achieved|completed|certified|passed|processed|updated|migrated|fixed|shipped|verified|succeeded|actual|items|apps|routes|parts|targets|progress)$/i;
const PURE_STATE_LHS_RE = /^(state|status|verdict|phase)$/i;
const COUNT_JSON_FIELD_RX =
  /(?:^|\.)(?:achievedCount|achieved|certified|completed|passed|processed|updated|migrated|fixed|shipped|verified|succeeded|count|total|items|apps|routes|parts|targets|results|records|rows)$/i;
const STATE_JSON_FIELD_RX = /(?:^|\.)(?:state|status|verdict|phase)$/i;
const PARSED_ASSERTION_KINDS = new Set([
  "command",
  "command_compare",
  "command_contains",
  "ratio_target",
  "count_condition",
  "state_condition",
]);

function parseNumberValue(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^-?\d[\d,]*(?:\.\d+)?$/.test(trimmed)) return null;
  const n = Number(trimmed.replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

function stripQuotedValue(raw) {
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "boolean" || typeof raw === "number") return String(raw);
  const s = String(raw).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function stripNonCountTokens(text) {
  return String(text || "")
    .replace(/https?:\/\/[^\s"'\`<>)]+/gi, " ")
    .replace(/\b\d{4}[/-]\d{1,2}[/-]\d{1,2}\b/g, " ")
    .replace(/\bv?\d+\.\d+\.\d+(?:[-+][^\s"'\`,)]+)?\b/gi, " ")
    .replace(/(?:^|[\s"'\`(])[A-Za-z][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._-]+){2,}\/?/g, " ")
    .replace(/(?:^|[\s"'\`(])(?:(?:~|\.{1,2})(?:\/[A-Za-z0-9._-]+)+|(?:\/[A-Za-z0-9._-]+){2,}|\/(?=[A-Za-z._-]*[A-Za-z])[A-Za-z0-9._-]+)\/?/g, " ");
}

export function getJsonPath(root, dottedPath) {
  const clean = String(dottedPath || "").trim().replace(/^\./, "");
  if (!clean) return root;
  const segments = clean.split(".").filter(Boolean);
  let cur = root;
  for (const seg of segments) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = Array.isArray(cur) ? cur[Number(seg)] : Object.hasOwn(cur, seg) ? cur[seg] : undefined;
  }
  return cur;
}

export function tryParseJson(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if ((line.startsWith("{") && line.endsWith("}")) || (line.startsWith("[") && line.endsWith("]"))) {
        try {
          return JSON.parse(line);
        } catch {
          // keep scanning
        }
      }
    }
  }
  return undefined;
}

function splitUnquotedSeparator(text) {
  const str = String(text || "");
  let quote = null;
  for (let i = 0; i < str.length - 1; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === "\\" && i + 1 < str.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    const two = str.slice(i, i + 2);
    if ((two === "=>" || two === "::") && i > 0 && /\s/.test(str[i - 1]) && i + 2 < str.length && /\s/.test(str[i + 2])) {
      const left = str.slice(0, i).trim();
      const right = str.slice(i + 2).trim();
      if (left && right) return { left, right };
    }
  }
  return null;
}

function splitTrailingCommandComparison(text) {
  const str = String(text || "");
  if (/^(?:test\s+|\[{1,2}\s+)/.test(str)) return null;
  const ops = ["===", "==", "!=", ">=", "<="];
  let quote = null;
  let lastMatch = null;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === "\\" && i + 1 < str.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (i === 0 || !/\s/.test(str[i - 1])) continue;
    for (const op of ops) {
      if (str.startsWith(op, i)) {
        const afterIdx = i + op.length;
        if (afterIdx < str.length && /\s/.test(str[afterIdx])) {
          const rhs = str.slice(afterIdx).trim();
          const lhs = str.slice(0, i).trim();
          if (lhs && rhs && !/[|&;]/.test(rhs)) {
            lastMatch = { command: lhs, operator: op, expected: stripQuotedValue(rhs) };
          }
        }
        break;
      }
    }
  }
  return lastMatch;
}

export function compareValues(actual, operator, expectedRaw) {
  const expStr = stripQuotedValue(expectedRaw);
  const expNum = parseNumberValue(expStr);
  const actNum = typeof actual === "number" ? actual : parseNumberValue(String(actual ?? ""));

  if (operator === "contains" || operator === "includes") {
    if (actual === undefined || actual === null) return false;
    return String(actual).includes(expStr);
  }
  if (operator === ">=" || operator === "<=" || operator === ">" || operator === "<") {
    if (actNum === null || expNum === null) return false;
    if (operator === ">=") return actNum >= expNum;
    if (operator === "<=") return actNum <= expNum;
    if (operator === ">") return actNum > expNum;
    return actNum < expNum;
  }
  if (operator === "!=") {
    if (expStr === "true" || expStr === "false") {
      if (typeof actual === "boolean") return actual !== (expStr === "true");
      if (typeof actual === "string") {
        const lower = actual.trim().toLowerCase();
        if (lower === "true" || lower === "false") return lower !== expStr;
      }
      return true;
    }
    if (actual === undefined || actual === null) return expStr !== "null" && expStr !== "undefined";
    if (actNum !== null && expNum !== null) return actNum !== expNum;
    return String(actual).trim() !== expStr;
  }
  if (operator === "==" || operator === "===") {
    if (actual === undefined || actual === null) {
      return (actual === null && expStr === "null") || (actual === undefined && expStr === "undefined");
    }
    if (expStr === "true" || expStr === "false") {
      if (typeof actual === "boolean") return actual === (expStr === "true");
      if (typeof actual === "string") {
        const lower = actual.trim().toLowerCase();
        return lower === "true" || lower === "false" ? lower === expStr : false;
      }
      return false;
    }
    if (actNum !== null && expNum !== null) return actNum === expNum;
    return isDeepStrictEqual(String(actual).trim(), expStr);
  }
  return false;
}

const COMPARISON_OPS = ["===", "==", "!=", ">=", "<=", ">", "<"];

function splitComparison(str, lhsRx = null) {
  const text = String(str || "").trim();
  let lhs = "";
  let rest = text;
  if (lhsRx) {
    const m = text.match(lhsRx);
    if (!m) return null;
    lhs = m[0];
    rest = text.slice(lhs.length);
  }
  const trimmedRest = rest.trimStart();
  const op = COMPARISON_OPS.find((candidate) => trimmedRest.startsWith(candidate));
  if (!op) return null;
  const rhs = trimmedRest.slice(op.length).trim();
  if (!rhs) return null;
  return { lhs, operator: op, rhs };
}

function parseConditionExpr(condRaw) {
  const cond = String(condRaw || "").trim();
  const lower = cond.toLowerCase();
  const kw = lower.startsWith("contains") ? "contains" : lower.startsWith("includes") ? "includes" : null;
  if (kw && cond.length > kw.length && /\s/.test(cond[kw.length])) {
    const rhs = cond.slice(kw.length).trim();
    if (rhs) {
      return { operator: "contains", expected: stripQuotedValue(rhs), jsonPath: null };
    }
  }
  const pathSplit = splitComparison(cond, /^(?:\.[a-zA-Z0-9_.-]+|[a-zA-Z_][a-zA-Z0-9_.]*)/);
  if (pathSplit) {
    return {
      operator: pathSplit.operator,
      expected: stripQuotedValue(pathSplit.rhs),
      jsonPath: pathSplit.lhs,
    };
  }
  const opOnly = splitComparison(cond, null);
  if (opOnly) {
    return { operator: opOnly.operator, expected: stripQuotedValue(opOnly.rhs), jsonPath: null };
  }
  return { operator: "contains", expected: stripQuotedValue(cond), jsonPath: null };
}

export function detectPartialClaimsInTexts(texts = [], { strictBatchOnly = false } = {}) {
  const list = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t ?? "")).filter(Boolean);
  const partials = [];
  const fullRatios = [];

  for (const text of list) {
    const parsed = tryParseJson(text);
    if (parsed && typeof parsed === "object") {
      const visited = new WeakSet();
      const stack = [{ node: parsed, depth: 0 }];
      let inspected = 0;
      while (stack.length > 0 && inspected < 200) {
        const { node, depth } = stack.pop();
        if (!node || typeof node !== "object" || visited.has(node)) continue;
        visited.add(node);
        inspected += 1;
        if (!Array.isArray(node)) {
          const hasPaginationKeys =
            Object.hasOwn(node, "page") ||
            Object.hasOwn(node, "totalPages") ||
            Object.hasOwn(node, "perPage") ||
            Object.hasOwn(node, "pageSize");
          const pickNum = (keys) => {
            for (const k of keys) {
              if (Object.hasOwn(node, k)) {
                const n = parseNumberValue(node[k]);
                if (n !== null) return n;
              }
            }
            return null;
          };
          const a =
            pickNum(["achievedCount", "achieved", "certified", "completed", "passed", "processed"]) ??
            (hasPaginationKeys ? null : pickNum(["count"]));
          const e = pickNum(["expectedCount", "expected", "total", "target"]);
          if (a !== null && e !== null && e >= 2) {
            if (a < e) partials.push({ achieved: a, expected: e, raw: `${a}/${e}`, source: "json" });
            else fullRatios.push({ achieved: a, expected: e, raw: `${a}/${e}`, source: "json" });
          }
          if (depth < 6) {
            for (const val of Object.values(node)) {
              if (val && typeof val === "object") stack.push({ node: val, depth: depth + 1 });
            }
          }
        } else if (depth < 6) {
          for (const item of node) {
            if (item && typeof item === "object") stack.push({ node: item, depth: depth + 1 });
          }
        }
      }
    }

    const cleaned = stripNonCountTokens(text);
    const ratioRx = /(?<![\d./#-])(\d[\d,]*)\s*(?:\/|\bof\b|\bout\s+of\b)\s*(\d[\d,]*)(?![\d./])/gi;
    for (const m of cleaned.matchAll(ratioRx)) {
      const idx = m.index ?? 0;
      const before = cleaned.slice(Math.max(0, idx - 40), idx);
      const after = cleaned.slice(idx + m[0].length, idx + m[0].length + 40);
      const x = parseNumberValue(m[1]);
      const y = parseNumberValue(m[2]);
      if (x === null || y === null || y < 2 || x > y) continue;

      if (/\b(?:page|slide|chapter|section)\s*$/i.test(before)) {
        continue;
      }
      if (/\brated\s*$/i.test(before) || /^\s*(?:stars?|rating)\b/i.test(after)) {
        continue;
      }
      if (m[0].includes("/") && x >= 1 && x <= 12 && y >= 1 && y <= 31 && DATE_PREP_BEFORE_RX.test(before) && !COUNT_UNIT_RX.test(after)) {
        continue;
      }
      if (NEG_COUNT_AFTER_RX.test(after)) {
        if (x === 0) {
          fullRatios.push({ achieved: y, expected: y, raw: m[0], source: "text" });
        } else {
          partials.push({ achieved: y - x, expected: y, raw: m[0], source: "text" });
        }
        continue;
      }
      if (strictBatchOnly && !COUNT_UNIT_RX.test(`${before} ${after}`)) {
        continue;
      }
      if (x < y) {
        partials.push({ achieved: x, expected: y, raw: m[0], source: "text" });
      } else {
        fullRatios.push({ achieved: x, expected: y, raw: m[0], source: "text" });
      }
    }
  }

  return { partials, fullRatios };
}

export function parseGoalExpectation(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (typeof raw.kind === "string" && PARSED_ASSERTION_KINDS.has(raw.kind)) {
      return { ...raw };
    }
    const command = typeof raw.command === "string" ? raw.command.trim() : "";
    const jsonPath = typeof raw.jsonPath === "string" ? raw.jsonPath.trim() : null;
    const expectContains = typeof raw.expectContains === "string" ? raw.expectContains : null;
    const operator = typeof raw.operator === "string" && raw.operator.trim() ? raw.operator.trim() : undefined;
    const expected = raw.expected !== undefined ? raw.expected : raw.expectedCount ?? raw.expectedState;
    if (command) {
      return {
        raw: command,
        kind: expectContains ? "command_contains" : operator ? "command_compare" : "command",
        command,
        operator: expectContains ? "contains" : operator || null,
        expected: expectContains ?? expected ?? null,
        jsonPath,
        label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : command,
      };
    }
    throw new Error("Structured goalContract assertion requires 'command'.");
  }

  const text = String(raw ?? "").trim();
  if (!text) {
    throw new Error("Goal-contract --expect assertion cannot be empty.");
  }

  const splitSep = splitUnquotedSeparator(text);
  if (splitSep) {
    const parsedCond = parseConditionExpr(splitSep.right);
    return {
      raw: text,
      kind: parsedCond.operator === "contains" ? "command_contains" : "command_compare",
      command: splitSep.left,
      operator: parsedCond.operator,
      expected: parsedCond.expected,
      jsonPath: parsedCond.jsonPath,
      label: text,
    };
  }

  const ratioOnly = text.match(/^(\d[\d,]*)\s*(?:\/|\bof\b|\bout\s+of\b)\s*(\d[\d,]*)(?:\s+([a-zA-Z][a-zA-Z_-]*))?$/i);
  if (ratioOnly) {
    const lhs = parseNumberValue(ratioOnly[1]);
    const rhs = parseNumberValue(ratioOnly[2]);
    const unit = ratioOnly[3] ? ratioOnly[3].toLowerCase() : null;
    if (lhs !== null && rhs !== null && rhs >= 1) {
      return {
        raw: text,
        kind: "ratio_target",
        claimedAchieved: lhs < rhs ? lhs : null,
        expectedCount: rhs,
        minCount: rhs,
        operator: ">=",
        unit,
        label: text,
      };
    }
  }

  const countUnit = text.match(/^(\d[\d,]*)\s+([a-zA-Z][a-zA-Z_-]*)$/);
  if (countUnit) {
    const n = parseNumberValue(countUnit[1]);
    if (n !== null && n >= 1) {
      return {
        raw: text,
        kind: "count_condition",
        expectedCount: n,
        minCount: n,
        operator: ">=",
        unit: countUnit[2].toLowerCase(),
        label: text,
      };
    }
  }

  const pureSplit = splitComparison(text, /^[a-zA-Z_][a-zA-Z0-9_]*/);
  if (pureSplit && (PURE_COUNT_LHS_RE.test(pureSplit.lhs) || PURE_STATE_LHS_RE.test(pureSplit.lhs))) {
    const lhs = pureSplit.lhs.toLowerCase();
    const op = pureSplit.operator;
    const rhsRaw = stripQuotedValue(pureSplit.rhs);
    if (PURE_STATE_LHS_RE.test(lhs)) {
      return {
        raw: text,
        kind: "state_condition",
        operator: op,
        expectedState: rhsRaw,
        label: text,
      };
    }
    const num = parseNumberValue(rhsRaw);
    if (num === null) {
      throw new Error(`Invalid numeric target in goal-contract assertion "${text}".`);
    }
    return {
      raw: text,
      kind: "count_condition",
      expectedCount: num,
      minCount: op === ">" ? num + 1 : num,
      operator: op,
      unit: ["apps", "items", "routes", "parts", "targets"].includes(lhs) ? lhs : null,
      label: text,
    };
  }

  const cmdOp = splitTrailingCommandComparison(text);
  if (cmdOp) {
    return {
      raw: text,
      kind: "command_compare",
      command: cmdOp.command,
      operator: cmdOp.operator,
      expected: cmdOp.expected,
      jsonPath: null,
      label: text,
    };
  }

  return {
    raw: text,
    kind: "command",
    command: text,
    operator: null,
    expected: null,
    jsonPath: null,
    label: text,
  };
}

function assertionKey(a) {
  return JSON.stringify([a.kind, a.command || null, a.jsonPath || null, a.operator || null, a.expected ?? a.expectedCount ?? a.expectedState ?? null, a.raw || null]);
}

export function normalizeGoalContract(rawContract = null, expectInputs = []) {
  const expList = (Array.isArray(expectInputs) ? expectInputs : expectInputs ? [expectInputs] : [])
    .map((x) => (typeof x === "string" ? x.trim() : x))
    .filter(Boolean);

  if (!rawContract && expList.length === 0) return null;
  if (rawContract !== null && rawContract !== undefined && (typeof rawContract !== "object" || Array.isArray(rawContract))) {
    throw new Error("goalContract must be a JSON object.");
  }

  const raw = rawContract || {};
  const parseOptCount = (v, field) => {
    if (v === undefined || v === null || v === "") return undefined;
    const n = parseNumberValue(v);
    if (n === null || n < 0) {
      throw new Error(`goalContract.${field} must be a non-negative number.`);
    }
    return n;
  };

  const hasRawCommand = typeof raw.command === "string" && raw.command.trim().length > 0;
  const rawJsonPath = typeof raw.jsonPath === "string" && raw.jsonPath.trim() ? raw.jsonPath.trim() : null;
  const inferCountFromRawExpected =
    typeof raw.expected === "number" && (!hasRawCommand || !rawJsonPath || COUNT_JSON_FIELD_RX.test(rawJsonPath));
  const inferStateFromRawExpected =
    typeof raw.expected === "string" && (!hasRawCommand || !rawJsonPath || STATE_JSON_FIELD_RX.test(rawJsonPath));

  let expectedCount = parseOptCount(raw.expectedCount ?? (inferCountFromRawExpected ? raw.expected : undefined), "expectedCount");
  let minCount = parseOptCount(raw.minCount, "minCount");
  const actualCount = parseOptCount(raw.actualCount ?? (typeof raw.actual === "number" ? raw.actual : undefined), "actualCount");
  let unit = typeof raw.unit === "string" && raw.unit.trim() ? raw.unit.trim() : undefined;
  let expectedState =
    typeof (raw.expectedState ?? (inferStateFromRawExpected ? raw.expected : undefined)) === "string"
      ? String(raw.expectedState ?? raw.expected).trim() || undefined
      : undefined;
  const actualState =
    typeof (raw.actualState ?? (typeof raw.actual === "string" ? raw.actual : undefined)) === "string"
      ? String(raw.actualState ?? raw.actual).trim() || undefined
      : undefined;

  const rawAssertions = [
    ...(Array.isArray(raw.expectations) ? raw.expectations : []),
    ...(Array.isArray(raw.assertions) ? raw.assertions : []),
    ...expList,
  ];
  if (hasRawCommand) {
    rawAssertions.unshift({
      command: raw.command.trim(),
      ...(rawJsonPath ? { jsonPath: rawJsonPath } : {}),
      ...(typeof raw.expectContains === "string" ? { expectContains: raw.expectContains } : {}),
      ...(typeof raw.operator === "string" && raw.operator.trim() ? { operator: raw.operator.trim() } : {}),
      ...(raw.expected !== undefined ? { expected: raw.expected } : {}),
      ...(expectedCount !== undefined ? { expectedCount } : {}),
      ...(expectedState !== undefined && raw.expected === undefined ? { expectedState } : {}),
    });
  }

  const parsedAssertions = [];
  const seenKeys = new Set();
  for (const item of rawAssertions) {
    const parsed = parseGoalExpectation(item);
    const key = assertionKey(parsed);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      parsedAssertions.push(parsed);
    }
  }

  const hasExplicitRawCountOp = Boolean(
    (typeof raw.countOperator === "string" && raw.countOperator.trim()) ||
      (typeof raw.operator === "string" && raw.operator.trim() && (expectedCount !== undefined || !expectedState)),
  );
  const hasExplicitRawStateOp = Boolean(
    (typeof raw.stateOperator === "string" && raw.stateOperator.trim()) ||
      (typeof raw.operator === "string" && raw.operator.trim() && expectedState !== undefined),
  );
  let countOperator =
    typeof raw.countOperator === "string" && raw.countOperator.trim()
      ? raw.countOperator.trim()
      : hasExplicitRawCountOp
        ? raw.operator.trim()
        : ">=";
  let stateOperator =
    typeof raw.stateOperator === "string" && raw.stateOperator.trim()
      ? raw.stateOperator.trim()
      : hasExplicitRawStateOp
        ? raw.operator.trim()
        : "==";

  for (const a of parsedAssertions) {
    if (a.kind === "ratio_target" || a.kind === "count_condition") {
      if (expectedCount === undefined && a.expectedCount !== undefined) {
        expectedCount = a.expectedCount;
        if (!hasExplicitRawCountOp && a.operator) countOperator = a.operator;
      }
      if (minCount === undefined && a.minCount !== undefined) minCount = a.minCount;
      if (!unit && a.unit) unit = a.unit;
    } else if (a.kind === "state_condition") {
      if (!expectedState && a.expectedState) {
        expectedState = a.expectedState;
        if (!hasExplicitRawStateOp && a.operator) stateOperator = a.operator;
      }
    }
  }

  // Only infer top-level count goal from command_compare when no explicit count target was declared
  // AND the assertion explicitly targets a count field (or plain stdout number)
  if (expectedCount === undefined) {
    for (const a of parsedAssertions) {
      if (a.kind !== "command_compare") continue;
      if (a.jsonPath && !COUNT_JSON_FIELD_RX.test(a.jsonPath)) continue;
      if (a.operator === ">=" || a.operator === "==" || a.operator === "===" || a.operator === ">" || a.operator === "<=" || a.operator === "<") {
        const n = parseNumberValue(a.expected);
        if (n !== null) {
          expectedCount = n;
          minCount = a.operator === ">" ? n + 1 : n;
          countOperator = a.operator;
          break;
        }
      }
    }
  }

  if (expectedCount !== undefined && minCount === undefined) {
    minCount = countOperator === ">" ? expectedCount + 1 : expectedCount;
  }

  return {
    ...(expectedCount !== undefined ? { expectedCount } : {}),
    ...(minCount !== undefined ? { minCount } : {}),
    ...(actualCount !== undefined ? { actualCount } : {}),
    ...(unit ? { unit } : {}),
    ...(expectedState ? { expectedState } : {}),
    ...(actualState ? { actualState } : {}),
    countOperator,
    stateOperator,
    assertions: parsedAssertions,
  };
}

export function goalContractRequiresShell(contract) {
  if (!contract || !Array.isArray(contract.assertions)) return false;
  return contract.assertions.some((a) => typeof a?.command === "string" && a.command.trim().length > 0);
}

function defaultExecCommand(command, { cwd, env, timeoutMs = 60_000 } = {}) {
  const shellBin = process.platform === "win32" ? (env?.ComSpec || "cmd.exe") : "/bin/sh";
  const shellFlag = process.platform === "win32" ? "/c" : "-c";
  try {
    const stdout = execFileSync(shellBin, [shellFlag, command], {
      cwd,
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { exitCode: 0, stdout: String(stdout || ""), stderr: "" };
  } catch (err) {
    return {
      exitCode: typeof err?.status === "number" ? err.status : 1,
      stdout: String(err?.stdout || ""),
      stderr: String(err?.stderr || err?.message || ""),
    };
  }
}

function extractObservedFromCommand(stdout, jsonPath) {
  const parsed = tryParseJson(stdout);
  if (parsed !== undefined) {
    if (jsonPath) {
      const val = getJsonPath(parsed, jsonPath);
      if (val !== undefined) {
        return { value: val, num: parseNumberValue(val) };
      }
      // Fall back to generic count keys ONLY if caller literally wrote generic "count"
      if (jsonPath.replace(/^\./, "").toLowerCase() !== "count") {
        return { value: undefined, num: null };
      }
    }
    if (typeof parsed === "number") return { value: parsed, num: parsed };
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const k of ["achievedCount", "achieved", "certified", "completed", "passed", "count", "total"]) {
        if (Object.hasOwn(parsed, k)) {
          const n = parseNumberValue(parsed[k]);
          if (n !== null) return { value: parsed[k], num: n };
        }
      }
    }
    return { value: jsonPath ? undefined : parsed, num: null };
  }
  if (jsonPath) {
    return { value: undefined, num: null };
  }
  const trimmed = String(stdout || "").trim();
  const singleNum = parseNumberValue(trimmed);
  if (singleNum !== null) return { value: trimmed, num: singleNum };
  const { partials, fullRatios } = detectPartialClaimsInTexts([trimmed], { strictBatchOnly: false });
  if (partials.length > 0) return { value: trimmed, num: partials[0].achieved };
  if (fullRatios.length > 0) return { value: trimmed, num: fullRatios[0].achieved };
  return { value: trimmed, num: null };
}

function stripTestSuiteClaims(text, expectedUnit = null) {
  if (expectedUnit && /\b(?:tests?|assertions?|specs?|suites?)\b/i.test(expectedUnit)) {
    return String(text || "");
  }
  return String(text || "")
    .replace(/\b(?:all\s+)?(?:\d[\d,]*(?:\s*(?:\/|\bof\b|\bout\s+of\b)\s*\d[\d,]*)?\s+)?(?:(?:unit|integration|e2e|hook|smoke|regression)\s+)?(?:tests?|assertions?|specs?|suites?|test\s+cases?)\s+(?:are\s+|were\s+)?(?:pass(?:ed|ing)?|succeeded|green|ok)\b/gi, " ")
    .replace(/\b(?:all\s+)?(?:\d[\d,]*(?:\s*(?:\/|\bof\b|\bout\s+of\b)\s*\d[\d,]*)?\s+)?(?:unit|integration|e2e|hook|smoke|regression)\s+(?:tests?|assertions?|specs?|suites?|test\s+cases?)\b/gi, " ");
}

function inferObservedCountFromTexts(texts, expectedCount = null, { expectedUnit = null, countOperator = ">=" } = {}) {
  const { partials } = detectPartialClaimsInTexts(texts, { strictBatchOnly: false });
  if (partials.length > 0) {
    return { count: partials[0].achieved, inferredTotal: partials[0].expected, partialHit: partials[0] };
  }
  const filteredTexts = texts.map((t) => stripTestSuiteClaims(t, expectedUnit)).filter((t) => t.trim());
  const { fullRatios } = detectPartialClaimsInTexts(filteredTexts, { strictBatchOnly: false });
  if (fullRatios.length > 0) {
    if (expectedCount !== null && (countOperator === ">=" || countOperator === "==" || countOperator === "===")) {
      const matched = fullRatios.find((r) => r.expected === expectedCount);
      if (matched) {
        return { count: matched.achieved, inferredTotal: matched.expected, partialHit: null };
      }
    } else if (expectedCount === null) {
      const chosen = fullRatios[fullRatios.length - 1];
      return { count: chosen.achieved, inferredTotal: chosen.expected, partialHit: null };
    }
  }
  for (const t of filteredTexts) {
    const parsed = tryParseJson(t);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const k of ["achievedCount", "achieved", "certified", "completed", "passed", "count"]) {
        if (Object.hasOwn(parsed, k)) {
          const n = parseNumberValue(parsed[k]);
          if (n !== null) return { count: n, inferredTotal: null, partialHit: null };
        }
      }
    }
    const str = String(t || "");
    for (const m of str.matchAll(/\b(?:certified|processed|completed|verified|passed|achieved|count)\b/gi)) {
      let pos = (m.index ?? 0) + m[0].length;
      while (pos < str.length && (str[pos] === " " || str[pos] === "\t")) pos += 1;
      if (pos < str.length && (str[pos] === ":" || str[pos] === "=")) {
        pos += 1;
        while (pos < str.length && (str[pos] === " " || str[pos] === "\t")) pos += 1;
      }
      const numM = str.slice(pos).match(/^(\d[\d,]*)\b/);
      if (numM) {
        const n = parseNumberValue(numM[1]);
        if (n !== null) return { count: n, inferredTotal: null, partialHit: null };
      }
    }
  }
  return { count: null, inferredTotal: null, partialHit: null };
}

function inferObservedState(texts, expectedStates = []) {
  for (const t of texts) {
    const parsed = tryParseJson(t);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const k of ["state", "status", "verdict", "phase"]) {
        if (typeof parsed[k] === "string" && parsed[k].trim()) {
          return parsed[k].trim();
        }
      }
    }
    const m = String(t || "").match(/\b(?:state|status|verdict)\s*[:=]\s*["']?([A-Za-z0-9._-]+)["']?/i);
    if (m) return m[1];
  }
  const candidates = (Array.isArray(expectedStates) ? expectedStates : [expectedStates]).filter(Boolean);
  for (const expectedState of candidates) {
    const escaped = String(expectedState).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const negRx = new RegExp(`\\b(not|un|non|no|never|without)[\\s_-]+${escaped}\\b`, "i");
    const falseAssignRx = new RegExp(`\\b${escaped}\\s*(?:=|:)\\s*(?:false|0|no|failed)\\b`, "i");
    const exactRx = new RegExp(`\\b${escaped}\\b`);
    for (const t of texts) {
      const str = String(t || "");
      const negM = str.match(negRx);
      if (negM) return `${negM[1].toUpperCase()} ${expectedState}`;
      const falseM = str.match(falseAssignRx);
      if (falseM) return falseM[0];
      if (exactRx.test(str)) return String(expectedState);
    }
  }
  return null;
}

export async function evaluateGoalContract({
  goalContract = null,
  expect = [],
  cwd = process.cwd(),
  env = process.env,
  execCommand = null,
  observedTexts = [],
  driftTexts = [],
  allowIntrinsicDriftCheck = false,
} = {}) {
  const normalized = normalizeGoalContract(goalContract, expect);
  const evidenceTexts = (Array.isArray(observedTexts) ? observedTexts : [observedTexts])
    .map((t) => scrubSecretsFromText(String(t ?? "")))
    .filter(Boolean);
  const passiveDriftTexts = (Array.isArray(driftTexts) ? driftTexts : [driftTexts])
    .map((t) => scrubSecretsFromText(String(t ?? "")))
    .filter(Boolean);

  if (!normalized && !allowIntrinsicDriftCheck) {
    return {
      checked: false,
      passed: true,
      status: "GREEN",
      verdict: "VERIFIED",
      stamp: "GREEN / VERIFIED",
      expectedCount: null,
      minCount: null,
      achievedCount: null,
      countOperator: ">=",
      unit: null,
      expectedState: null,
      actualState: null,
      stateOperator: "==",
      assertions: [],
      failures: [],
      summary: "No goal contract configured.",
    };
  }

  const assertionResults = [];
  const failures = [];
  const commandOutputs = [];
  let commandAchievedCount = null;
  let commandActualState = null;
  let explicitStatePathConfigured = false;

  const runner =
    typeof execCommand === "function"
      ? execCommand
      : async (cmd) => defaultExecCommand(cmd, { cwd, env });

  for (const spec of normalized?.assertions || []) {
    if (spec.kind === "ratio_target") {
      if (spec.claimedAchieved !== null) {
        failures.push(`Expectation "${spec.raw}" specifies partial progress ${spec.claimedAchieved}/${spec.expectedCount}.`);
        assertionResults.push({
          label: spec.label,
          kind: spec.kind,
          passed: false,
          observed: `${spec.claimedAchieved}/${spec.expectedCount}`,
          expected: `${spec.expectedCount}/${spec.expectedCount}`,
          detail: `Partial target ratio (${spec.claimedAchieved} < ${spec.expectedCount}).`,
        });
      }
      continue;
    }

    if (spec.kind === "count_condition" || spec.kind === "state_condition") {
      continue;
    }

    const res = await runner(spec.command);
    const stdout = scrubSecretsFromText(String(res?.stdout || ""));
    const stderr = scrubSecretsFromText(String(res?.stderr || ""));
    const exitCode = Number(res?.exitCode ?? 1);
    commandOutputs.push(stdout);

    if (exitCode !== 0) {
      const detail = `Command exited ${exitCode}${stderr.trim() ? `: ${stderr.trim().slice(0, 180)}` : ""}`;
      failures.push(`Goal assertion failed (${spec.label}): ${detail}`);
      assertionResults.push({
        label: spec.label,
        kind: spec.kind,
        command: scrubSecretsFromText(spec.command),
        passed: false,
        exitCode,
        observed: stdout.trim().slice(0, 200),
        expected: spec.expected ?? "exit 0",
        detail,
      });
      continue;
    }

    if (spec.kind === "command_contains") {
      const ok = stdout.includes(String(spec.expected));
      if (!ok) {
        failures.push(`Goal assertion failed (${spec.label}): stdout missing "${spec.expected}".`);
      }
      assertionResults.push({
        label: spec.label,
        kind: spec.kind,
        command: scrubSecretsFromText(spec.command),
        passed: ok,
        exitCode,
        observed: stdout.trim().slice(0, 200),
        expected: spec.expected,
        detail: ok ? `Matched "${spec.expected}".` : `Stdout missing "${spec.expected}".`,
      });
      continue;
    }

    if (spec.kind === "command_compare") {
      const extracted = extractObservedFromCommand(stdout, spec.jsonPath);
      const actualVal = extracted.value;
      const missingPath = Boolean(spec.jsonPath) && actualVal === undefined && stripQuotedValue(spec.expected) !== "undefined";
      const cmpVal = extracted.num !== null ? extracted.num : actualVal;
      const matchesExplicitCount =
        normalized?.expectedCount !== undefined &&
        extracted.num !== null &&
        !STATE_JSON_FIELD_RX.test(spec.jsonPath || "") &&
        Number(spec.expected) === normalized.expectedCount;
      const matchesExplicitState =
        normalized?.expectedState !== undefined &&
        extracted.num === null &&
        !COUNT_JSON_FIELD_RX.test(spec.jsonPath || "") &&
        String(spec.expected) === normalized.expectedState;
      const isCountField = !spec.jsonPath || COUNT_JSON_FIELD_RX.test(spec.jsonPath) || matchesExplicitCount;
      const isStateField =
        (!spec.jsonPath && extracted.num === null) ||
        STATE_JSON_FIELD_RX.test(spec.jsonPath || "") ||
        matchesExplicitState;

      if (isCountField && extracted.num !== null && commandAchievedCount === null) {
        commandAchievedCount = extracted.num;
      }
      if (isStateField && spec.jsonPath) {
        explicitStatePathConfigured = true;
      }
      if (isStateField && typeof actualVal === "string" && actualVal.trim() && commandActualState === null) {
        commandActualState = actualVal.trim();
      }
      const ok = !missingPath && compareValues(cmpVal, spec.operator, spec.expected);
      if (!ok) {
        failures.push(
          `Goal assertion failed (${spec.label}): observed ${JSON.stringify(actualVal)}, expected ${spec.operator} ${JSON.stringify(spec.expected)}.`,
        );
      }
      assertionResults.push({
        label: spec.label,
        kind: spec.kind,
        command: scrubSecretsFromText(spec.command),
        passed: ok,
        exitCode,
        observed: actualVal,
        expected: `${spec.operator} ${spec.expected}`,
        detail: ok ? `Satisfied ${spec.operator} ${spec.expected}.` : `Observed ${JSON.stringify(actualVal)} failed ${spec.operator} ${spec.expected}.`,
      });
      continue;
    }

    const cmdDrift = detectPartialClaimsInTexts([stdout], { strictBatchOnly: false });
    if (cmdDrift.partials.length > 0) {
      const p = cmdDrift.partials[0];
      if (commandAchievedCount === null) commandAchievedCount = p.achieved;
      failures.push(`Goal probe "${spec.label}" reported partial progress: ${p.achieved} of ${p.expected}.`);
      assertionResults.push({
        label: spec.label,
        kind: spec.kind,
        command: scrubSecretsFromText(spec.command),
        passed: false,
        exitCode,
        observed: `${p.achieved}/${p.expected}`,
        expected: `${p.expected}/${p.expected}`,
        detail: `Command exited 0 but reported partial progress (${p.achieved} of ${p.expected}).`,
      });
    } else {
      const extracted = extractObservedFromCommand(stdout, spec.jsonPath);
      if (extracted.num !== null && commandAchievedCount === null) {
        commandAchievedCount = extracted.num;
      }
      if (spec.jsonPath && extracted.num === null) {
        explicitStatePathConfigured = true;
        if (typeof extracted.value === "string" && extracted.value.trim()) {
          commandActualState = extracted.value.trim();
        } else if (extracted.value !== undefined && extracted.value !== null && typeof extracted.value !== "object") {
          commandActualState = String(extracted.value);
        }
      }
      assertionResults.push({
        label: spec.label,
        kind: spec.kind,
        command: scrubSecretsFromText(spec.command),
        passed: true,
        exitCode,
        observed: stdout.trim().slice(0, 200),
        expected: "exit 0",
        detail: "Command exited 0.",
      });
    }
  }

  const allEvidenceTexts = [...evidenceTexts, ...commandOutputs];
  const allDriftTexts = [...allEvidenceTexts, ...passiveDriftTexts];
  let expectedCount = normalized?.expectedCount ?? null;
  const countOperator = normalized?.countOperator || ">=";
  const unit = normalized?.unit ?? null;
  const countChecks = [];
  const seenCountKeys = new Set();
  if (expectedCount !== null) {
    seenCountKeys.add(`${countOperator}:${expectedCount}`);
    countChecks.push({
      expected: expectedCount,
      operator: countOperator,
      unit,
      label: `${expectedCount}${unit ? ` ${unit}` : ""}`,
    });
  }
  for (const a of normalized?.assertions || []) {
    if ((a.kind === "count_condition" || a.kind === "ratio_target") && a.expectedCount !== undefined) {
      const op = a.operator || ">=";
      const key = `${op}:${a.expectedCount}`;
      if (!seenCountKeys.has(key)) {
        seenCountKeys.add(key);
        countChecks.push({
          expected: a.expectedCount,
          operator: op,
          unit: a.unit ?? unit,
          label: a.label || `${a.expectedCount}${unit ? ` ${unit}` : ""}`,
        });
      }
    }
  }
  const strictBatchDrift = countChecks.length === 0;
  const textDrift = detectPartialClaimsInTexts(allDriftTexts, { strictBatchOnly: strictBatchDrift });
  const inferred = inferObservedCountFromTexts(allEvidenceTexts, expectedCount, { expectedUnit: unit, countOperator });
  let achievedCount =
    normalized?.actualCount !== undefined
      ? normalized.actualCount
      : commandAchievedCount !== null
        ? commandAchievedCount
        : inferred.count;

  const commandDrift = detectPartialClaimsInTexts(commandOutputs, { strictBatchOnly: false });
  const explicitCountVerified =
    countChecks.length > 0 &&
    commandDrift.partials.length === 0 &&
    (normalized?.actualCount !== undefined || commandAchievedCount !== null) &&
    achievedCount !== null &&
    countChecks.every((c) => compareValues(achievedCount, c.operator, String(c.expected)));

  const isUpperBoundContract = countChecks.length > 0 && countChecks.every((c) => c.operator === "<=" || c.operator === "<");
  if (!isUpperBoundContract && textDrift.partials.length > 0 && (normalized || allowIntrinsicDriftCheck)) {
    const matchingPartial =
      expectedCount !== null
        ? textDrift.partials.find((p) => p.expected === expectedCount)
        : textDrift.partials[0];
    const relevantPartial = matchingPartial || (!explicitCountVerified ? textDrift.partials[0] : null);
    if (relevantPartial) {
      if (expectedCount === null) expectedCount = relevantPartial.expected;
      if (achievedCount === null || achievedCount > relevantPartial.achieved) {
        achievedCount = relevantPartial.achieved;
      }
      const targetLimit = expectedCount ?? relevantPartial.expected;
      if (relevantPartial.achieved < targetLimit) {
        failures.push(
          `Partial completion claim detected (${relevantPartial.raw}): ${relevantPartial.achieved} of ${targetLimit}${unit ? ` ${unit}` : ""} completed (${targetLimit - relevantPartial.achieved} remaining).`,
        );
      }
    }
  }

  if (countChecks.length > 0) {
    for (const check of countChecks) {
      const countPassed = achievedCount !== null && compareValues(achievedCount, check.operator, String(check.expected));
      const checkUnit = check.unit ?? unit;
      if (achievedCount === null) {
        failures.push(
          `Goal contract expected ${check.expected}${checkUnit ? ` ${checkUnit}` : ""}, but no matching live count was observed.`,
        );
      } else if (!countPassed) {
        failures.push(
          `Goal contract incomplete: observed ${achievedCount} / ${check.expected}${checkUnit ? ` ${checkUnit}` : ""} (required ${check.operator} ${check.expected}).`,
        );
      }
      assertionResults.push({
        label: check.label,
        kind: "count_condition",
        passed: countPassed,
        observed: achievedCount,
        expected: `${check.operator} ${check.expected}`,
        detail: countPassed
          ? `Observed ${achievedCount}/${check.expected}${checkUnit ? ` ${checkUnit}` : ""}.`
          : achievedCount === null
            ? "No observed count."
            : `Observed ${achievedCount} failed ${check.operator} ${check.expected}.`,
      });
    }
  }

  const expectedState = normalized?.expectedState ?? null;
  const stateOperator = normalized?.stateOperator || "==";
  const stateChecks = [];
  const seenStateKeys = new Set();
  if (expectedState !== null) {
    seenStateKeys.add(`${stateOperator}:${expectedState}`);
    stateChecks.push({
      expected: expectedState,
      operator: stateOperator,
      label: `state ${stateOperator} ${expectedState}`,
    });
  }
  for (const a of normalized?.assertions || []) {
    if (a.kind === "state_condition" && a.expectedState !== undefined) {
      const op = a.operator || "==";
      const key = `${op}:${a.expectedState}`;
      if (!seenStateKeys.has(key)) {
        seenStateKeys.add(key);
        stateChecks.push({
          expected: a.expectedState,
          operator: op,
          label: a.label || `state ${op} ${a.expectedState}`,
        });
      }
    }
  }
  const actualState =
    normalized?.actualState ??
    commandActualState ??
    (stateChecks.length > 0 && !explicitStatePathConfigured
      ? inferObservedState(allEvidenceTexts, stateChecks.map((s) => s.expected))
      : null);

  for (const sc of stateChecks) {
    const stateOk = actualState !== null && compareValues(actualState, sc.operator, sc.expected);
    if (!stateOk) {
      failures.push(
        `Goal state mismatch: observed ${actualState === null ? "none" : JSON.stringify(actualState)}, expected ${sc.operator} ${JSON.stringify(sc.expected)}.`,
      );
    }
    assertionResults.push({
      label: sc.label,
      kind: "state_condition",
      passed: stateOk,
      observed: actualState,
      expected: `${sc.operator} ${sc.expected}`,
      detail: stateOk ? `State matched ${sc.expected}.` : `Observed state ${actualState ?? "none"}.`,
    });
  }

  const minCount = expectedCount !== null ? (countOperator === ">" ? expectedCount + 1 : expectedCount) : null;
  const checked = Boolean(normalized) || failures.length > 0;
  const passed = failures.length === 0;
  const status = passed ? "GREEN" : "RED";
  const verdict = passed ? "VERIFIED" : "INCOMPLETE";
  const stamp = passed ? "GREEN / VERIFIED" : "RED / INCOMPLETE";

  const countBadge =
    expectedCount !== null
      ? `${achievedCount ?? "?"} / ${expectedCount}${unit ? ` ${unit}` : ""}`
      : expectedState !== null
        ? `state=${actualState ?? "none"} (expected ${expectedState})`
        : `${assertionResults.filter((a) => a.passed).length}/${assertionResults.length} goal assertions passed`;

  const summary = checked
    ? `${stamp} (${countBadge})`
    : "No goal contract configured.";

  return {
    checked,
    passed,
    status,
    verdict,
    stamp,
    expectedCount,
    minCount,
    achievedCount,
    countOperator,
    unit,
    expectedState,
    actualState,
    stateOperator,
    assertions: assertionResults,
    failures,
    summary,
  };
}

function stripExampleClausesLinear(text) {
  const s = String(text || "");
  if (!s) return s;
  const lower = s.toLowerCase();
  const chunks = [];
  let copyFrom = 0;
  let i = 0;
  let noMoreCloseParens = false;
  const parenPrefixes = ["(e.g.", "(such as", "(for example", "(for instance"];
  const quotePrefixes = ["e.g.", "example", "simulated", "mock", "such as"];
  while (i < s.length) {
    if (!noMoreCloseParens && lower[i] === "(" && parenPrefixes.some((p) => lower.startsWith(p, i))) {
      const closeIdx = s.indexOf(")", i + 1);
      if (closeIdx !== -1) {
        if (copyFrom < i) chunks.push(s.slice(copyFrom, i));
        chunks.push(" ");
        i = closeIdx + 1;
        copyFrom = i;
        continue;
      }
      noMoreCloseParens = true;
    }
    if ((i === 0 || !/[a-zA-Z0-9_]/.test(s[i - 1])) && (lower[i] === "e" || lower[i] === "s" || lower[i] === "m")) {
      const matchedKw = quotePrefixes.find(
        (kw) => lower.startsWith(kw, i) && i + kw.length < s.length && /\s/.test(s[i + kw.length]),
      );
      if (matchedKw) {
        let qPos = i + matchedKw.length;
        while (qPos < s.length && /\s/.test(s[qPos])) qPos += 1;
        const q = s[qPos];
        if (q === '"' || q === "'" || q === "`") {
          const endQuote = s.indexOf(q, qPos + 1);
          if (endQuote !== -1) {
            if (copyFrom < i) chunks.push(s.slice(copyFrom, i));
            chunks.push(" ");
            i = endQuote + 1;
            copyFrom = i;
            continue;
          }
        }
      }
    }
    i += 1;
  }
  if (copyFrom === 0) return s;
  if (copyFrom < s.length) chunks.push(s.slice(copyFrom));
  return chunks.join("");
}

export function extractGoalTargetsFromTitle(title) {
  const cleaned = stripExampleClausesLinear(title);
  const out = [];
  const rx = /\b(?:all\s+)?(\d[\d,]*)\s+(apps?|parts?|items?|files?|routes?|endpoints?|pages?|services?|hosts?|targets?|prs?|tasks?|scenarios?|components?|modules?|records?|rows?|users?|jobs?|packages?|repos?)\b/gi;
  for (const m of cleaned.matchAll(rx)) {
    const n = parseNumberValue(m[1]);
    if (n !== null && n >= 2) out.push({ count: n, unit: m[2].toLowerCase() });
  }
  return out;
}
