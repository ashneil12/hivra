#!/usr/bin/env node
import crypto from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  attachEpipeHandlers,
  formatActionableError,
  hasJsonFlagBeforeDashDash,
  readBoundedRegularFile,
  readBoundedStdin,
} from "../services/hivra-cli/src/cli-ergonomics.mjs";
import { VERIFY_HELP_RESOLVER, VERIFY_HELP_TEXT } from "../services/hivra-cli/src/verify-help.mjs";

export { VERIFY_HELP_TEXT };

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
  "force",
  "stdin",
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
  const flags = Object.create(null);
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
        throw new Error(`Missing or empty value for "--${key}". Run "hivra-verify --help" for usage.`);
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
    throw new Error(
      formatActionableError(
        `Invalid --${flagName} "${envName}": expected an uppercase env variable name.`,
        'hivra-verify receipt build --title "Smoke" --hmac-env QA_HMAC_KEY --json',
      ),
    );
  }
  const value = String(env?.[envName] || "");
  if (!value) {
    throw new Error(
      formatActionableError(
        `Environment variable "${envName}" is not set or empty.`,
        `export ${envName}=<secret> && hivra-verify receipt build --title "Smoke" --hmac-env ${envName} --json`,
      ),
    );
  }
  return value;
}

function parseScenarioSpec(raw) {
  const str = String(raw || "").trim();
  const idx = str.lastIndexOf(":");
  if (idx <= 0 || idx === str.length - 1) {
    throw new Error(
      formatActionableError(
        `Invalid --scenario "${raw}": expected "<id>:pass" or "<id>:fail".`,
        'hivra-verify receipt build --title "Smoke" --scenario cli-help:pass --json',
      ),
    );
  }
  const id = str.slice(0, idx).trim();
  const status = str.slice(idx + 1).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id)) {
    throw new Error(
      formatActionableError(
        `Invalid scenario id "${id}" in --scenario "${raw}".`,
        'hivra-verify receipt build --title "Smoke" --scenario cli-help:pass --json',
      ),
    );
  }
  if (status !== "pass" && status !== "fail" && status !== "blocked_env") {
    throw new Error(
      formatActionableError(
        `Invalid scenario status "${status}" in --scenario "${raw}": expected pass, fail, or blocked_env.`,
        'hivra-verify receipt build --title "Smoke" --scenario cli-help:pass --json',
      ),
    );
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
  { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env } = {},
) {
  const wantsJson = hasJsonFlagBeforeDashDash(argv);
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

  const writeHelpText = (text) => {
    const clean = text.endsWith("\n") ? text.slice(0, -1) : text;
    if (json) {
      stdout.write(`${JSON.stringify({ ok: true, help: clean })}\n`);
    } else {
      stdout.write(`${clean}\n`);
    }
  };

  if (flags.help || cmd === "help") {
    if (cmd === "help" && positionals[1]) {
      const subHelp = VERIFY_HELP_RESOLVER.getSubcommandHelp(positionals[1], positionals[2]);
      if (!subHelp) {
        writeErr(stdout, stderr, json, "help", `Unknown command "${positionals[1]}". Run "hivra-verify --help" for usage.`);
        return 2;
      }
      writeHelpText(subHelp);
      return 0;
    }
    if (flags.help && positionals[0] && cmd !== "help") {
      const subHelp = VERIFY_HELP_RESOLVER.getSubcommandHelp(positionals[0], positionals[1]);
      if (!subHelp) {
        writeErr(stdout, stderr, json, cmd, `Unknown command "${positionals[0]}". Run "hivra-verify --help" for usage.`);
        return 2;
      }
      writeHelpText(subHelp);
      return 0;
    }
    writeHelpText(VERIFY_HELP_TEXT);
    return 0;
  }

  try {
    if (cmd === "status") {
      const { loadActiveContract } = await import("../services/hivra-cli/src/accountability/index.mjs");
      if (positionals.length > 1) {
        throw new Error(
          formatActionableError(
            `Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`,
            "hivra-verify status --json",
          ),
        );
      }
      const cwd = flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : process.cwd();
      const accountabilityDir =
        flags["accountability-dir"] !== undefined ? path.resolve(String(flags["accountability-dir"])) : undefined;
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
      writeOut(stdout, json, { ok: !active.tampered, command: "status", data }, lines);
      return active.tampered ? 1 : 0;
    }

    if (cmd === "goal-check") {
      const {
        detectPartialClaimsInTexts,
        evaluateGoalContract,
      } = await import("../services/hivra-cli/src/goal-contract.mjs");
      if (positionals.length > 1) {
        throw new Error(
          formatActionableError(
            `Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`,
            'hivra-verify goal-check --text "All tests pass" --json',
          ),
        );
      }
      const expectations = Array.isArray(flags.expect) ? flags.expect : [];
      const observedTexts = Array.isArray(flags.text) ? flags.text : [];
      const rawContract = {};
      if (flags["expected-count"] !== undefined) {
        const rawCount = String(flags["expected-count"]).trim();
        if (!/^\d+$/.test(rawCount)) {
          throw new Error(
            formatActionableError(
              `Invalid --expected-count "${rawCount}": expected a non-negative integer.`,
              'hivra-verify goal-check --expected-count 3 --expect "count:3" --json',
            ),
          );
        }
        rawContract.expectedCount = Number.parseInt(rawCount, 10);
      }
      if (flags["expected-state"] !== undefined) {
        rawContract.expectedState = String(flags["expected-state"]);
      }
      const hasContractFields = Object.keys(rawContract).length > 0;
      if (!hasContractFields && expectations.length === 0 && observedTexts.length === 0) {
        throw new Error(
          formatActionableError(
            "Provide at least one of --expect, --expected-count, --expected-state, or --text.",
            'hivra-verify goal-check --text "All tests pass" --json',
          ),
        );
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
      const { inspectCommandForCheats } = await import("../services/hivra-cli/src/accountability/index.mjs");
      let command = "";
      if (flags.stdin) {
        if (positionals.length > 1) {
          throw new Error(
            formatActionableError(
              "Pass either a positional command or --stdin, not both.",
              'echo "git commit --no-verify" | hivra-verify check-command --stdin --json',
            ),
          );
        }
        if (!stdin || stdin.isTTY) {
          throw new Error(
            formatActionableError(
              "No piped command provided on stdin for --stdin.",
              'echo "git commit --no-verify" | hivra-verify check-command --stdin --json',
            ),
          );
        }
        command = (await readBoundedStdin(stdin, { maxBytes: 256 * 1024 })).trim();
        if (!command) {
          throw new Error(
            formatActionableError(
              "Standard input was empty for check-command --stdin.",
              'echo "git commit --no-verify" | hivra-verify check-command --stdin --json',
            ),
          );
        }
      } else {
        if (positionals.length !== 2) {
          throw new Error(
            formatActionableError(
              'Missing shell command. Usage: hivra-verify check-command "<shell command>" [--strict-verify] [--protected <glob,...>] [--json]',
              'hivra-verify check-command "git commit --no-verify" --json',
            ),
          );
        }
        command = positionals[1];
      }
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
      const {
        buildStarterQaPlan,
        QA_TARGET_ENVS,
        validateQaPlan,
      } = await import("../services/hivra-cli/src/qa/index.mjs");
      const sub = positionals[1];
      if (sub === "init") {
        if (positionals.length > 2) {
          throw new Error(
            formatActionableError(
              `Unexpected extra argument(s): ${positionals.slice(2).join(" ")}.`,
              "hivra-verify qa-plan init --out ./qa-plan.json --json",
            ),
          );
        }
        const cwd = flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : process.cwd();
        const targetEnv = flags.env !== undefined ? String(flags.env).trim() : "local";
        if (!QA_TARGET_ENVS.includes(targetEnv)) {
          throw new Error(
            formatActionableError(
              `Invalid --env "${targetEnv}". Expected one of: ${QA_TARGET_ENVS.join(", ")}.`,
              "hivra-verify qa-plan init --env local --out ./qa-plan.json --json",
            ),
          );
        }
        let validatedUrl;
        if (flags.url !== undefined) {
          const rawUrl = String(flags.url).trim();
          let parsedUrl;
          try {
            parsedUrl = new URL(rawUrl);
          } catch {
            throw new Error(
              formatActionableError(
                `Invalid --url "${rawUrl}": expected a valid http:// or https:// URL.`,
                "hivra-verify qa-plan init --env local --url http://127.0.0.1:3000 --json",
              ),
            );
          }
          if ((parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") || !parsedUrl.hostname) {
            throw new Error(
              formatActionableError(
                `Invalid --url "${rawUrl}": only http:// and https:// URLs with a hostname are allowed.`,
                "hivra-verify qa-plan init --env local --url http://127.0.0.1:3000 --json",
              ),
            );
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
          throw new Error(
            formatActionableError(
              "Missing plan file path. Usage: hivra-verify qa-plan validate <plan.json> [--json]",
              "hivra-verify qa-plan validate ./qa-plan.json --json",
            ),
          );
        }
        const planPath = path.resolve(positionals[2]);
        let raw;
        try {
          raw = readBoundedRegularFile(planPath, { label: "QA plan file", maxBytes: 2 * 1024 * 1024 });
        } catch (err) {
          const reason =
            err?.code === "ENOENT"
              ? `QA plan file not found: ${positionals[2]}`
              : err instanceof Error
                ? err.message
                : `Cannot read QA plan "${positionals[2]}": ${String(err)}`;
          throw new Error(formatActionableError(reason, "hivra-verify qa-plan validate ./qa-plan.json --json"));
        }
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

      throw new Error(
        formatActionableError(
          'Usage: hivra-verify qa-plan <init|validate> ... Run "hivra-verify qa-plan --help" for flags.',
          "hivra-verify qa-plan init --out ./qa-plan.json --json",
        ),
      );
    }

    if (cmd === "receipt") {
      const {
        buildQaReceipt,
        captureBuildStamp,
        verifyQaReceipt,
        writeQaReceiptFile,
      } = await import("../services/hivra-cli/src/qa/index.mjs");
      const sub = positionals[1];
      if (sub === "build") {
        if (positionals.length > 2) {
          throw new Error(
            formatActionableError(
              `Unexpected extra argument(s): ${positionals.slice(2).join(" ")}.`,
              'hivra-verify receipt build --title "CLI Smoke" --out ./receipt.json --json',
            ),
          );
        }
        if (!flags.title) {
          throw new Error(
            formatActionableError(
              "Missing required flag --title <title>.",
              'hivra-verify receipt build --title "CLI Smoke" --scenario help:pass --out ./receipt.json --json',
            ),
          );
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
          throw new Error(
            formatActionableError(
              "Missing receipt file path. Usage: hivra-verify receipt verify <receipt.json> [--hmac-env <VAR>] [--json]",
              "hivra-verify receipt verify ./receipt.json --json",
            ),
          );
        }
        const receiptPath = path.resolve(positionals[2]);
        let receiptRaw;
        try {
          receiptRaw = readBoundedRegularFile(receiptPath, { label: "Receipt file", maxBytes: 4 * 1024 * 1024 });
        } catch (err) {
          const reason =
            err?.code === "ENOENT"
              ? `Receipt file not found: ${positionals[2]}`
              : err instanceof Error
                ? err.message
                : `Cannot read receipt "${positionals[2]}": ${String(err)}`;
          throw new Error(formatActionableError(reason, "hivra-verify receipt verify ./receipt.json --json"));
        }
        let receipt;
        try {
          receipt = JSON.parse(receiptRaw);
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

      throw new Error(
        formatActionableError(
          'Usage: hivra-verify receipt <build|verify> ... Run "hivra-verify receipt --help" for flags.',
          'hivra-verify receipt build --title "CLI Smoke" --json',
        ),
      );
    }

    if (cmd === "diff-audit") {
      const { auditWorkspaceDiff } = await import("../services/hivra-cli/src/accountability/index.mjs");
      if (positionals.length > 1) {
        throw new Error(
          formatActionableError(
            `Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`,
            "hivra-verify diff-audit --json",
          ),
        );
      }
      let explicitDiffText = null;
      if (flags.stdin) {
        if (!stdin || stdin.isTTY) {
          throw new Error(
            formatActionableError(
              "No piped diff provided on stdin for --stdin.",
              "git diff | hivra-verify diff-audit --stdin --json",
            ),
          );
        }
        explicitDiffText = await readBoundedStdin(stdin, { maxBytes: 12 * 1024 * 1024 });
      }
      const cwd = flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : process.cwd();
      if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
        throw new Error(
          formatActionableError(`Directory not found for --cwd: ${cwd}`, "hivra-verify diff-audit --cwd . --json"),
        );
      }
      const audit = auditWorkspaceDiff({
        cwd,
        allowTestRemoval: Boolean(flags["allow-test-removal"]),
        allowTestSkip: Boolean(flags["allow-test-skip"]),
        ...(explicitDiffText !== null ? { diffText: explicitDiffText } : {}),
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
      const {
        createTaskContract,
        loadActiveContract,
        VALID_RISK_TIERS,
      } = await import("../services/hivra-cli/src/accountability/index.mjs");
      const sub = positionals[1] || "status";
      if (positionals.length > 2) {
        throw new Error(
          formatActionableError(
            `Unexpected extra argument(s): ${positionals.slice(2).join(" ")}.`,
            'hivra-verify contract create --goal "Ship clean CLI fixes" --json',
          ),
        );
      }
      const cwd = flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : process.cwd();
      const accountabilityDir =
        flags["accountability-dir"] !== undefined ? path.resolve(String(flags["accountability-dir"])) : undefined;

      if (sub === "create") {
        if (!flags.goal) {
          throw new Error(
            formatActionableError(
              'Missing required flag --goal "<goal description>".',
              'hivra-verify contract create --goal "Ship clean CLI fixes" --json',
            ),
          );
        }
        const riskTier = flags.risk !== undefined ? String(flags.risk).trim().toLowerCase() : "normal";
        if (!VALID_RISK_TIERS.includes(riskTier)) {
          throw new Error(
            formatActionableError(
              `Invalid --risk "${riskTier}". Expected one of: ${VALID_RISK_TIERS.join(", ")}.`,
              'hivra-verify contract create --goal "Ship clean CLI fixes" --risk normal --json',
            ),
          );
        }
        const cleanGoal = String(flags.goal).trim();
        const requirements = Array.isArray(flags.req)
          ? flags.req.map((desc) => ({ description: String(desc), requiredEvidence: ["test_runner"] }))
          : [];
        const allowReplace = Boolean(flags["allow-replace"] || flags.force);
        if (!allowReplace) {
          const existing = loadActiveContract({ cwd, accountabilityDir, env });
          const existingReqs = Array.isArray(existing.contract?.requirements)
            ? existing.contract.requirements.map((r) => String(r?.description || "").trim())
            : [];
          const requestedReqs = requirements.map((r) => r.description.trim());
          const riskMatches =
            flags.risk === undefined || existing.contract?.riskTier === riskTier;
          const reqsMatch =
            requestedReqs.length === 0 ||
            (requestedReqs.length === existingReqs.length &&
              requestedReqs.every((d, i) => d === existingReqs[i]));
          if (
            existing.exists &&
            existing.valid &&
            !existing.tampered &&
            existing.state?.status === "active" &&
            existing.contract?.goal === cleanGoal &&
            riskMatches &&
            reqsMatch
          ) {
            const existingData = {
              id: existing.contract.id,
              riskTier: existing.contract.riskTier,
              goal: existing.contract.goal,
              requirementsCount: existingReqs.length,
              alreadyActive: true,
            };
            const lines = [
              `Task contract already active with matching goal: ${existingData.id}`,
              `  Risk tier:    ${existingData.riskTier}`,
              `  Goal:         ${existingData.goal}`,
              `  Requirements: ${existingData.requirementsCount}`,
            ];
            writeOut(stdout, json, { ok: true, command: "contract create", data: existingData }, lines);
            return 0;
          }
        }
        const created = createTaskContract({
          cwd,
          goal: cleanGoal,
          riskTier,
          requirements,
          allowReplace,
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

      throw new Error(
        formatActionableError(
          `Unknown contract subcommand "${sub}". Use "create" or "status".`,
          "hivra-verify contract status --json",
        ),
      );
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
  attachEpipeHandlers(process.stdout, process.stderr);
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
