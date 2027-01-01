#!/usr/bin/env node
/**
 * Zero-dependency control-cli PTY + non-interactive CI harness for Hivra CLIs (#1620 AC 3).
 *
 * Enforces all 6 agent-ergonomics gates across @hivra/cli, hivra-sandbox, and
 * all staged standalone Hivra Suite CLIs in isolated temp HOME/XDG/CWD trees:
 *   Gate 1: Startup latency <= 500ms median (--version, --help)
 *   Gate 2: Zero-hang TTY on bare invocations, <subcmd> --help, mcp --help, missing-stdin
 *   Gate 3: No-side-effect --help (pre/post HOME+CWD snapshot diff = 0) + layered help + Examples:
 *   Gate 4: Daemon Ctrl-C (\x03) clean exit 0 within 500ms with 0 surviving child PIDs
 *   Gate 5: Strict parse / exit 2 / valid { ok: false } JSON / zero [object Object]
 *   Gate 6: Pipeline EPIPE (--help | head -n 1 -> 0B stderr, exit 0)
 *
 * Note: hivra-mesh layered-help / Examples: checks are gracefully marked skipped
 * until #1741 merges on canary so parallel tracks never collide.
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stageHivraSuiteRepos } from "./stage-hivra-suite-repos.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, "../.."));
const PTY_DRIVER = path.join(__dirname, "pty_driver.py");

function stripNodeWarnings(text) {
  return String(text || "")
    .split(/\r?\n/)
    .filter((ln) => !ln.startsWith("(node:") && !ln.startsWith("(Use `node --trace-warnings"))
    .join("\n")
    .trim();
}

function hasExamplesSection(text) {
  return /^\s*examples?\s*:/im.test(String(text || ""));
}

function buildIsolatedEnv(homeDir) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("HIVRA_") ||
      key.endsWith("_API_KEY") ||
      key.endsWith("_TOKEN") ||
      key.endsWith("_SECRET") ||
      key.endsWith("_PASSWORD") ||
      key.endsWith("_ACCESS_KEY") ||
      key === "AWS_AUTH_HEADER"
    ) {
      delete env[key];
    }
  }
  const runtimeDir = path.join(homeDir, ".run");
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  env.HOME = homeDir;
  env.XDG_CONFIG_HOME = path.join(homeDir, ".config");
  env.XDG_DATA_HOME = path.join(homeDir, ".local", "share");
  env.XDG_STATE_HOME = path.join(homeDir, ".local", "state");
  env.XDG_RUNTIME_DIR = runtimeDir;
  env.NO_COLOR = "1";
  return env;
}

function snapshotTree(rootDir) {
  const map = new Map();
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(rootDir, abs).replaceAll("\\", "/");
      let st;
      try {
        st = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        map.set(`d:${rel}`, "dir");
        walk(abs);
      } else if (st.isSymbolicLink()) {
        map.set(`l:${rel}`, fs.readlinkSync(abs));
      } else {
        map.set(`f:${rel}`, `${st.size}:${Math.trunc(st.mtimeMs)}`);
      }
    }
  };
  walk(rootDir);
  return map;
}

function diffSnapshots(before, after) {
  const diffs = [];
  for (const [k, v] of after.entries()) {
    if (!before.has(k)) diffs.push(`created:${k}`);
    else if (before.get(k) !== v) diffs.push(`modified:${k}`);
  }
  for (const k of before.keys()) {
    if (!after.has(k)) diffs.push(`deleted:${k}`);
  }
  return diffs;
}

function runPipe(cmd, { env, cwd, input = "", timeoutMs = 8000 }) {
  const t0 = performance.now();
  const res = spawnSync(cmd[0], cmd.slice(1), {
    cwd,
    env,
    input,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  const durationMs = Math.round((performance.now() - t0) * 10) / 10;
  return {
    returncode: res.status,
    signal: res.signal,
    timedOut: Boolean(res.error && res.error.code === "ETIMEDOUT"),
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    durationMs,
  };
}

function runPty({ cmd, cwd, home, timeoutMs = 3500, ctrlCTimeoutMs = 1500, readyPattern = null, sendCtrlCAfterReady = false }) {
  const payload = JSON.stringify({
    cmd,
    cwd,
    home,
    timeout_ms: timeoutMs,
    ctrl_c_timeout_ms: ctrlCTimeoutMs,
    ready_pattern: readyPattern,
    send_ctrl_c_after_ready: sendCtrlCAfterReady,
  });
  const raw = execFileSync("python3", ["-I", "-B", PTY_DRIVER], {
    input: payload,
    encoding: "utf8",
    timeout: Math.max(timeoutMs + ctrlCTimeoutMs + 4000, 10000),
  });
  return JSON.parse(raw);
}

function runEpipeProbe(cmd, { env, cwd, timeoutMs = 5000 }) {
  return new Promise((resolve) => {
    const child = spawn(cmd[0], ["--no-warnings", ...cmd.slice(1)], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderrBuf = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ timedOut: true, returncode: null, stderr: stderrBuf });
    }, timeoutMs);
    // Destroy the read end immediately so the child receives real EPIPE on write
    // even when --help output fits inside a single OS pipe buffer.
    child.stdout.destroy();
    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
    });
    child.on("close", (code, signal) => {
      finish({
        timedOut: false,
        returncode: code,
        signal,
        stderr: stripNodeWarnings(stderrBuf),
      });
    });
  });
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 10) / 10;
}

function buildCliSpecs(stagedDir) {
  return [
    {
      id: "hivra-cli",
      binName: "hivra",
      binPath: path.join(REPO_ROOT, "services/hivra-cli/bin/hivra.mjs"),
      cwd: path.join(REPO_ROOT, "services/hivra-cli"),
      helpSubcommands: ["login", "cli", "uninstall", "doctor", "mcp", "agents", "fleet", "sync", "models", "secrets", "memory", "sandbox", "verify", "hook", "server"],
      extraHelpSideEffectProbes: [
        ["hook", "claude", "session-start", "--help"],
        ["server", "status", "--help"],
      ],
      ttyNoHangProbes: [
        { label: "bare", argv: [] },
        { label: "mcp_help", argv: ["mcp", "--help"] },
        { label: "memory_help", argv: ["memory", "--help"] },
      ],
      strictParseProbes: [
        { label: "unknown_flag", argv: ["--nonexistent-flag-xyz", "--json"] },
        { label: "unknown_cmd", argv: ["__nonexistent_cmd__", "--json"] },
      ],
      daemonProbes: [],
    },
    {
      id: "hivra-sandbox",
      binName: "hivra-sandbox",
      binPath: path.join(REPO_ROOT, "services/hivra-sandbox/bin/hivra-sandbox.mjs"),
      cwd: path.join(REPO_ROOT, "services/hivra-sandbox"),
      helpSubcommands: ["providers", "tiers", "create", "access", "audit", "attestation", "stop", "destroy"],
      ttyNoHangProbes: [
        { label: "bare", argv: [] },
        { label: "destroy_help", argv: ["destroy", "--help"] },
        { label: "destroy_no_arg", argv: ["destroy"] },
      ],
      strictParseProbes: [
        { label: "unknown_flag", argv: ["--nonexistent-flag-xyz", "--json"] },
        { label: "unknown_cmd", argv: ["__nonexistent_cmd__", "--json"] },
      ],
      daemonProbes: [],
    },
    {
      id: "hivra-memory",
      binName: "hivra-mem",
      binPath: path.join(stagedDir, "hivra-memory/services/hivra-agent-link/bin/hivra-mem.mjs"),
      cwd: path.join(stagedDir, "hivra-memory"),
      helpSubcommands: ["brief", "recall", "remember", "read", "forget", "list", "handoff", "claim", "episode", "zoom", "propose-lesson", "install-hooks"],
      ttyNoHangProbes: [
        { label: "bare", argv: [] },
        { label: "install_hooks_help", argv: ["install-hooks", "--help"] },
        { label: "remember_stdin_json_tty", argv: ["remember", "--stdin-json"] },
        { label: "remember_stdin_tty", argv: ["remember", "Title", "--stdin"] },
      ],
      strictParseProbes: [
        { label: "unknown_flag", argv: ["brief", "--nonexistent-flag-xyz", "--json"] },
        { label: "unknown_cmd", argv: ["__nonexistent_cmd__", "--json"] },
        { label: "install_hooks_bad_flag", argv: ["install-hooks", "--bogus", "--json"] },
      ],
      daemonProbes: [],
    },
    {
      id: "hivra-agent-link",
      binName: "hivra-agent-link",
      binPath: path.join(stagedDir, "hivra-memory/services/hivra-agent-link/bin/hivra-agent-link.mjs"),
      cwd: path.join(stagedDir, "hivra-memory"),
      helpSubcommands: ["mcp", "hook", "install-hooks", "init", "status", "cli"],
      ttyNoHangProbes: [
        { label: "bare", argv: [] },
        { label: "mcp_help", argv: ["mcp", "--help"] },
        { label: "install_hooks_help", argv: ["install-hooks", "--help"] },
        { label: "hook_help", argv: ["hook", "--help"] },
      ],
      strictParseProbes: [
        { label: "unknown_flag", argv: ["--nonexistent-flag-xyz", "--json"] },
        { label: "unknown_cmd", argv: ["__nonexistent_cmd__", "--json"] },
        { label: "install_hooks_bad_flag", argv: ["install-hooks", "--bogus", "--json"] },
      ],
      daemonProbes: [],
    },
    {
      id: "hivra-fleet",
      binName: "hivra-fleet",
      binPath: path.join(stagedDir, "hivra-fleet/bin/hivra-fleet.mjs"),
      cwd: path.join(stagedDir, "hivra-fleet"),
      helpSubcommands: ["inspect", "tailnet", "discover", "pair-code", "subnet", "daemon"],
      ttyNoHangProbes: [
        { label: "bare", argv: [] },
        { label: "daemon_help", argv: ["daemon", "--help"] },
        { label: "subnet_bad_cidr", argv: ["subnet", "--existing", "not-a-cidr"] },
      ],
      strictParseProbes: [
        { label: "unknown_flag", argv: ["--nonexistent-flag-xyz", "--json"] },
        { label: "unknown_cmd", argv: ["__nonexistent_cmd__", "--json"] },
        { label: "bad_cidr", argv: ["subnet", "--existing", "not-a-cidr", "--json"] },
      ],
      daemonProbes: [
        {
          label: "fleet_daemon_ctrl_c",
          argv: ["daemon", "--bind", "127.0.0.1", "--port", "0", "--discovery-port", "0", "--no-lan", "--no-lid-closed", "--cli-dir", "{HOME}/.hivra-fleet", "--json"],
          readyPattern: '"status"\\s*:\\s*"running"',
        },
      ],
    },
    {
      id: "hivra-vault",
      binName: "hivra-vault",
      binPath: path.join(stagedDir, "hivra-vault/bin/hivra-vault.mjs"),
      cwd: path.join(stagedDir, "hivra-vault"),
      helpSubcommands: ["redact", "check-path", "check-egress", "proxy"],
      ttyNoHangProbes: [
        { label: "bare", argv: [] },
        { label: "redact_tty_no_input", argv: ["redact"] },
        { label: "proxy_help", argv: ["proxy", "--help"] },
      ],
      strictParseProbes: [
        { label: "unknown_flag", argv: ["--nonexistent-flag-xyz", "--json"] },
        { label: "unknown_cmd", argv: ["__nonexistent_cmd__", "--json"] },
        { label: "missing_file", argv: ["redact", "--file", "/nonexistent/hivra-vault-missing.txt", "--json"] },
      ],
      daemonProbes: [
        {
          label: "vault_proxy_ctrl_c",
          argv: ["proxy", "--host", "127.0.0.1", "--port", "0", "--allow", "example.com", "--json"],
          readyPattern: '"status"\\s*:\\s*"running"',
        },
      ],
    },
    {
      id: "hivra-beam",
      binName: "hivra-beam",
      binPath: path.join(stagedDir, "hivra-beam/bin/hivra-beam.mjs"),
      cwd: path.join(stagedDir, "hivra-beam"),
      helpSubcommands: ["inspect", "pack", "unpack", "bundle", "sync", "policy"],
      ttyNoHangProbes: [
        { label: "bare", argv: [] },
        { label: "unpack_stdin_tty", argv: ["unpack", "--stdin"] },
        { label: "bundle_help", argv: ["bundle", "--help"] },
      ],
      strictParseProbes: [
        { label: "unknown_flag", argv: ["--nonexistent-flag-xyz", "--json"] },
        { label: "unknown_cmd", argv: ["__nonexistent_cmd__", "--json"] },
        { label: "bundle_missing_ws", argv: ["bundle", "export", "--json"] },
      ],
      daemonProbes: [],
    },
    {
      id: "hivra-verify",
      binName: "hivra-verify",
      binPath: path.join(stagedDir, "hivra-verify/bin/hivra-verify.mjs"),
      cwd: path.join(stagedDir, "hivra-verify"),
      helpSubcommands: ["status", "goal-check", "check-command", "qa-plan", "receipt", "diff-audit", "contract"],
      ttyNoHangProbes: [
        { label: "bare", argv: [] },
        { label: "check_command_stdin_tty", argv: ["check-command", "--stdin"] },
        { label: "diff_audit_stdin_tty", argv: ["diff-audit", "--stdin"] },
      ],
      strictParseProbes: [
        { label: "unknown_flag", argv: ["--nonexistent-flag-xyz", "--json"] },
        { label: "unknown_cmd", argv: ["__nonexistent_cmd__", "--json"] },
        { label: "contract_no_goal", argv: ["contract", "create", "--json"] },
      ],
      daemonProbes: [],
    },
    {
      id: "hivra-mesh",
      binName: "hivra-mesh",
      binPath: path.join(stagedDir, "hivra-mesh/bin/hivra-mesh.mjs"),
      cwd: path.join(stagedDir, "hivra-mesh"),
      skipLayeredHelpReason: "Deferred until #1741 merges on canary",
      helpSubcommands: ["status", "peer-id", "sessions", "peers", "autostart", "serve", "stop"],
      ttyNoHangProbes: [
        { label: "bare", argv: [] },
        { label: "serve_help", argv: ["serve", "--help"] },
      ],
      strictParseProbes: [
        { label: "unknown_flag", argv: ["--nonexistent-flag-xyz", "--json"] },
        { label: "unknown_cmd", argv: ["__nonexistent_cmd__", "--json"] },
      ],
      daemonProbes: [
        {
          label: "mesh_serve_ctrl_c",
          argv: ["serve", "--socket", "{HOME}/mesh.sock", "--home", "{HOME}", "--no-cloud", "--no-persist", "--json"],
          readyPattern: "socket|listening|mesh",
        },
      ],
    },
  ];
}

export async function runCliPtyHarness({
  latencyBudgetMs = 500,
  ctrlCBudgetMs = 500,
  onlyCliIds = null,
} = {}) {
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-pty-harness-stage-"));
  const stagedSubdir = path.join(stageRoot, "suite");
  const failures = [];
  const results = [];

  try {
    stageHivraSuiteRepos({
      repo: "all",
      outDir: stagedSubdir,
      verify: false,
      runGitleaks: false,
    });

    const allSpecs = buildCliSpecs(stagedSubdir);
    const specs = Array.isArray(onlyCliIds) && onlyCliIds.length > 0
      ? allSpecs.filter((s) => onlyCliIds.includes(s.id))
      : allSpecs;

    for (const spec of specs) {
      const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), `hivra-pty-cli-${spec.id}-`));
      const homeDir = path.join(workRoot, "home");
      const isoCwd = path.join(workRoot, "cwd");
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(isoCwd, { recursive: true });
      const env = buildIsolatedEnv(homeDir);
      const nodeCmd = [process.execPath, spec.binPath];

      const cliReport = {
        id: spec.id,
        binName: spec.binName,
        gates: {},
        failures: [],
      };
      const recordFail = (gate, detail) => {
        const msg = `[${spec.id}][${gate}] ${detail}`;
        cliReport.failures.push(msg);
        failures.push(msg);
      };

      try {
        // Gate 1: Startup latency <= latencyBudgetMs median (--version, --help)
        const versionLatencies = [];
        const helpLatencies = [];
        let rootHelpText = "";
        for (let i = 0; i < 3; i += 1) {
          const vRes = runPipe([...nodeCmd, "--version"], { env, cwd: isoCwd });
          if (vRes.returncode !== 0) {
            recordFail("gate1_latency", `--version exited ${vRes.returncode}: ${stripNodeWarnings(vRes.stderr)}`);
          }
          versionLatencies.push(vRes.durationMs);

          const hRes = runPipe([...nodeCmd, "--help"], { env, cwd: isoCwd });
          if (hRes.returncode !== 0) {
            recordFail("gate1_latency", `--help exited ${hRes.returncode}: ${stripNodeWarnings(hRes.stderr)}`);
          }
          if (i === 0) rootHelpText = hRes.stdout;
          helpLatencies.push(hRes.durationMs);
        }
        const medianVersionMs = median(versionLatencies);
        const medianHelpMs = median(helpLatencies);
        cliReport.gates.gate1_latency = {
          medianVersionMs,
          medianHelpMs,
          budgetMs: latencyBudgetMs,
          pass: medianVersionMs <= latencyBudgetMs && medianHelpMs <= latencyBudgetMs,
        };
        if (medianVersionMs > latencyBudgetMs) {
          recordFail("gate1_latency", `--version median ${medianVersionMs}ms > ${latencyBudgetMs}ms`);
        }
        if (medianHelpMs > latencyBudgetMs) {
          recordFail("gate1_latency", `--help median ${medianHelpMs}ms > ${latencyBudgetMs}ms`);
        }

        // Gate 2: Zero-hang TTY on bare invocations, <subcmd> --help, mcp --help, missing-stdin
        const ttyResults = [];
        for (const probe of spec.ttyNoHangProbes) {
          const argv = probe.argv.map((a) => a.replaceAll("{HOME}", homeDir));
          const ptyRes = runPty({
            cmd: [...nodeCmd, ...argv],
            cwd: isoCwd,
            home: homeDir,
            timeoutMs: 3500,
          });
          ttyResults.push({
            label: probe.label,
            hung: ptyRes.hung_in_pty,
            returncode: ptyRes.returncode,
            durationMs: ptyRes.duration_ms,
            helpExpectedZero: probe.argv.includes("--help"),
          });
          if (ptyRes.hung_in_pty) {
            recordFail("gate2_tty_no_hang", `${probe.label} (${argv.join(" ")}) hung in real PTY`);
          }
          if (probe.argv.includes("--help") && ptyRes.returncode !== 0) {
            recordFail("gate2_tty_no_hang", `${probe.label} exited ${ptyRes.returncode} (expected 0)`);
          }
        }
        cliReport.gates.gate2_tty_no_hang = {
          probes: ttyResults,
          pass: ttyResults.every((p) => !p.hung && (!p.helpExpectedZero || p.returncode === 0)),
        };

        // Gate 3: No-side-effect --help + layered subcommand help + Examples: presence
        // Use a dedicated fresh HOME + CWD tree so prior Gate 1/2 runs can NEVER mask
        // first-run filesystem mutations (e.g. ~/.hivra or ~/.claude creation).
        const gate3Root = fs.mkdtempSync(path.join(os.tmpdir(), `hivra-pty-g3-${spec.id}-`));
        const gate3Home = path.join(gate3Root, "home");
        const gate3Cwd = path.join(gate3Root, "cwd");
        fs.mkdirSync(gate3Home, { recursive: true });
        fs.mkdirSync(gate3Cwd, { recursive: true });
        const gate3Env = buildIsolatedEnv(gate3Home);
        let preHomeSnap;
        let preCwdSnap;
        let homeDiff = [];
        let cwdDiff = [];
        const rootHasExamples = hasExamplesSection(rootHelpText);
        const subHelpResults = [];
        try {
          preHomeSnap = snapshotTree(gate3Home);
          preCwdSnap = snapshotTree(gate3Cwd);
          // Run root --help first in the pristine tree
          runPipe([...nodeCmd, "--help"], { env: gate3Env, cwd: gate3Cwd });
          for (const sub of spec.helpSubcommands) {
            const sr = runPipe([...nodeCmd, sub, "--help"], { env: gate3Env, cwd: gate3Cwd });
            const subText = sr.stdout || stripNodeWarnings(sr.stderr);
            const identicalToRoot = subText.trim() === rootHelpText.trim() && subText.trim().length > 0;
            const hasEx = hasExamplesSection(subText);
            subHelpResults.push({
              sub,
              returncode: sr.returncode,
              identicalToRoot,
              hasExamples: hasEx,
            });
            if (!spec.skipLayeredHelpReason) {
              if (sr.returncode !== 0) {
                recordFail("gate3_help_hygiene", `${sub} --help exited ${sr.returncode}`);
              }
              if (identicalToRoot) {
                recordFail("gate3_help_hygiene", `${sub} --help dumped full root help verbatim`);
              }
              if (!hasEx) {
                recordFail("gate3_help_hygiene", `${sub} --help is missing an Examples: section`);
              }
            }
          }
          for (const extraArgv of spec.extraHelpSideEffectProbes || []) {
            const er = runPipe([...nodeCmd, ...extraArgv], { env: gate3Env, cwd: gate3Cwd });
            if (er.returncode !== 0) {
              recordFail("gate3_help_hygiene", `${extraArgv.join(" ")} exited ${er.returncode}`);
            }
          }
          homeDiff = diffSnapshots(preHomeSnap, snapshotTree(gate3Home));
          cwdDiff = diffSnapshots(preCwdSnap, snapshotTree(gate3Cwd));
        } finally {
          fs.rmSync(gate3Root, { recursive: true, force: true });
        }
        if (homeDiff.length > 0 || cwdDiff.length > 0) {
          recordFail(
            "gate3_help_hygiene",
            `--help mutated filesystem: home=${JSON.stringify(homeDiff)} cwd=${JSON.stringify(cwdDiff)}`,
          );
        }
        if (!spec.skipLayeredHelpReason && !rootHasExamples) {
          recordFail("gate3_help_hygiene", "Root --help is missing an Examples: section");
        }
        cliReport.gates.gate3_help_hygiene = {
          skippedLayeredChecks: spec.skipLayeredHelpReason || null,
          rootHasExamples,
          homeDiff,
          cwdDiff,
          subcommands: subHelpResults,
          pass:
            homeDiff.length === 0 &&
            cwdDiff.length === 0 &&
            (Boolean(spec.skipLayeredHelpReason) ||
              (rootHasExamples && subHelpResults.every((s) => s.returncode === 0 && !s.identicalToRoot && s.hasExamples))),
        };

        // Gate 4: Daemon Ctrl-C (\x03) clean exit 0 within ctrlCBudgetMs + 0 surviving child PIDs
        const daemonResults = [];
        for (const dp of spec.daemonProbes) {
          const argv = dp.argv.map((a) => a.replaceAll("{HOME}", homeDir));
          const ptyRes = runPty({
            cmd: [...nodeCmd, ...argv],
            cwd: isoCwd,
            home: homeDir,
            timeoutMs: 6000,
            ctrlCTimeoutMs: Math.max(ctrlCBudgetMs + 1000, 2000),
            readyPattern: dp.readyPattern,
            sendCtrlCAfterReady: true,
          });
          daemonResults.push({
            label: dp.label,
            readySeen: ptyRes.ready_seen,
            ctrlCClean: ptyRes.ctrl_c_clean,
            ctrlCExitMs: ptyRes.ctrl_c_exit_ms,
            returncode: ptyRes.returncode,
            survivingPgid: ptyRes.surviving_pgid,
          });
          if (!ptyRes.ready_seen) {
            recordFail("gate4_daemon_ctrl_c", `${dp.label} never printed ready pattern`);
          }
          if (!ptyRes.ctrl_c_clean || ptyRes.returncode !== 0) {
            recordFail("gate4_daemon_ctrl_c", `${dp.label} exited ${ptyRes.returncode} (ctrl_c_clean=${ptyRes.ctrl_c_clean})`);
          }
          if (ptyRes.ctrl_c_exit_ms === null || ptyRes.ctrl_c_exit_ms > ctrlCBudgetMs) {
            recordFail("gate4_daemon_ctrl_c", `${dp.label} Ctrl-C exit took ${ptyRes.ctrl_c_exit_ms}ms > ${ctrlCBudgetMs}ms`);
          }
          if (ptyRes.surviving_pgid) {
            recordFail("gate4_daemon_ctrl_c", `${dp.label} left surviving process group PIDs`);
          }
        }
        cliReport.gates.gate4_daemon_ctrl_c = {
          probes: daemonResults,
          pass: daemonResults.every(
            (d) =>
              d.readySeen &&
              d.ctrlCClean &&
              d.returncode === 0 &&
              d.ctrlCExitMs !== null &&
              d.ctrlCExitMs <= ctrlCBudgetMs &&
              !d.survivingPgid,
          ),
        };

        // Gate 5: Strict parse / exit 2 / valid { ok: false } JSON / zero [object Object] / zero filesystem mutation
        // Use a dedicated pristine HOME + CWD tree so rejected flags/subcommands can NEVER
        // silently mutate ~/.claude, ~/.codex, or cwd before failing.
        const gate5Root = fs.mkdtempSync(path.join(os.tmpdir(), `hivra-pty-g5-${spec.id}-`));
        const gate5Home = path.join(gate5Root, "home");
        const gate5Cwd = path.join(gate5Root, "cwd");
        fs.mkdirSync(gate5Home, { recursive: true });
        fs.mkdirSync(gate5Cwd, { recursive: true });
        const gate5Env = buildIsolatedEnv(gate5Home);
        const parseResults = [];
        let gate5HomeDiff = [];
        let gate5CwdDiff = [];
        try {
          const preGate5HomeSnap = snapshotTree(gate5Home);
          const preGate5CwdSnap = snapshotTree(gate5Cwd);
          for (const sp of spec.strictParseProbes) {
            const pr = runPipe([...nodeCmd, ...sp.argv], { env: gate5Env, cwd: gate5Cwd });
            const cleanOut = stripNodeWarnings(pr.stdout);
            const cleanErr = stripNodeWarnings(pr.stderr);
            let jsonOkFalse = false;
            let parsedJson = null;
            try {
              parsedJson = JSON.parse(cleanOut);
              jsonOkFalse = parsedJson && parsedJson.ok === false && typeof parsedJson.error === "string" && parsedJson.error.length > 0;
            } catch {
              jsonOkFalse = false;
            }
            const hasObjectObject = `${cleanOut}\n${cleanErr}`.includes("[object Object]");
            parseResults.push({
              label: sp.label,
              returncode: pr.returncode,
              jsonOkFalse,
              hasObjectObject,
            });
            if (pr.returncode !== 2) {
              recordFail("gate5_strict_parse", `${sp.label} exited ${pr.returncode} (expected 2)`);
            }
            if (!jsonOkFalse) {
              recordFail("gate5_strict_parse", `${sp.label} did not emit valid { ok: false, error } JSON: ${cleanOut.slice(0, 160)}`);
            }
            if (hasObjectObject) {
              recordFail("gate5_strict_parse", `${sp.label} leaked "[object Object]" in output`);
            }
          }
          gate5HomeDiff = diffSnapshots(preGate5HomeSnap, snapshotTree(gate5Home));
          gate5CwdDiff = diffSnapshots(preGate5CwdSnap, snapshotTree(gate5Cwd));
        } finally {
          fs.rmSync(gate5Root, { recursive: true, force: true });
        }
        if (gate5HomeDiff.length > 0 || gate5CwdDiff.length > 0) {
          recordFail(
            "gate5_strict_parse",
            `invalid flag/command mutated filesystem: home=${JSON.stringify(gate5HomeDiff)} cwd=${JSON.stringify(gate5CwdDiff)}`,
          );
        }
        cliReport.gates.gate5_strict_parse = {
          probes: parseResults,
          homeDiff: gate5HomeDiff,
          cwdDiff: gate5CwdDiff,
          pass:
            gate5HomeDiff.length === 0 &&
            gate5CwdDiff.length === 0 &&
            parseResults.every((p) => p.returncode === 2 && p.jsonOkFalse && !p.hasObjectObject),
        };

        // Gate 6: Pipeline EPIPE (--help | head -n 1 -> 0B stderr, exit 0)
        const epipeRes = await runEpipeProbe([...nodeCmd, "--help"], { env, cwd: isoCwd });
        const epipePass = !epipeRes.timedOut && epipeRes.returncode === 0 && epipeRes.stderr === "";
        cliReport.gates.gate6_epipe = {
          ...epipeRes,
          pass: epipePass,
        };
        if (!epipePass) {
          recordFail(
            "gate6_epipe",
            `--help EPIPE probe failed: rc=${epipeRes.returncode} timedOut=${epipeRes.timedOut} stderr=${JSON.stringify(epipeRes.stderr)}`,
          );
        }
      } finally {
        fs.rmSync(workRoot, { recursive: true, force: true });
      }

      results.push(cliReport);
    }
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }

  return {
    ok: failures.length === 0,
    schemaVersion: 1,
    cliCount: results.length,
    failureCount: failures.length,
    failures,
    results,
  };
}

function parseHarnessArgs(argv) {
  let json = false;
  let latencyBudgetMs = 500;
  let ctrlCBudgetMs = 500;
  let only = null;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "--json") json = true;
    else if (tok === "--latency-budget-ms" && argv[i + 1]) {
      latencyBudgetMs = Number.parseInt(argv[i + 1], 10);
      i += 1;
    } else if (tok === "--ctrl-c-budget-ms" && argv[i + 1]) {
      ctrlCBudgetMs = Number.parseInt(argv[i + 1], 10);
      i += 1;
    } else if (tok === "--only" && argv[i + 1]) {
      only = argv[i + 1].split(",").map((s) => s.trim()).filter(Boolean);
      i += 1;
    } else if (tok === "--help" || tok === "-h") {
      process.stdout.write(
        [
          "Hivra control-cli PTY CI harness (6 agent-ergonomics gates)",
          "",
          "Usage:",
          "  node scripts/release/cli-pty-harness.mjs [--json] [--only <id1,id2>] [--latency-budget-ms 500] [--ctrl-c-budget-ms 500]",
          "",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown flag "${tok}". Run with --help.`);
    }
  }
  return { json, latencyBudgetMs, ctrlCBudgetMs, only };
}

if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const opts = parseHarnessArgs(process.argv.slice(2));
  runCliPtyHarness({
    latencyBudgetMs: opts.latencyBudgetMs,
    ctrlCBudgetMs: opts.ctrlCBudgetMs,
    onlyCliIds: opts.only,
  })
    .then((report) => {
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        for (const r of report.results) {
          const g1 = r.gates.gate1_latency;
          const g2 = r.gates.gate2_tty_no_hang;
          const g3 = r.gates.gate3_help_hygiene;
          const g4 = r.gates.gate4_daemon_ctrl_c;
          const g5 = r.gates.gate5_strict_parse;
          const g6 = r.gates.gate6_epipe;
          const status = r.failures.length === 0 ? "PASS" : "FAIL";
          const subLabel = g3.skippedLayeredChecks ? "SKIP(#1741)" : g3.pass ? "PASS" : "FAIL";
          process.stdout.write(
            `${status} ${r.id.padEnd(16)} | lat=${g1.medianVersionMs}ms/${g1.medianHelpMs}ms | tty=${g2.pass ? "OK" : "FAIL"} | help=${subLabel} | ctrlC=${g4.pass ? "OK" : "FAIL"} | parse=${g5.pass ? "OK" : "FAIL"} | epipe=${g6.pass ? "OK" : "FAIL"}\n`,
          );
        }
        if (report.failures.length > 0) {
          process.stderr.write("\nFailures:\n" + report.failures.map((f) => `  - ${f}`).join("\n") + "\n");
        }
      }
      if (!report.ok) process.exitCode = 1;
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
