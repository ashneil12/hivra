#!/usr/bin/env node
import crypto from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  auditWorkspaceDiff,
  createTaskContract,
  inspectCommandForCheats,
  loadActiveContract,
  VALID_RISK_TIERS,
} from "../services/hivra-cli/src/accountability/index.mjs";
import {
  detectPartialClaimsInTexts,
  evaluateGoalContract,
} from "../services/hivra-cli/src/goal-contract.mjs";
import {
  buildQaReceipt,
  buildStarterQaPlan,
  captureBuildStamp,
  QA_TARGET_ENVS,
  validateQaPlan,
  verifyQaReceipt,
  writeQaReceiptFile,
} from "../services/hivra-cli/src/qa/index.mjs";

export const VERIFY_HELP_TEXT = [
  "hivra-verify - Goal contracts, signed QA receipts, diff audits, and anti-cheat verification CLI",
  "",
  "Usage:",
  "  hivra-verify goal-check [--expect <expr>]... [--expected-count <n>] [--expected-state <str>] [--text <str>]... [--cwd <dir>] [--json]",
  "  hivra-verify check-command <command> [--strict-verify] [--protected <glob,...>] [--json]",
  "  hivra-verify qa-plan init [--cwd <dir>] [--env local|cloud_computer|ephemeral_vm] [--url <http-url>] [--out <file.json>] [--json]",
  "  hivra-verify qa-plan validate <plan.json> [--json]",
  "  hivra-verify receipt build --title <title> [--scenario <id:pass|fail>]... [--cwd <dir>] [--hmac-env <VAR>] [--out <file.json>] [--json]",
  "  hivra-verify receipt verify <receipt.json> [--hmac-env <VAR>] [--json]",
  "  hivra-verify diff-audit [--cwd <dir>] [--allow-test-removal] [--allow-test-skip] [--json]",
  "  hivra-verify contract create --goal <text> [--cwd <dir>] [--risk tiny|normal|high] [--req <text>]... [--accountability-dir <dir>] [--allow-replace] [--json]",
  "  hivra-verify contract status [--cwd <dir>] [--accountability-dir <dir>] [--json]",
  "  hivra-verify --version",
  "  hivra-verify --help",
  "",
  "Commands:",
  "  goal-check     Evaluate machine-checkable goal contracts and detect partial-completion claims (exit 1 on RED/INCOMPLETE)",
  "  check-command  Audit a shell command for verification cheats (--no-verify, || true, | cat, protected-path edits; exit 1 if blocked)",
  "  qa-plan        Generate or validate deterministic QA plan JSON with SHA-256 content hashes",
  "  receipt        Build and cryptographically verify SHA-256 / HMAC-SHA256 signed QA receipts (exit 1 on tamper/invalid)",
  "  diff-audit     Audit git working-tree diffs for added lint suppressions, skipped tests, stubs, or silent catches",
  "  contract       Create or inspect immutable HMAC-signed task contracts",
  "",
  "Self-host free with zero account, or skip setup on Hivra Cloud: https://hivra.cloud",
  "",
].join("\n");

const VALUE_FLAGS = new Set([
  "expect",
  "expected-count",
  "expected-state",
  "text",
  "cwd",
  "protected",
  "env",
  "url",
  "out",
  "title",
  "scenario",
  "hmac-env",
  "goal",
  "risk",
  "req",
  "accountability-dir",
]);

const REPEATABLE_FLAGS = new Set(["expect", "text", "protected", "scenario", "req"]);
const FREE_TEXT_FLAGS = new Set(["expect", "text", "goal", "req", "title"]);

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "version",
  "strict-verify",
  "allow-test-removal",
  "allow-test-skip",
  "allow-replace",
]);

function readVerifyVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (typeof pkg?.version === "string" && pkg.version.trim()) return pkg.version.trim();
  } catch {
    // Fall back when run outside staged package layout.
  }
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
    if (VALUE_FLAGS.has(key)) {
      const value = eqIdx >= 0 ? token.slice(eqIdx + 1) : argv[i + 1];
      const looksLikeFlag =
        eqIdx < 0 &&
        typeof value === "string" &&
        (FREE_TEXT_FLAGS.has(key)
          ? value === "-h" || value === "-v" || /^--[a-zA-Z][a-zA-Z0-9-]*$/.test(value)
          : value.startsWith("-"));
      if (value === undefined || value.trim() === "" || looksLikeFlag) {
        throw new Error(`Missing or empty value for "--${key}".`);
      }
      if (eqIdx < 0) i += 1;
      if (REPEATABLE_FLAGS.has(key)) {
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

function readEnvSecret(env, envName, flagName) {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(envName)) {
    throw new Error(`Invalid --${flagName} "${envName}": expected an uppercase env variable name.`);
  }
  const value = String(env?.[envName] || "");
  if (!value) {
    throw new Error(`Environment variable "${envName}" is not set or empty.`);
  }
  return value;
}

function parseScenarioSpec(raw) {
  const str = String(raw || "").trim();
  const idx = str.lastIndexOf(":");
  if (idx <= 0 || idx === str.length - 1) {
    throw new Error(`Invalid --scenario "${raw}": expected "<id>:pass" or "<id>:fail".`);
  }
  const id = str.slice(0, idx).trim();
  const status = str.slice(idx + 1).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id)) {
    throw new Error(`Invalid scenario id "${id}" in --scenario "${raw}".`);
  }
  if (status !== "pass" && status !== "fail" && status !== "blocked_env") {
    throw new Error(`Invalid scenario status "${status}" in --scenario "${raw}": expected pass, fail, or blocked_env.`);
  }
  return {
    id,
    title: id,
    status,
    required: true,
    requiredBoundary: "installed_binary",
    executedAgainst: "installed_binary",
  };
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
      const expectations = Array.isArray(flags.expect) ? flags.expect : [];
      const observedTexts = Array.isArray(flags.text) ? flags.text : [];
      const rawContract = {};
      if (flags["expected-count"] !== undefined) {
        const rawCount = String(flags["expected-count"]).trim();
        if (!/^\d+$/.test(rawCount)) {
          throw new Error(`Invalid --expected-count "${rawCount}": expected a non-negative integer.`);
        }
        rawContract.expectedCount = Number.parseInt(rawCount, 10);
      }
      if (flags["expected-state"] !== undefined) {
        rawContract.expectedState = String(flags["expected-state"]);
      }
      const hasContractFields = Object.keys(rawContract).length > 0;
      if (!hasContractFields && expectations.length === 0 && observedTexts.length === 0) {
        throw new Error("Provide at least one of --expect, --expected-count, --expected-state, or --text.");
      }

      const cwd = flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : process.cwd();
      const result = await evaluateGoalContract({
        goalContract: hasContractFields ? rawContract : null,
        expect: expectations,
        cwd,
        env,
        observedTexts,
        allowIntrinsicDriftCheck: observedTexts.length > 0,
      });
      const partialScan = detectPartialClaimsInTexts(observedTexts);
      const data = { ...result, partialClaims: partialScan.partials };
      const lines = [
        `Goal check: ${result.stamp || (result.passed ? "GREEN / VERIFIED" : "RED / INCOMPLETE")}`,
        `  Summary: ${result.summary || (result.passed ? "All goal assertions satisfied." : "Goal contract failed.")}`,
        ...(result.failures?.length > 0 ? result.failures.map((f) => `  Failure: ${f}`) : []),
      ];
      writeOut(stdout, json, { ok: result.passed, command: "goal-check", data }, lines);
      return result.passed ? 0 : 1;
    }

    if (cmd === "check-command") {
      if (positionals.length !== 2) {
        throw new Error('Usage: hivra-verify check-command "<shell command>" [--strict-verify] [--protected <glob,...>] [--json]');
      }
      const command = positionals[1];
      const protectedPaths = Array.isArray(flags.protected)
        ? flags.protected
            .flatMap((v) => String(v).split(","))
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      const audit = inspectCommandForCheats({
        command,
        protectedPaths,
        strictVerifyCommand: Boolean(flags["strict-verify"]),
      });
      const data = {
        command,
        blocked: audit.blocked,
        violations: audit.violations,
      };
      const lines = audit.blocked
        ? [
            `Command audit: BLOCKED (${audit.violations.length} violation(s))`,
            ...audit.violations.map((v) => `  - [${v.code}] ${v.detail}`),
          ]
        : [`Command audit: CLEAN`, `  Command: ${command}`];
      writeOut(stdout, json, { ok: !audit.blocked, command: "check-command", data }, lines);
      return audit.blocked ? 1 : 0;
    }

    if (cmd === "qa-plan") {
      const sub = positionals[1];
      if (sub === "init") {
        if (positionals.length > 2) {
          throw new Error(`Unexpected extra argument(s): ${positionals.slice(2).join(" ")}.`);
        }
        const cwd = flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : process.cwd();
        const targetEnv = flags.env !== undefined ? String(flags.env).trim() : "local";
        if (!QA_TARGET_ENVS.includes(targetEnv)) {
          throw new Error(`Invalid --env "${targetEnv}". Expected one of: ${QA_TARGET_ENVS.join(", ")}.`);
        }
        let validatedUrl;
        if (flags.url !== undefined) {
          const rawUrl = String(flags.url).trim();
          let parsedUrl;
          try {
            parsedUrl = new URL(rawUrl);
          } catch {
            throw new Error(`Invalid --url "${rawUrl}": expected a valid http:// or https:// URL.`);
          }
          if ((parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") || !parsedUrl.hostname) {
            throw new Error(`Invalid --url "${rawUrl}": only http:// and https:// URLs with a hostname are allowed.`);
          }
          validatedUrl = parsedUrl.toString();
        }
        const starter = buildStarterQaPlan({
          cwd,
          env: targetEnv,
          url: validatedUrl,
        });
        const validated = validateQaPlan(starter);
        let outPath = null;
        if (flags.out !== undefined) {
          outPath = path.resolve(String(flags.out));
          let existingStat = null;
          try {
            existingStat = lstatSync(outPath);
          } catch (err) {
            if (err?.code !== "ENOENT") throw err;
          }
          if (existingStat) {
            if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
              throw new Error(`Refusing to write QA plan to non-regular or symlinked path: ${outPath}`);
            }
          }
          mkdirSync(path.dirname(outPath), { recursive: true });
          const tmp = `${outPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
          try {
            writeFileSync(tmp, `${JSON.stringify(validated.plan, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
            try {
              chmodSync(tmp, 0o600);
            } catch {
              // Ignore on platforms without POSIX chmod.
            }
            renameSync(tmp, outPath);
          } catch (err) {
            try {
              rmSync(tmp, { force: true });
            } catch {
              // Ignore cleanup error.
            }
            throw err;
          }
        }
        const data = {
          planSha256: validated.planSha256,
          scenarioCount: validated.plan.scenarios.length,
          outputPath: outPath,
          plan: validated.plan,
        };
        const lines = [
          `Generated QA plan: ${validated.plan.title}`,
          `  Environment: ${validated.plan.environment.env}`,
          `  Scenarios:   ${validated.plan.scenarios.length}`,
          `  SHA-256:     ${validated.planSha256}`,
          ...(outPath ? [`  Saved to:    ${outPath}`] : []),
        ];
        writeOut(stdout, json, { ok: true, command: "qa-plan init", data }, lines);
        return 0;
      }

      if (sub === "validate") {
        if (positionals.length !== 3) {
          throw new Error("Usage: hivra-verify qa-plan validate <plan.json> [--json]");
        }
        const planPath = path.resolve(positionals[2]);
        const raw = readFileSync(planPath, "utf8");
        let validated;
        try {
          validated = validateQaPlan(raw);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          writeErr(stdout, stderr, json, "qa-plan validate", message);
          return 1;
        }
        const data = {
          planPath,
          valid: true,
          title: validated.plan.title,
          scenarioCount: validated.plan.scenarios.length,
          planSha256: validated.planSha256,
        };
        const lines = [
          `QA plan valid: ${validated.plan.title}`,
          `  Scenarios: ${validated.plan.scenarios.length}`,
          `  SHA-256:   ${validated.planSha256}`,
        ];
        writeOut(stdout, json, { ok: true, command: "qa-plan validate", data }, lines);
        return 0;
      }

      throw new Error('Usage: hivra-verify qa-plan <init|validate> ... Run "hivra-verify --help" for flags.');
    }

    if (cmd === "receipt") {
      const sub = positionals[1];
      if (sub === "build") {
        if (positionals.length > 2) {
          throw new Error(`Unexpected extra argument(s): ${positionals.slice(2).join(" ")}.`);
        }
        if (!flags.title) {
          throw new Error("Missing required flag --title <title>.");
        }
        const cwd = flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : process.cwd();
        const hmacKey =
          flags["hmac-env"] !== undefined ? readEnvSecret(env, String(flags["hmac-env"]), "hmac-env") : undefined;
        const scenarioInputs = Array.isArray(flags.scenario) && flags.scenario.length > 0 ? flags.scenario : ["smoke-check:pass"];
        const scenarios = scenarioInputs.map(parseScenarioSpec);
        const build = captureBuildStamp(cwd);
        const plan = { title: String(flags.title) };
        const planSha256 = crypto.createHash("sha256").update(JSON.stringify(plan), "utf8").digest("hex");
        const runId = `run_${crypto.randomBytes(6).toString("hex")}`;
        const built = buildQaReceipt({
          runId,
          plan,
          planSha256,
          build,
          targetParity: { passed: true },
          hygiene: { passed: true },
          scenarios,
          totalDurationMs: 1,
          hmacKey,
        });
        const receipt = { payload: built.payload, integrity: built.integrity };
        let outPath = null;
        if (flags.out !== undefined) {
          outPath = writeQaReceiptFile(String(flags.out), receipt);
        }
        const data = {
          runId,
          verdict: built.payload.verdict,
          passed: built.payload.passed,
          alg: built.integrity.alg,
          digest: built.integrity.digest,
          outputPath: outPath,
          receipt,
        };
        const lines = [
          `Signed QA receipt: ${runId} (${built.payload.verdict})`,
          `  Integrity: ${built.integrity.alg} ${built.integrity.digest.slice(0, 16)}...`,
          `  Scenarios: ${built.payload.summary.passed}/${built.payload.summary.total} passed`,
          ...(outPath ? [`  Saved to:  ${outPath} (mode 0600)`] : []),
        ];
        writeOut(stdout, json, { ok: true, command: "receipt build", data }, lines);
        return 0;
      }

      if (sub === "verify") {
        if (positionals.length !== 3) {
          throw new Error("Usage: hivra-verify receipt verify <receipt.json> [--hmac-env <VAR>] [--json]");
        }
        const receiptPath = path.resolve(positionals[2]);
        let receipt;
        try {
          receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
        } catch (err) {
          const message = `Failed to parse receipt JSON at ${receiptPath}: ${err instanceof Error ? err.message : String(err)}`;
          writeErr(stdout, stderr, json, "receipt verify", message);
          return 1;
        }
        const hmacKey =
          flags["hmac-env"] !== undefined ? readEnvSecret(env, String(flags["hmac-env"]), "hmac-env") : undefined;
        const verified = verifyQaReceipt(receipt, { hmacKey });
        const lines = verified.valid
          ? [
              `Receipt verification: VALID (${verified.verdict})`,
              `  Algorithm: ${verified.alg}`,
              `  Digest:    ${verified.digest.slice(0, 16)}...`,
              `  Plan:      ${verified.planTitle || "(untitled)"}`,
            ]
          : [
              `Receipt verification: INVALID`,
              `  Reason: ${verified.reason}`,
            ];
        writeOut(stdout, json, { ok: verified.valid, command: "receipt verify", data: verified }, lines);
        return verified.valid ? 0 : 1;
      }

      throw new Error('Usage: hivra-verify receipt <build|verify> ... Run "hivra-verify --help" for flags.');
    }

    if (cmd === "diff-audit") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      const cwd = flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : process.cwd();
      if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
        throw new Error(`Directory not found for --cwd: ${cwd}`);
      }
      const audit = auditWorkspaceDiff({
        cwd,
        allowTestRemoval: Boolean(flags["allow-test-removal"]),
        allowTestSkip: Boolean(flags["allow-test-skip"]),
      });
      const lines = audit.ok
        ? [
            `Diff audit: CLEAN (${audit.stats.changedFiles.length} changed file(s), 0 violations)`,
          ]
        : [
            `Diff audit: FAILED (${audit.violations.length} violation(s))`,
            ...audit.violations.map((v) => `  - [${v.code}] ${v.file || ""}${v.line ? `:${v.line}` : ""} ${v.detail}`),
          ];
      writeOut(stdout, json, { ok: audit.ok, command: "diff-audit", data: audit }, lines);
      return audit.ok ? 0 : 1;
    }

    if (cmd === "contract") {
      const sub = positionals[1] || "status";
      if (positionals.length > 2) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(2).join(" ")}.`);
      }
      const cwd = flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : process.cwd();
      const accountabilityDir =
        flags["accountability-dir"] !== undefined ? path.resolve(String(flags["accountability-dir"])) : undefined;

      if (sub === "create") {
        if (!flags.goal) {
          throw new Error('Missing required flag --goal "<goal description>".');
        }
        const riskTier = flags.risk !== undefined ? String(flags.risk).trim().toLowerCase() : "normal";
        if (!VALID_RISK_TIERS.includes(riskTier)) {
          throw new Error(`Invalid --risk "${riskTier}". Expected one of: ${VALID_RISK_TIERS.join(", ")}.`);
        }
        const requirements = Array.isArray(flags.req)
          ? flags.req.map((desc) => ({ description: String(desc), requiredEvidence: ["test_runner"] }))
          : [];
        const created = createTaskContract({
          cwd,
          goal: String(flags.goal),
          riskTier,
          requirements,
          allowReplace: Boolean(flags["allow-replace"]),
          accountabilityDir,
          env,
        });
        const data = {
          id: created.contract.id,
          riskTier: created.contract.riskTier,
          goal: created.contract.goal,
          requirementsCount: Array.isArray(created.contract.requirements) ? created.contract.requirements.length : 0,
          contractPath: created.contractPath,
          statePath: created.statePath,
        };
        const lines = [
          `Created immutable task contract: ${data.id}`,
          `  Risk tier:    ${data.riskTier}`,
          `  Goal:         ${data.goal}`,
          `  Requirements: ${data.requirementsCount}`,
          `  Saved to:     ${data.contractPath} (read-only)`,
        ];
        writeOut(stdout, json, { ok: true, command: "contract create", data }, lines);
        return 0;
      }

      if (sub === "status") {
        const active = loadActiveContract({ cwd, accountabilityDir, env });
        const data = active.exists
          ? {
              exists: true,
              valid: Boolean(active.valid),
              tampered: Boolean(active.tampered),
              id: active.contract?.id || null,
              goal: active.contract?.goal || null,
              riskTier: active.contract?.riskTier || null,
              status: active.state?.status || null,
            }
          : { exists: false, valid: false, tampered: false };
        const lines = !active.exists
          ? ["No active task contract in this workspace."]
          : active.tampered
            ? ["Task contract: TAMPERED (integrity check failed)"]
            : [
                `Active task contract: ${data.id} (${data.status})`,
                `  Risk tier: ${data.riskTier}`,
                `  Goal:      ${data.goal}`,
              ];
        writeOut(stdout, json, { ok: !active.tampered, command: "contract status", data }, lines);
        return active.tampered ? 1 : 0;
      }

      throw new Error(`Unknown contract subcommand "${sub}". Use "create" or "status".`);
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
