#!/usr/bin/env node
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  VALID_RISK_TIERS,
  auditWorkspaceDiff,
  createTaskContract,
  inspectCommandForCheats,
  loadActiveContract,
} from "../services/hivra-cli/src/accountability/index.mjs";
import {
  detectPartialClaimsInTexts,
  evaluateGoalContract,
  normalizeGoalContract,
} from "../services/hivra-cli/src/goal-contract.mjs";
import {
  buildStarterQaPlan,
  runQaPlan,
  validateQaPlan,
  verifyQaReceipt,
} from "../services/hivra-cli/src/qa/index.mjs";

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

export const VERIFY_HELP_TEXT = [
  "hivra-verify - Immutable goal contracts, signed QA receipts, and agent accountability gates",
  "",
  "Usage:",
  "  hivra-verify goal-check [--expect <expr>] [--expected-count <n>] [--expected-state <state>]",
  "                          [--text <claim>] [--cwd <dir>] [--json]",
  "  hivra-verify partial-check [--text <claim>] [--file <path>] [--strict-batch] [--json]",
  "  hivra-verify qa-plan init [--cwd <dir>] [--repo-name <name>] [--env <local|cloud_computer|ephemeral_vm>]",
  "                            [--url <url>] [--out <plan.json>] [--json]",
  "  hivra-verify qa-plan validate <plan.json> [--json]",
  "  hivra-verify qa-run <plan.json> [--cwd <dir>] [--out <receipt.json>] [--hmac-key-env <VAR>] [--json]",
  "  hivra-verify receipt-verify <receipt.json> [--hmac-key-env <VAR>] [--json]",
  "  hivra-verify cheat-check <command> [--strict] [--json]",
  "  hivra-verify diff-audit [--cwd <dir>] [--json]",
  "  hivra-verify contract status [--cwd <dir>] [--dir <accountability-dir>] [--json]",
  "  hivra-verify contract create --goal <text> [--risk <tiny|normal|high>] [--req <text>]",
  "                               [--cwd <dir>] [--dir <accountability-dir>] [--allow-replace] [--json]",
  "  hivra-verify --version",
  "  hivra-verify --help",
  "",
  "Exit codes:",
  "  0  Verification passed / command succeeded",
  "  1  Verification failed (contract unmet, partial claim, tampered receipt, or cheat detected)",
  "  2  Invalid arguments or runtime error",
  "",
].join("\n");

const SINGLE_VALUE_FLAGS = new Set([
  "expected-count",
  "expected-state",
  "cwd",
  "file",
  "repo-name",
  "env",
  "url",
  "out",
  "hmac-key-env",
  "goal",
  "risk",
  "dir",
]);

const MULTI_VALUE_FLAGS = new Set(["expect", "text", "req"]);
const BOOLEAN_FLAGS = new Set(["json", "help", "version", "strict-batch", "strict", "allow-replace"]);

function readVerifyVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (typeof pkg?.version === "string" && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return "0.1.0";
}

export function parseVerifyArgs(argv) {
  const positionals = [];
  const flags = {};
  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "-h" || token === "--help") {
      flags.help = true;
      continue;
    }
    if (token === "-v" || token === "--version") {
      flags.version = true;
      continue;
    }
    if (!token.startsWith("--")) {
      if (token.startsWith("-")) {
        throw new Error(`Unknown flag "${token}". Run "hivra-verify --help" for usage.`);
      }
      positionals.push(token);
      continue;
    }
    const eqIdx = token.indexOf("=");
    const key = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      if (eqIdx >= 0) {
        throw new Error(`Flag "--${key}" does not take a value.`);
      }
      flags[key] = true;
      continue;
    }
    if (SINGLE_VALUE_FLAGS.has(key) || MULTI_VALUE_FLAGS.has(key)) {
      const value = eqIdx >= 0 ? token.slice(eqIdx + 1) : argv[i + 1];
      if (value === undefined || value.trim() === "" || (eqIdx < 0 && value.startsWith("-"))) {
        throw new Error(`Missing or empty value for "--${key}".`);
      }
      if (eqIdx < 0) i += 1;
      if (MULTI_VALUE_FLAGS.has(key)) {
        if (!Array.isArray(flags[key])) flags[key] = [];
        flags[key].push(value);
      } else {
        flags[key] = value;
      }
      continue;
    }
    throw new Error(`Unknown flag "--${key}". Run "hivra-verify --help" for usage.`);
  }
  return { positionals, flags };
}

function validateSafePathArg(raw, label) {
  const s = String(raw || "");
  if (!s.trim() || s.includes("\0")) {
    throw new Error(`Invalid --${label} path.`);
  }
  return path.resolve(s);
}

function assertNotSymlinkIfExists(filePath, label) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink for ${label}: ${filePath}`);
    }
    if (st.isDirectory()) {
      throw new Error(`Refusing directory path for file ${label}: ${filePath}`);
    }
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
}

function readRegularFileBounded(filePath) {
  if (typeof filePath !== "string" || !filePath.trim() || filePath.includes("\0")) {
    throw new Error("Invalid file path.");
  }
  const abs = path.resolve(filePath);
  let st;
  try {
    st = lstatSync(abs);
  } catch (err) {
    throw new Error(`Cannot read file "${filePath}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing non-regular file or symlink: ${filePath}`);
  }
  if (st.size > MAX_FILE_BYTES) {
    throw new Error(`File exceeds maximum allowed size (${MAX_FILE_BYTES} bytes).`);
  }
  return readFileSync(abs, "utf8");
}

function resolveOptionalHmacKey(flags, env) {
  if (flags["hmac-key-env"] === undefined) return undefined;
  const envName = String(flags["hmac-key-env"]).trim();
  if (!ENV_NAME_RE.test(envName)) {
    throw new Error(`Invalid --hmac-key-env "${envName}": expected an uppercase env variable name.`);
  }
  const val = String(env?.[envName] || "");
  if (!val) {
    throw new Error(`Environment variable "${envName}" is not set or empty.`);
  }
  return val;
}

function writeOut(stdout, json, payload, lines) {
  if (json) {
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    stdout.write(`${lines.join("\n")}\n`);
  }
}

function writeErr(stdout, stderr, json, cmd, message) {
  try {
    if (json) {
      stdout.write(`${JSON.stringify({ ok: false, command: cmd, error: message }, null, 2)}\n`);
    } else {
      stderr.write(`Error: ${message}\n`);
    }
  } catch {
    if (json) {
      try {
        stderr.write(`Error: ${message}\n`);
      } catch {
        // Ignore broken pipe on stderr.
      }
    }
  }
}

export async function runVerifyCli(
  argv,
  { stdout = process.stdout, stderr = process.stderr, env = process.env } = {},
) {
  const wantsJson = Array.isArray(argv) && argv.includes("--json");
  let parsed;
  try {
    parsed = parseVerifyArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeErr(stdout, stderr, wantsJson, "parse", message);
    return 2;
  }

  const { positionals, flags } = parsed;
  const cmd = positionals[0] || "help";
  const json = Boolean(flags.json);

  if (flags.version || cmd === "version") {
    const version = readVerifyVersion();
    writeOut(stdout, json, { ok: true, command: "version", data: { name: "hivra-verify", version } }, [
      `hivra-verify v${version}`,
    ]);
    return 0;
  }

  if (flags.help || cmd === "help") {
    stdout.write(VERIFY_HELP_TEXT);
    return 0;
  }

  try {
    if (cmd === "goal-check") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      const cwd = flags.cwd !== undefined ? validateSafePathArg(flags.cwd, "cwd") : process.cwd();
      const rawContract = {};
      if (flags["expected-count"] !== undefined) {
        const rawCount = String(flags["expected-count"]).trim();
        if (!/^\d+$/.test(rawCount)) {
          throw new Error(`Invalid --expected-count "${flags["expected-count"]}": expected a non-negative integer.`);
        }
        rawContract.expectedCount = Number.parseInt(rawCount, 10);
      }
      if (flags["expected-state"] !== undefined) {
        rawContract.expectedState = String(flags["expected-state"]).trim();
      }
      const expectList = Array.isArray(flags.expect) ? flags.expect : [];
      const observedTexts = Array.isArray(flags.text) ? flags.text : [];
      const hasContract = Object.keys(rawContract).length > 0 || expectList.length > 0;
      if (!hasContract && observedTexts.length === 0) {
        throw new Error("Provide at least one --expect, --expected-count, --expected-state, or --text input.");
      }
      const normalized = hasContract ? normalizeGoalContract(rawContract, expectList) : null;
      const result = await evaluateGoalContract({
        goalContract: normalized,
        cwd,
        env,
        observedTexts,
        driftTexts: observedTexts,
        allowIntrinsicDriftCheck: observedTexts.length > 0,
      });
      const lines = [
        `Goal contract: ${result.stamp || (result.passed ? "GREEN / VERIFIED" : "RED / INCOMPLETE")}`,
        `Checked:       ${result.checked ? "yes" : "no"}`,
        ...(Array.isArray(result.reasons) && result.reasons.length > 0
          ? result.reasons.map((r) => `  - ${r}`)
          : []),
      ];
      writeOut(stdout, json, { ok: Boolean(result.passed), command: "goal-check", data: result }, lines);
      return result.passed ? 0 : 1;
    }

    if (cmd === "partial-check") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      const texts = [...(Array.isArray(flags.text) ? flags.text : [])];
      if (flags.file !== undefined) {
        texts.push(readRegularFileBounded(flags.file));
      }
      if (texts.length === 0) {
        throw new Error('Provide text via "--text <claim>" or "--file <path>".');
      }
      const result = detectPartialClaimsInTexts(texts, { strictBatchOnly: Boolean(flags["strict-batch"]) });
      const clean = result.partials.length === 0;
      const lines = clean
        ? ["Partial-claim check: CLEAN (no partial completion claims detected)."]
        : [
            `Partial-claim check: DETECTED (${result.partials.length} partial claim(s))`,
            ...result.partials.map((p) => `  - ${p.achieved} of ${p.expected}: "${p.raw || p.excerpt || ""}"`),
          ];
      writeOut(stdout, json, { ok: clean, command: "partial-check", data: { clean, ...result } }, lines);
      return clean ? 0 : 1;
    }

    if (cmd === "qa-plan") {
      const sub = positionals[1];
      if (sub === "init") {
        if (positionals.length > 2) {
          throw new Error(`Unexpected extra argument(s): ${positionals.slice(2).join(" ")}.`);
        }
        const cwd = flags.cwd !== undefined ? validateSafePathArg(flags.cwd, "cwd") : process.cwd();
        const plan = buildStarterQaPlan({
          cwd,
          repoName: flags["repo-name"] !== undefined ? String(flags["repo-name"]).trim() : undefined,
          env: flags.env !== undefined ? String(flags.env).trim() : "local",
          url: flags.url !== undefined ? String(flags.url).trim() : undefined,
        });
        let outputPath = null;
        if (flags.out !== undefined) {
          outputPath = validateSafePathArg(flags.out, "out");
          assertNotSymlinkIfExists(outputPath, "--out");
          mkdirSync(path.dirname(outputPath), { recursive: true });
          writeFileSync(outputPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
        }
        const data = { plan, ...(outputPath ? { outputPath } : {}) };
        if (json) {
          stdout.write(`${JSON.stringify({ ok: true, command: "qa-plan", data }, null, 2)}\n`);
        } else if (outputPath) {
          stdout.write(`Wrote starter QA plan "${plan.title}" (${plan.scenarios.length} scenario(s)) to ${outputPath}\n`);
        } else {
          stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
        }
        return 0;
      }
      if (sub === "validate") {
        if (positionals.length !== 3) {
          throw new Error('Usage: hivra-verify qa-plan validate <plan.json> [--json]');
        }
        const raw = readRegularFileBounded(positionals[2]);
        const validated = validateQaPlan(raw);
        const data = {
          valid: true,
          title: validated.plan.title,
          planSha256: validated.planSha256,
          environment: validated.plan.environment,
          scenarioCount: validated.plan.scenarios.length,
        };
        writeOut(
          stdout,
          json,
          { ok: true, command: "qa-plan", data },
          [
            `QA plan valid: ${data.title}`,
            `  SHA-256:     ${data.planSha256}`,
            `  Environment: ${data.environment.env} (${data.environment.os})`,
            `  Scenarios:   ${data.scenarioCount}`,
          ],
        );
        return 0;
      }
      throw new Error(`Unknown qa-plan subcommand "${sub || ""}". Use "qa-plan init" or "qa-plan validate <plan.json>".`);
    }

    if (cmd === "qa-run") {
      if (positionals.length !== 2) {
        throw new Error('Usage: hivra-verify qa-run <plan.json> [--cwd <dir>] [--out <receipt.json>] [--hmac-key-env <VAR>] [--json]');
      }
      const rawPlan = readRegularFileBounded(positionals[1]);
      const cwd = flags.cwd !== undefined ? validateSafePathArg(flags.cwd, "cwd") : process.cwd();
      const hmacKey = resolveOptionalHmacKey(flags, env);
      let receiptOutputPath;
      if (flags.out !== undefined) {
        receiptOutputPath = validateSafePathArg(flags.out, "out");
        assertNotSymlinkIfExists(receiptOutputPath, "--out");
      }
      const result = await runQaPlan({
        planInput: rawPlan,
        repoDir: cwd,
        receiptOutputPath,
        hmacKey,
        env,
      });
      const data = {
        ok: result.ok,
        verdict: result.verdict,
        runId: result.receipt?.payload?.runId || null,
        integrity: result.receipt?.integrity || null,
        summary: result.coverage?.summary || null,
        receiptPath: result.receiptPath || null,
      };
      writeOut(
        stdout,
        json,
        { ok: Boolean(result.ok), command: "qa-run", data },
        [
          `QA run verdict: ${result.verdict}`,
          `  Run ID:    ${data.runId || "unknown"}`,
          `  Integrity: ${data.integrity?.alg || "none"}:${data.integrity?.digest || ""}`,
          ...(data.receiptPath ? [`  Receipt:   ${data.receiptPath}`] : []),
        ],
      );
      return result.ok ? 0 : 1;
    }

    if (cmd === "receipt-verify") {
      if (positionals.length !== 2) {
        throw new Error('Usage: hivra-verify receipt-verify <receipt.json> [--hmac-key-env <VAR>] [--json]');
      }
      const raw = readRegularFileBounded(positionals[1]);
      let receipt;
      try {
        receipt = JSON.parse(raw);
      } catch (err) {
        throw new Error(`Invalid receipt JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
      const hmacKey = resolveOptionalHmacKey(flags, env);
      const verified = verifyQaReceipt(receipt, { hmacKey });
      const data = {
        valid: Boolean(verified.valid),
        reason: verified.reason || null,
        verdict: receipt?.payload?.verdict || null,
        alg: receipt?.integrity?.alg || null,
        runId: receipt?.payload?.runId || null,
      };
      writeOut(
        stdout,
        json,
        { ok: data.valid, command: "receipt-verify", data },
        [
          `Receipt verification: ${data.valid ? "VALID" : "INVALID"}`,
          ...(data.alg ? [`  Algorithm: ${data.alg}`] : []),
          ...(data.verdict ? [`  Verdict:   ${data.verdict}`] : []),
          ...(data.reason ? [`  Reason:    ${data.reason}`] : []),
        ],
      );
      return data.valid ? 0 : 1;
    }

    if (cmd === "cheat-check") {
      if (positionals.length < 2) {
        throw new Error('Usage: hivra-verify cheat-check <command> [--strict] [--json]');
      }
      const command = positionals.slice(1).join(" ");
      const result = inspectCommandForCheats({
        command,
        strictVerifyCommand: Boolean(flags.strict),
      });
      const violations = Array.isArray(result.violations) ? result.violations : [];
      const clean = violations.length === 0;
      writeOut(
        stdout,
        json,
        { ok: clean, command: "cheat-check", data: { clean, command, violations } },
        clean
          ? [`Cheat check: CLEAN (${command})`]
          : [
              `Cheat check: BLOCKED (${violations.length} violation(s))`,
              ...violations.map((v) => `  - [${v.code}] ${v.detail}`),
            ],
      );
      return clean ? 0 : 1;
    }

    if (cmd === "diff-audit") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      const cwd = flags.cwd !== undefined ? validateSafePathArg(flags.cwd, "cwd") : process.cwd();
      const result = auditWorkspaceDiff({ cwd });
      const violations = Array.isArray(result.violations) ? result.violations : [];
      const lines = result.ok
        ? [
            `Diff audit: CLEAN (${result.stats?.changedFiles?.length || 0} changed file(s), ${result.stats?.highRiskFiles?.length || 0} high-risk)`,
          ]
        : [
            `Diff audit: FAILED (${violations.length} violation(s))`,
            ...violations.map((v) => `  - [${v.code || "VIOLATION"}] ${v.detail || v.message || JSON.stringify(v)}`),
          ];
      writeOut(stdout, json, { ok: Boolean(result.ok), command: "diff-audit", data: result }, lines);
      return result.ok ? 0 : 1;
    }

    if (cmd === "contract") {
      const sub = positionals[1] || "status";
      if (positionals.length > 2) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(2).join(" ")}.`);
      }
      const cwd = flags.cwd !== undefined ? validateSafePathArg(flags.cwd, "cwd") : process.cwd();
      const accountabilityDir =
        flags.dir !== undefined ? validateSafePathArg(flags.dir, "dir") : undefined;

      if (sub === "status") {
        const active = loadActiveContract({ cwd, accountabilityDir, env });
        const lines = !active.exists
          ? ["Active contract: none"]
          : active.tampered
            ? ["Active contract: TAMPERED"]
            : [
                `Active contract: ${active.contract?.id || "active"} (${active.state?.status || "active"})`,
                `  Goal: ${active.contract?.goal || ""}`,
                `  Risk: ${active.contract?.riskTier || "normal"}`,
              ];
        writeOut(
          stdout,
          json,
          { ok: !active.tampered, command: "contract", data: active },
          lines,
        );
        return active.tampered ? 1 : 0;
      }

      if (sub === "create") {
        if (!flags.goal) {
          throw new Error('Missing --goal <text>. Usage: hivra-verify contract create --goal <text> [--risk <tiny|normal|high>]');
        }
        const riskTier = flags.risk !== undefined ? String(flags.risk).trim().toLowerCase() : "normal";
        if (!VALID_RISK_TIERS.includes(riskTier)) {
          throw new Error(`Invalid --risk "${riskTier}". Expected one of: ${VALID_RISK_TIERS.join(", ")}.`);
        }
        const requirements = Array.isArray(flags.req) ? flags.req : [];
        const created = createTaskContract({
          cwd,
          goal: String(flags.goal).trim(),
          requirements,
          riskTier,
          allowReplace: Boolean(flags["allow-replace"]),
          accountabilityDir,
          env,
        });
        writeOut(
          stdout,
          json,
          { ok: true, command: "contract", data: created },
          [
            `Created immutable task contract: ${created.contract.id}`,
            `  Goal: ${created.contract.goal}`,
            `  Risk: ${created.contract.riskTier}`,
            `  File: ${created.contractPath}`,
          ],
        );
        return 0;
      }

      throw new Error(`Unknown contract subcommand "${sub}". Use "contract status" or "contract create --goal <text>".`);
    }

    writeErr(stdout, stderr, json, cmd, `Unknown command "${cmd}". Run "hivra-verify --help" for usage.`);
    return 2;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeErr(stdout, stderr, json, cmd, message);
    return 2;
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isExecutedDirectly()) {
  const ignoreEpipe = (err) => {
    if (err && err.code === "EPIPE") {
      process.exitCode = 0;
      return;
    }
    throw err;
  };
  process.stdout.on("error", ignoreEpipe);
  process.stderr.on("error", ignoreEpipe);
  runVerifyCli(process.argv.slice(2))
    .then((code) => {
      if (typeof code === "number" && code !== 0) {
        process.exitCode = code;
      }
    })
    .catch((err) => {
      try {
        process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      } catch {
        // Ignore broken pipe on stderr.
      }
      process.exitCode = 2;
    });
}
