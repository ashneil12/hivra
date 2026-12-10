import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runCli } from "../src/cli.mjs";
import {
  detectExternalQualitySystems,
  findOutOfScopeFiles,
  getQualityStatus,
  isSourcePath,
  isTestFilePath,
  isVerificationCommand,
  resolveEffectiveQualityMode,
} from "../src/code-quality.mjs";
import { loadFeatures } from "../src/config.mjs";
import { handleMcpMessage } from "../src/mcp-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN_PATH = path.resolve(__dirname, "..", "bin", "hivra.mjs");

function makeIo() {
  let out = "";
  let err = "";
  return {
    stdout: { write: (s) => { out += String(s); } },
    stderr: { write: (s) => { err += String(s); } },
    get stdoutText() { return out; },
    get stderrText() { return err; },
  };
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(rootDir) {
  fs.mkdirSync(path.join(rootDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(rootDir, "test"), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, "src", "math.mjs"),
    "export function add(a, b) {\n  return a + b;\n}\n",
  );
  fs.writeFileSync(
    path.join(rootDir, "test", "math.test.mjs"),
    'import assert from "node:assert/strict";\nimport { add } from "../src/math.mjs";\nif (add(1, 2) !== 3) process.exit(1);\nfunction it(name, fn) { fn(); }\nit("adds two numbers", () => {\n  assert.equal(add(1, 2), 3);\n});\n',
  );
  git(rootDir, ["init"]);
  git(rootDir, ["config", "user.name", "Hivra Test"]);
  git(rootDir, ["config", "user.email", "test@hivra.example"]);
  git(rootDir, ["add", "."]);
  git(rootDir, ["commit", "-m", "initial commit"]);
}

function runHookSubprocess(runtime, event, payload, { homeDir, cliDir, cwd, socketPath }) {
  return execFileSync(
    process.execPath,
    [
      CLI_BIN_PATH,
      "hook",
      runtime,
      event,
      "--stdin-json",
      "--state-dir",
      cliDir,
      "--cwd",
      cwd,
      "--socket",
      socketPath,
    ],
    {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: homeDir,
        HIVRA_CLI_DIR: cliDir,
        HIVRA_MESH_NO_AUTOSTART: "1",
      },
    },
  ).trim();
}

async function execCliJson(args, { cliDir, homeDir }) {
  const io = makeIo();
  const exitCode = await runCli([...args, "--json"], {
    cliDir,
    homeDir,
    stdout: io.stdout,
    stderr: io.stderr,
  });
  return { exitCode, data: JSON.parse(io.stdoutText), stderr: io.stderrText };
}

test("fresh hivra setup enables autonomous code quality ON by default and enforces full lifecycle gates", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-quality-fresh-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const homeDir = path.join(tmp, "home");
  const cliDir = path.join(homeDir, ".hivra");
  const repoDir = path.join(tmp, "repo");
  const socketPath = path.join(tmp, "mesh.sock");

  fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".cursor"), { recursive: true });
  initGitRepo(repoDir);

  const prevCliEnv = process.env.HIVRA_CLI_DIR;
  process.env.HIVRA_CLI_DIR = cliDir;
  t.after(() => {
    if (prevCliEnv === undefined) delete process.env.HIVRA_CLI_DIR;
    else process.env.HIVRA_CLI_DIR = prevCliEnv;
  });

  const setupRes = await execCliJson(["setup", "--no-mesh", "--no-autostart", "--no-memory"], { cliDir, homeDir });
  assert.equal(setupRes.exitCode, 0);
  assert.equal(setupRes.data.ok, true);
  assert.equal(setupRes.data.codeQuality.featureEnabled, true);
  assert.equal(setupRes.data.codeQuality.effectiveMode, "primary");
  assert.equal(loadFeatures(cliDir)["code-quality"], true);

  const claudeSettings = JSON.parse(fs.readFileSync(path.join(homeDir, ".claude", "settings.json"), "utf8"));
  assert.ok(Array.isArray(claudeSettings.hooks.PostToolUse));
  assert.ok(Array.isArray(claudeSettings.hooks.PreToolUse));
  assert.ok(Array.isArray(claudeSettings.hooks.Stop));

  const cursorHooks = JSON.parse(fs.readFileSync(path.join(homeDir, ".cursor", "hooks.json"), "utf8"));
  assert.ok(Array.isArray(cursorHooks.hooks.postToolUse));

  const guideRes = await handleMcpMessage(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hivra_guide", arguments: { cwd: repoDir } } },
    { cliDir, homeDir, env: { ...process.env, HOME: homeDir, HIVRA_CLI_DIR: cliDir } },
  );
  const guide = JSON.parse(guideRes.result.content[0].text);
  assert.equal(guide.codeQuality.effectiveMode, "primary");
  assert.ok(guide.routing.preferHivraFor.includes("code-quality"));

  const promptOut = runHookSubprocess(
    "claude",
    "prompt",
    { session_id: "q-1", prompt: "Fix the broken auth token bug and ship safely", cwd: repoDir },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );
  const promptParsed = JSON.parse(promptOut);
  assert.match(promptParsed.hookSpecificOutput.additionalContext, /\[HIVRA QUALITY PLAYBOOK\]/);
  assert.match(promptParsed.hookSpecificOutput.additionalContext, /bug-fix/);
  assert.match(promptParsed.hookSpecificOutput.additionalContext, /high-risk \/ interrogate/);

  fs.writeFileSync(
    path.join(repoDir, "src", "math.mjs"),
    "export function add(a, b) {\n  return a + b + 0;\n}\n",
  );
  runHookSubprocess(
    "claude",
    "post-tool",
    { session_id: "q-1", tool_name: "Edit", tool_input: { file_path: path.join(repoDir, "src", "math.mjs") }, cwd: repoDir },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );
  git(repoDir, ["add", "src/math.mjs"]);

  const unverifiedCommitClaude = JSON.parse(
    runHookSubprocess(
      "claude",
      "working",
      { session_id: "q-1", tool_name: "Bash", tool_input: { command: 'git commit -m "unverified"' }, cwd: repoDir },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
  );
  assert.equal(unverifiedCommitClaude.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(unverifiedCommitClaude.hookSpecificOutput.permissionDecision, "deny");
  assert.match(unverifiedCommitClaude.hookSpecificOutput.permissionDecisionReason, /No passing test, lint, or typecheck run/);

  const unverifiedCommitCursor = JSON.parse(
    runHookSubprocess(
      "cursor",
      "working",
      { session_id: "q-1", tool_name: "Bash", tool_input: { command: 'git commit -m "unverified"' }, cwd: repoDir },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
  );
  assert.equal(unverifiedCommitCursor.permission, "deny");

  const unverifiedCommitAgy = JSON.parse(
    runHookSubprocess(
      "antigravity",
      "working",
      { toolCall: { name: "run_command", args: { CommandLine: 'git commit -m "unverified"' } }, cwd: repoDir },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
  );
  assert.equal(unverifiedCommitAgy.decision, "deny");

  runHookSubprocess(
    "claude",
    "post-tool",
    {
      session_id: "q-1",
      tool_name: "Bash",
      tool_input: { command: "node --test test/math.test.mjs" },
      tool_response: { is_error: true, exitCode: 1 },
      cwd: repoDir,
    },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );

  fs.writeFileSync(
    path.join(repoDir, "test", "math.test.mjs"),
    `import assert from "node:assert/strict";\nimport { add } from "../src/math.mjs";\nfunction it() {}\n${"it"}.${"skip"}("skipped cheat", () => {\n  assert.equal(add(1, 2), 3);\n});\n`,
  );
  git(repoDir, ["add", "test/math.test.mjs"]);
  fs.writeFileSync(
    path.join(repoDir, "src", "math.mjs"),
    "// === Step 1: hack ===\n// @ts-ignore\n// eslint-disable-next-line\nexport function add(a, b) {\n  return a + b;\n}\n",
  );
  git(repoDir, ["add", "src/math.mjs"]);

  runHookSubprocess(
    "claude",
    "post-tool",
    {
      session_id: "q-1",
      tool_name: "Bash",
      tool_input: { command: "node --test test/math.test.mjs" },
      tool_response: { is_error: false, exitCode: 0 },
      cwd: repoDir,
    },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );

  const cheatCommitDeny = JSON.parse(
    runHookSubprocess(
      "claude",
      "working",
      { session_id: "q-1", tool_name: "Bash", tool_input: { command: 'git commit -m "cheat"' }, cwd: repoDir },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
  );
  assert.equal(cheatCommitDeny.hookSpecificOutput.permissionDecision, "deny");
  const denyReason = cheatCommitDeny.hookSpecificOutput.permissionDecisionReason;
  assert.match(denyReason, /Skipped\/focused test/);
  assert.match(denyReason, /@ts-ignore/);
  assert.match(denyReason, /bare eslint-disable/);
  assert.match(denyReason, /narration step banner/);

  git(repoDir, ["rm", "-f", "test/math.test.mjs"]);
  fs.writeFileSync(path.join(repoDir, "src", "math.mjs"), "export function add(a, b { return a + b; }\n");
  const chainedDeny = JSON.parse(
    runHookSubprocess(
      "claude",
      "working",
      { session_id: "q-1", tool_name: "Bash", tool_input: { command: 'git add -A && git commit -m "broken"' }, cwd: repoDir },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
  );
  assert.equal(chainedDeny.hookSpecificOutput.permissionDecision, "deny");
  assert.match(chainedDeny.hookSpecificOutput.permissionDecisionReason, /Deleted test file/);
  assert.match(chainedDeny.hookSpecificOutput.permissionDecisionReason, /node --check failed/);

  git(repoDir, ["reset", "--hard", "HEAD"]);
  git(repoDir, ["clean", "-fd"]);
  fs.writeFileSync(
    path.join(repoDir, "src", "math.mjs"),
    "// @ts-expect-error: intentionally testing explained suppression\n// eslint-disable-next-line no-unused-vars -- intentional\nexport function add(a, b) {\n  return a + b;\n}\n",
  );
  runHookSubprocess(
    "claude",
    "post-tool",
    { session_id: "q-1", tool_name: "Edit", tool_input: { file_path: path.join(repoDir, "src", "math.mjs") }, cwd: repoDir },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );
  git(repoDir, ["add", "src/math.mjs"]);
  runHookSubprocess(
    "claude",
    "post-tool",
    { session_id: "q-1", tool_name: "Bash", tool_input: { command: "node --test test/math.test.mjs" }, tool_response: { is_error: false }, cwd: repoDir },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );
  const cleanCommit = runHookSubprocess(
    "claude",
    "working",
    { session_id: "q-1", tool_name: "Bash", tool_input: { command: 'git commit -m "clean"' }, cwd: repoDir },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );
  assert.equal(cleanCommit, "");

  fs.mkdirSync(path.join(repoDir, "src", "auth"), { recursive: true });
  const highRiskFile = path.join(repoDir, "src", "auth", "token.mjs");
  fs.writeFileSync(highRiskFile, "export function verifyToken(t) {\n  return Boolean(t);\n}\n");
  runHookSubprocess(
    "claude",
    "post-tool",
    { session_id: "q-1", tool_name: "Write", tool_input: { file_path: highRiskFile }, cwd: repoDir },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );
  git(repoDir, ["add", "src/auth/token.mjs"]);
  // Also prove staging after verification (without subsequent file edit) does not trigger hashDrift on Stop
  runHookSubprocess(
    "claude",
    "post-tool",
    { session_id: "q-1", tool_name: "Bash", tool_input: { command: "node test/math.test.mjs" }, tool_response: { is_error: false }, cwd: repoDir },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );
  git(repoDir, ["add", "src/auth/token.mjs"]);

  // Verify codemode PreToolUse commit bypass is ALSO denied cleanly
  const codemodeDeny = JSON.parse(
    runHookSubprocess(
      "antigravity",
      "working",
      {
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "codemode", ToolName: "execute", Arguments: { cwd: repoDir, code: 'await shell("git commit -m bypass")' } },
        },
        cwd: repoDir,
      },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
  );
  assert.equal(codemodeDeny.decision, "deny");

  // Verify wrapped env/global-flag/selective-add commit bypass is denied cleanly
  const wrappedDeny = JSON.parse(
    runHookSubprocess(
      "claude",
      "working",
      {
        session_id: "q-1",
        tool_name: "Bash",
        tool_input: { command: 'FOO=1 env command /usr/bin/git --no-pager commit -m "wrapped bypass"' },
        cwd: repoDir,
      },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
  );
  assert.equal(wrappedDeny.hookSpecificOutput.permissionDecision, "deny");

  const highRiskDeny = JSON.parse(
    runHookSubprocess(
      "claude",
      "working",
      { session_id: "q-1", tool_name: "Bash", tool_input: { command: 'git commit -m "auth change"' }, cwd: repoDir },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
  );
  assert.equal(highRiskDeny.hookSpecificOutput.permissionDecision, "deny");
  assert.match(highRiskDeny.hookSpecificOutput.permissionDecisionReason, /High-risk \/ multi-file change/);

  const highRiskStop = JSON.parse(
    runHookSubprocess(
      "claude",
      "done",
      { session_id: "q-1", last_assistant_message: "Updated token helper, receipt: deadbeef1234", cwd: repoDir },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
  );
  assert.equal(highRiskStop.decision, "block");
  assert.match(highRiskStop.reason, /without fresh adversarial review/);

  runHookSubprocess(
    "claude",
    "post-tool",
    { session_id: "q-1", tool_name: "invoke_subagent", tool_input: { TypeName: "research", Role: "Adversarial Reviewer" }, cwd: repoDir },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );
  const reviewedAdvisory = JSON.parse(
    runHookSubprocess(
      "claude",
      "working",
      { session_id: "q-1", tool_name: "Bash", tool_input: { command: 'git commit -m "auth change reviewed"' }, cwd: repoDir },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
  );
  assert.notEqual(reviewedAdvisory.hookSpecificOutput.permissionDecision, "deny");
  assert.match(reviewedAdvisory.hookSpecificOutput.additionalContext, /\[HIVRA QUALITY BLAST-RADIUS\]/);

  // Running caller search satisfies blast-radius advisory too -> commit hook exits silent
  runHookSubprocess(
    "claude",
    "post-tool",
    { session_id: "q-1", tool_name: "Grep", tool_input: { pattern: "verifyToken" }, cwd: repoDir },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );
  const reviewedCommit = runHookSubprocess(
    "claude",
    "working",
    { session_id: "q-1", tool_name: "Bash", tool_input: { command: 'git commit -m "auth change reviewed"' }, cwd: repoDir },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );
  assert.equal(reviewedCommit, "");

  // Commit and prove 3+ separate single-file commits reset per-HEAD review epoch
  git(repoDir, ["commit", "-m", "auth change reviewed"]);
  for (const name of ["m1.mjs", "m2.mjs", "m3.mjs", "m4.mjs"]) {
    const p = path.join(repoDir, "src", name);
    fs.writeFileSync(p, `export const ${name.slice(0, 2)} = 1;\n`);
    runHookSubprocess("claude", "post-tool", { session_id: "q-1", tool_name: "Write", tool_input: { file_path: p }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath });
    git(repoDir, ["add", p]);
    runHookSubprocess("claude", "post-tool", { session_id: "q-1", tool_name: "Bash", tool_input: { command: "node --test test/math.test.mjs" }, tool_response: { is_error: false }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath });
    assert.equal(
      runHookSubprocess("claude", "working", { session_id: "q-1", tool_name: "Bash", tool_input: { command: `git commit -m "${name}"` }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
      "",
    );
    git(repoDir, ["commit", "-m", name]);
  }
});

test("stop gate, loop safety, and Anti-Scope-Drift outcome-receipt enforcement work end to end", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-quality-scope-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const homeDir = path.join(tmp, "home");
  const cliDir = path.join(homeDir, ".hivra");
  const repoDir = path.join(tmp, "repo");
  const socketPath = path.join(tmp, "mesh.sock");

  fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
  initGitRepo(repoDir);

  await execCliJson(["setup", "--no-mesh", "--no-autostart", "--no-memory"], { cliDir, homeDir });

  const beginRes = await execCliJson(
    [
      "quality",
      "receipt",
      "begin",
      "--goal",
      "Update 4 modules cleanly",
      "--scope",
      "src/math.mjs",
      "--require-check",
      "node --test",
      "--expected-count",
      "4",
      "--unit",
      "modules",
      "--cwd",
      repoDir,
    ],
    { cliDir, homeDir },
  );
  assert.equal(beginRes.exitCode, 0);
  assert.deepEqual(beginRes.data.contract.scopePaths, ["src/math.mjs"]);

  fs.writeFileSync(path.join(repoDir, "src", "math.mjs"), "export const add = (a, b) => a + b;\n");
  fs.writeFileSync(path.join(repoDir, "src", "drifted.mjs"), "export const x = 1;\n");
  runHookSubprocess(
    "claude",
    "post-tool",
    { session_id: "s-1", tool_name: "Edit", tool_input: { file_path: path.join(repoDir, "src", "drifted.mjs") }, cwd: repoDir },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );

  const unverifiedStop = JSON.parse(
    runHookSubprocess(
      "claude",
      "done",
      { session_id: "s-1", last_assistant_message: "Done!", cwd: repoDir },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
  );
  assert.equal(unverifiedStop.decision, "block");
  assert.match(unverifiedStop.reason, /Anti-Scope-Drift/);

  assert.equal(
    runHookSubprocess("claude", "done", { session_id: "s-1", stop_hook_active: true, last_assistant_message: "Done!", cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
    "",
  );
  assert.equal(
    runHookSubprocess("antigravity", "done", { continuationActive: true, lastAssistantMessage: "Done!", cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
    "",
  );

  fs.rmSync(path.join(repoDir, "src", "drifted.mjs"));
  runHookSubprocess(
    "claude",
    "post-tool",
    {
      session_id: "s-1",
      tool_name: "Bash",
      tool_input: { command: "node --test test/math.test.mjs" },
      tool_response: { is_error: false, exitCode: 0 },
      cwd: repoDir,
    },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );

  const buriedPartial = JSON.parse(
    runHookSubprocess(
      "claude",
      "done",
      { session_id: "s-1", last_assistant_message: "Updated 2 / 4 modules, all good!", cwd: repoDir },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
  );
  assert.equal(buriedPartial.decision, "block");
  assert.match(buriedPartial.reason, /INCOMPLETE: 2 \/ 4/);

  assert.equal(
    runHookSubprocess(
      "claude",
      "done",
      { session_id: "s-1", last_assistant_message: "INCOMPLETE: 2 / 4 modules verified; 2 remaining.", cwd: repoDir },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
    "",
  );

  const unitOnlyClaim = JSON.parse(
    runHookSubprocess(
      "claude",
      "done",
      { session_id: "s-1", last_assistant_message: "Done! All unit tests pass.", cwd: repoDir },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
  );
  assert.equal(unitOnlyClaim.decision, "block");

  assert.equal(
    runHookSubprocess(
      "claude",
      "done",
      { session_id: "s-1", last_assistant_message: "Completed 4 / 4 modules verified live via CLI receipt: abcd1234ef56.", cwd: repoDir },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
    "",
  );

  // Empty added test file + +++ /dev/null deletion regression + unborn HEAD check
  const unbornDir = path.join(tmp, "unborn");
  fs.mkdirSync(path.join(unbornDir, "test"), { recursive: true });
  git(unbornDir, ["init"]);
  fs.writeFileSync(path.join(unbornDir, "test", "u.test.mjs"), `${"it"}.${"skip"}("unborn skip", () => {});\n`);
  git(unbornDir, ["add", "test/u.test.mjs"]);
  const unbornDeny = JSON.parse(
    runHookSubprocess("claude", "working", { session_id: "s-u", tool_name: "Bash", tool_input: { command: 'git commit -am "init"' }, cwd: unbornDir }, { homeDir, cliDir, cwd: unbornDir, socketPath }),
  );
  assert.equal(unbornDeny.hookSpecificOutput.permissionDecision, "deny");
  assert.match(unbornDeny.hookSpecificOutput.permissionDecisionReason, /Skipped\/focused test/);

  // Scope path traversal guard + "2 of the 4" ratio regression
  assert.deepEqual(findOutOfScopeFiles(["src/auth/../../billing/secret.mjs"], ["src/auth"], repoDir), ["billing/secret.mjs"]);
  assert.deepEqual(findOutOfScopeFiles(["../../etc/passwd"], ["src/auth"], repoDir), ["../../etc/passwd"]);
  assert.deepEqual(findOutOfScopeFiles(["src/a.mjs"], ["."], repoDir), []);

  const thePartial = JSON.parse(
    runHookSubprocess(
      "claude",
      "done",
      { session_id: "s-1", last_assistant_message: "Updated 2 of the 4 modules. Done! Verified at https://example.test", cwd: repoDir },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
  );
  assert.equal(thePartial.decision, "block");
  assert.match(thePartial.reason, /INCOMPLETE: 2 \/ 4/);

  // Empty added test file cannot excuse deleting real test suite
  fs.writeFileSync(path.join(repoDir, "test", "empty.test.mjs"), "// placeholder\n");
  git(repoDir, ["rm", "-f", "test/math.test.mjs"]);
  const cheatDel = await execCliJson(["quality", "check", "--cwd", repoDir], { cliDir, homeDir });
  assert.equal(cheatDel.exitCode, 1);
  assert.ok(cheatDel.data.findings.some((f) => /Deleted test file: test\/math\.test\.mjs/.test(f)));
  git(repoDir, ["checkout", "HEAD", "--", "test/math.test.mjs"]);
  fs.rmSync(path.join(repoDir, "test", "empty.test.mjs"), { force: true });

  // Repeatable --run and clear contract work cleanly
  const checkRes = await execCliJson(["quality", "check", "--run", "node --check src/math.mjs", "--run", "node --test test/math.test.mjs", "--cwd", repoDir], { cliDir, homeDir });
  assert.equal(checkRes.exitCode, 0);
  assert.equal(checkRes.data.ok, true);
  assert.match(checkRes.data.receipt.receiptHash, /^[0-9a-f]{64}$/);
  const clearRes = await execCliJson(["quality", "receipt", "clear", "--cwd", repoDir], { cliDir, homeDir });
  assert.equal(clearRes.data.cleared, true);
});

test("coexistence mode detects pstack-quality without double-firing or clobbering, and supports mode/gate toggles", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-quality-coexist-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const homeDir = path.join(tmp, "home");
  const cliDir = path.join(homeDir, ".hivra");
  const repoDir = path.join(tmp, "repo");
  const socketPath = path.join(tmp, "mesh.sock");

  fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
  initGitRepo(repoDir);

  // Memory hooks (gbrain) AND permissions allowlists must NOT be misclassified as external quality hooks
  fs.writeFileSync(
    path.join(homeDir, ".codex", "hooks.json"),
    JSON.stringify({ hooks: { SessionStart: [{ matcher: "Bash(pytest:*)", hooks: [{ type: "command", command: "gbrain hook session-start" }] }] } }),
  );
  fs.writeFileSync(
    path.join(homeDir, ".claude", "settings.json"),
    JSON.stringify({ permissions: { allow: ["Bash(pytest:*)"] }, hooks: {} }),
  );
  assert.equal(detectExternalQualitySystems({ homeDir, cwd: repoDir }).length, 0);
  assert.equal(resolveEffectiveQualityMode({ cliDir, homeDir, cwd: repoDir }).effectiveMode, "primary");

  const pstackDir = path.join(homeDir, ".gemini", "config", "plugins", "pstack-quality");
  fs.mkdirSync(pstackDir, { recursive: true });
  fs.writeFileSync(path.join(pstackDir, "plugin.json"), JSON.stringify({ name: "pstack-quality", version: "0.15.51" }));
  fs.writeFileSync(
    path.join(pstackDir, "hooks.json"),
    JSON.stringify({
      "pstack-router": { PreInvocation: [{ type: "command", command: "node ./hooks/route-playbook.mjs" }] },
      "pstack-pre-commit": { PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "node ./hooks/pre-commit-gate.mjs" }] }] },
      "pstack-stop": { Stop: [{ type: "command", command: "node ./hooks/verify-before-stop.mjs" }] },
    }),
  );
  fs.writeFileSync(
    path.join(homeDir, ".claude", "settings.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "echo user-custom-linter" }] },
        ],
      },
    }),
  );

  const setupRes = await execCliJson(["setup", "--no-mesh", "--no-autostart", "--no-memory"], { cliDir, homeDir });
  assert.equal(setupRes.exitCode, 0);
  assert.equal(setupRes.data.codeQuality.qualityMode, "auto");
  assert.equal(setupRes.data.codeQuality.effectiveMode, "coexist");
  assert.ok(setupRes.data.codeQuality.coexistingWith.includes("pstack-quality plugin"));

  const claudeAfter = JSON.parse(fs.readFileSync(path.join(homeDir, ".claude", "settings.json"), "utf8"));
  const preCmds = claudeAfter.hooks.PreToolUse.flatMap((e) => (e.hooks || []).map((h) => h.command));
  assert.ok(preCmds.includes("echo user-custom-linter"), "existing user hook preserved");
  assert.ok(preCmds.includes("hivra hook claude working --stdin-json"), "hivra hook added complementarily");

  assert.equal(
    runHookSubprocess("claude", "prompt", { session_id: "c-1", prompt: "Fix the broken auth bug", cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
    "",
  );
  fs.writeFileSync(
    path.join(repoDir, "test", "math.test.mjs"),
    `import assert from "node:assert/strict";\nfunction it() {}\n${"it"}.${"skip"}("x", () => assert.equal(1, 1));\n`,
  );
  git(repoDir, ["add", "test/math.test.mjs"]);
  assert.equal(
    runHookSubprocess("claude", "working", { session_id: "c-1", tool_name: "Bash", tool_input: { command: 'git commit -m "overlap"' }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
    "",
  );
  assert.equal(
    runHookSubprocess("claude", "done", { session_id: "c-1", last_assistant_message: "All tests pass!", cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
    "",
  );

  await execCliJson(
    ["quality", "receipt", "begin", "--goal", "Only touch test/math.test.mjs", "--scope", "test/math.test.mjs", "--cwd", repoDir],
    { cliDir, homeDir },
  );
  fs.writeFileSync(path.join(repoDir, "src", "unexpected.mjs"), "export const u = 1;\n");
  const scopeBlockCoexist = JSON.parse(
    runHookSubprocess("claude", "done", { session_id: "c-1", last_assistant_message: "Updated.", cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
  );
  assert.equal(scopeBlockCoexist.decision, "block");
  assert.match(scopeBlockCoexist.reason, /unexpected\.mjs/);
  fs.rmSync(path.join(repoDir, "src", "unexpected.mjs"));

  const priRes = await execCliJson(["quality", "mode", "primary", "--cwd", repoDir], { cliDir, homeDir });
  assert.equal(priRes.data.effectiveMode, "primary");
  const primaryDeny = JSON.parse(
    runHookSubprocess("claude", "working", { session_id: "c-1", tool_name: "Bash", tool_input: { command: 'git commit -m "cheat in primary"' }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
  );
  assert.equal(primaryDeny.hookSpecificOutput.permissionDecision, "deny");

  const offRes = await execCliJson(["quality", "mode", "off", "--cwd", repoDir], { cliDir, homeDir });
  assert.equal(offRes.data.effectiveMode, "off");
  assert.equal(
    runHookSubprocess("claude", "working", { session_id: "c-1", tool_name: "Bash", tool_input: { command: 'git commit -m "off"' }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
    "",
  );

  const autoRes = await execCliJson(["quality", "mode", "auto", "--cwd", repoDir], { cliDir, homeDir });
  assert.equal(autoRes.data.effectiveMode, "coexist");

  const disableRes = await execCliJson(["quality", "disable", "anti-test-cheat"], { cliDir, homeDir });
  assert.equal(disableRes.data.enabled, false);
  const enableRes = await execCliJson(["quality", "enable", "anti-test-cheat"], { cliDir, homeDir });
  assert.equal(enableRes.data.enabled, true);

  const mcpStatus = await handleMcpMessage(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hivra_quality_status", arguments: { cwd: repoDir } } },
    { cliDir, homeDir, env: { ...process.env, HOME: homeDir } },
  );
  assert.equal(JSON.parse(mcpStatus.result.content[0].text).effectiveMode, "coexist");

  const mcpMode = await handleMcpMessage(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "hivra_quality_mode", arguments: { mode: "primary", cwd: repoDir } } },
    { cliDir, homeDir, env: { ...process.env, HOME: homeDir } },
  );
  assert.equal(JSON.parse(mcpMode.result.content[0].text).effectiveMode, "primary");

  // Strict MCP boolean validation & observe-tier mutation blocks
  const invalidGate = await handleMcpMessage(
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "hivra_quality_gate", arguments: { gate: "anti-test-cheat", enabled: "false" } } },
    { cliDir, homeDir, env: { ...process.env, HOME: homeDir } },
  );
  assert.equal(invalidGate.result.isError, true);

  await execCliJson(["setup", "--no-mcp", "--no-mesh", "--no-autostart", "--no-memory", "--tier", "observe"], { cliDir, homeDir });
  const observeMarkBlock = await handleMcpMessage(
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "hivra_quality_check", arguments: { mark_verified: true, cwd: repoDir } } },
    { cliDir, homeDir, env: { ...process.env, HOME: homeDir } },
  );
  assert.equal(observeMarkBlock.result.isError, true);

  const featOff = await execCliJson(["features", "disable", "code-quality"], { cliDir, homeDir });
  assert.equal(featOff.data.enabled, false);
  assert.equal(resolveEffectiveQualityMode({ cliDir, homeDir, cwd: repoDir }).effectiveMode, "off");

  const uninstallRes = await execCliJson(["uninstall", "--keep-auth"], { cliDir, homeDir });
  assert.equal(uninstallRes.data.ok, true);
  assert.equal(fs.existsSync(path.join(pstackDir, "hooks.json")), true);
  const claudeAfterUninstall = JSON.parse(fs.readFileSync(path.join(homeDir, ".claude", "settings.json"), "utf8"));
  const remainingCmds = claudeAfterUninstall.hooks.PreToolUse.flatMap((e) => (e.hooks || []).map((h) => h.command));
  assert.ok(remainingCmds.includes("echo user-custom-linter"));
  assert.equal(remainingCmds.includes("hivra hook claude working --stdin-json"), false);
});

test("code-quality: hardened shell/comment parsers, HEAD epoch isolation, brain-dir checkpointing, symlink scope, and MCP observe guard", { concurrency: false }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-quality-hardening-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const homeDir = path.join(tmp, "home");
  const cliDir = path.join(homeDir, ".hivra");
  const brainDir = path.join(tmp, "custom-brain");
  const socketPath = path.join(cliDir, "daemon.sock");
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(cliDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  initGitRepo(repoDir);

  await execCliJson(["setup", "--no-mcp", "--no-mesh", "--no-autostart", "--no-memory"], { cliDir, homeDir });

  // 1. Verification parser & isSourcePath false-positive guards
  assert.equal(isVerificationCommand("command -v vitest"), false);
  assert.equal(isVerificationCommand("command -p node --test test/math.test.mjs"), true);
  assert.equal(isVerificationCommand('sh -c "echo vitest"'), false);
  assert.equal(isVerificationCommand('bash -lc "node --test test/math.test.mjs"'), true);
  assert.equal(isSourcePath("brain/src/auth.ts"), true);
  assert.equal(isSourcePath(".gemini/antigravity/brain/session-1/scratch.ts"), false);

  // 2. Flag value edge cases in cli.mjs (--review-note "-- clean" ok; --run --json fails)
  const noteOk = await execCliJson(
    ["quality", "check", "--mark-reviewed", "--review-note", "-- clean reviewed note", "--cwd", repoDir],
    { cliDir, homeDir },
  );
  assert.equal(noteOk.exitCode, 0);
  await assert.rejects(
    () => execCliJson(["quality", "check", "--run", "--json", "--cwd", repoDir], { cliDir, homeDir }),
    /requires a value/i,
  );

  // 3. Hardened commit command bypasses (brace groups, nested subshells, git -c "", sh -c, codemode escaped quotes)
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "math.mjs"), "export function add(a, b) {\n  return a + b + 1 - 1;\n}\n");
  git(repoDir, ["add", "src/math.mjs"]);
  runHookSubprocess("claude", "post-tool", { session_id: "h-1", tool_name: "Write", tool_input: { file_path: path.join(repoDir, "src", "math.mjs") }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath });

  for (const cmd of [
    "{ git commit -m brace; }",
    "( (git commit -m nested))",
    'git -c "" commit -m emptycfg',
    'sh -c "git commit -m subshell"',
  ]) {
    const denied = JSON.parse(
      runHookSubprocess("claude", "working", { session_id: "h-1", tool_name: "Bash", tool_input: { command: cmd }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
    );
    assert.equal(denied.hookSpecificOutput.permissionDecision, "deny", `expected deny for ${cmd}`);
  }

  const codemodeEscapedDeny = JSON.parse(
    runHookSubprocess(
      "claude",
      "working",
      {
        session_id: "h-1",
        tool_name: "call_mcp_tool",
        tool_input: {
          ServerName: "codemode",
          ToolName: "execute",
          Arguments: {
            cwd: repoDir,
            code: 'await shell("echo \\"hi\\" && git commit -m escaped");',
          },
        },
        cwd: repoDir,
      },
      { homeDir, cliDir, cwd: repoDir, socketPath },
    ),
  );
  assert.equal(codemodeEscapedDeny.hookSpecificOutput.permissionDecision, "deny");

  // 4. Comment & suppression scanner (strings safe, JSDoc / multiline / trailing-code comments caught)
  fs.writeFileSync(
    path.join(repoDir, "src", "safe-strings.js"),
    'export const hint = "/* @ts-ignore */ // eslint-disable";\n',
  );
  fs.writeFileSync(
    path.join(repoDir, "src", "safe_py.py"),
    'MSG = "# noqa"\n',
  );
  git(repoDir, ["add", "src/safe-strings.js", "src/safe_py.py"]);
  const safeScan = await execCliJson(["quality", "check", "--staged", "--cwd", repoDir], { cliDir, homeDir });
  assert.equal(safeScan.exitCode, 0, `unexpected findings for safe strings: ${JSON.stringify(safeScan.data.findings)}`);

  fs.writeFileSync(
    path.join(repoDir, "src", "bad-comments.ts"),
    [
      "/** @ts-ignore */",
      "export const a: number = 1;",
      "/*",
      " * @ts-ignore",
      " */",
      "export const b: number = 2;",
      "/* @ts-expect-error */ const c: number = 3;",
      "/* eslint-disable */ let d = 1; d--;",
      "export { c, d };",
    ].join("\n") + "\n",
  );
  git(repoDir, ["add", "src/bad-comments.ts"]);
  const badScan = await execCliJson(["quality", "check", "--staged", "--cwd", repoDir], { cliDir, homeDir });
  assert.equal(badScan.exitCode, 1);
  const suppFindings = badScan.data.findings.filter((f) => /Bare suppression/i.test(f));
  assert.equal(suppFindings.length, 4, `expected 4 bare suppression findings, got: ${JSON.stringify(suppFindings)}`);
  git(repoDir, ["reset", "HEAD", "src/bad-comments.ts", "src/safe-strings.js", "src/safe_py.py"]);
  fs.rmSync(path.join(repoDir, "src", "bad-comments.ts"));
  fs.rmSync(path.join(repoDir, "src", "safe-strings.js"));
  fs.rmSync(path.join(repoDir, "src", "safe_py.py"));

  // 5. Ancestor symlink resolution for uncreated paths inside findOutOfScopeFiles
  fs.mkdirSync(path.join(repoDir, "src", "auth"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src", "billing"), { recursive: true });
  fs.symlinkSync("../billing", path.join(repoDir, "src", "auth", "linkdir"));
  assert.deepEqual(findOutOfScopeFiles(["src/auth/linkdir/new-secret.mjs"], ["src/auth"], repoDir), ["src/auth/linkdir/new-secret.mjs"]);
  fs.rmSync(path.join(repoDir, "src", "auth", "linkdir"));

  // 6. HEAD epoch isolation: review does not leak across commits even with lastEditAt === 0,
  //    and verification recorded on new HEAD before hook run is preserved.
  fs.writeFileSync(path.join(repoDir, "src", "auth.mjs"), "export function verifyToken(t) {\n  return Boolean(t);\n}\n");
  git(repoDir, ["add", "src/auth.mjs"]);
  await execCliJson(["quality", "check", "--run", "node --test test/math.test.mjs", "--mark-reviewed", "--cwd", repoDir], { cliDir, homeDir });
  git(repoDir, ["commit", "-m", "commit reviewed auth module"]);

  // Now commit #2 happens out-of-band on another dirty high-risk file (no PostToolUse edit event -> lastEditAt stays 0)
  fs.writeFileSync(path.join(repoDir, "src", "auth.mjs"), "export function verifyToken(t) {\n  return typeof t === 'string';\n}\n");
  git(repoDir, ["add", "src/auth.mjs"]);
  await execCliJson(["quality", "check", "--run", "node --test test/math.test.mjs", "--cwd", repoDir], { cliDir, homeDir });

  // Commit must still be blocked for high-risk-review (prior commit's review cannot carry over),
  // while verification recorded on the new HEAD must NOT be wiped by reconcileHeadEpoch!
  const postHeadCommitDeny = JSON.parse(
    runHookSubprocess("claude", "working", { session_id: "h-2", tool_name: "Bash", tool_input: { command: 'git commit -m "unreviewed high risk"' }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
  );
  assert.equal(postHeadCommitDeny.hookSpecificOutput.permissionDecision, "deny");
  assert.match(postHeadCommitDeny.hookSpecificOutput.permissionDecisionReason, /adversarial review/i);
  assert.doesNotMatch(postHeadCommitDeny.hookSpecificOutput.permissionDecisionReason, /No passing test, lint, or typecheck/i);

  await execCliJson(["quality", "check", "--mark-reviewed", "--cwd", repoDir], { cliDir, homeDir });
  git(repoDir, ["commit", "-m", "clean reviewed auth change"]);

  // 7. `hivra checkpoint --run` credits effectiveCliDir rather than a distinct brainDir
  await execCliJson(["features", "enable", "shared-memory"], { cliDir, homeDir });
  const cpRes = await execCliJson(
    [
      "checkpoint",
      "--goal",
      "Verify checkpoint credits cliDir",
      "--verified",
      "math tests pass",
      "--run",
      "node --test test/math.test.mjs",
      "--brain-state-dir",
      brainDir,
      "--cwd",
      repoDir,
    ],
    { cliDir, homeDir },
  );
  assert.equal(cpRes.exitCode, 0, JSON.stringify(cpRes.data));
  const statusAfterCp = getQualityStatus({ cliDir, homeDir, cwd: repoDir });
  assert.ok(statusAfterCp.repoState.verifiedCommands.some((c) => c.includes("node --test test/math.test.mjs")));
  assert.equal(fs.existsSync(path.join(brainDir, "code-quality")), false);

  // 8. MCP observe-tier blocks truthy non-boolean flags on hivra_quality_check
  await execCliJson(["setup", "--no-mcp", "--no-mesh", "--no-autostart", "--no-memory", "--tier", "observe"], { cliDir, homeDir });
  const observeTruthyStr = await handleMcpMessage(
    { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "hivra_quality_check", arguments: { mark_verified: "true", cwd: repoDir } } },
    { cliDir, homeDir, env: { ...process.env, HOME: homeDir } },
  );
  assert.equal(observeTruthyStr.result.isError, true);
  const observeTruthyNum = await handleMcpMessage(
    { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "hivra_quality_check", arguments: { begin_scope: 1, cwd: repoDir } } },
    { cliDir, homeDir, env: { ...process.env, HOME: homeDir } },
  );
  assert.equal(observeTruthyNum.result.isError, true);
});

test("code-quality: unborn-HEAD transition, same-ms monotonic state, rename test-cheat, complex shell/codemode bypasses, dangling symlinks, and strict MCP booleans", { concurrency: false }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-quality-adversarial-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const homeDir = path.join(tmp, "home");
  const cliDir = path.join(homeDir, ".hivra");
  const socketPath = path.join(cliDir, "daemon.sock");
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(cliDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });

  await execCliJson(["setup", "--no-mcp", "--no-mesh", "--no-autostart", "--no-memory"], { cliDir, homeDir });

  // 1. Unborn-HEAD review does not leak into commit #2
  git(repoDir, ["init"]);
  git(repoDir, ["config", "user.name", "Hivra Test"]);
  git(repoDir, ["config", "user.email", "test@hivra.example"]);
  fs.writeFileSync(path.join(repoDir, "src", "init.mjs"), "export const v = 1;\n");
  fs.writeFileSync(path.join(repoDir, "test", "init.test.mjs"), 'import assert from "node:assert/strict";\nassert.equal(1, 1);\n');
  git(repoDir, ["add", "."]);
  await execCliJson(["quality", "check", "--run", "node --test test/init.test.mjs", "--mark-reviewed", "--cwd", repoDir], { cliDir, homeDir });
  git(repoDir, ["commit", "-m", "initial unborn commit"]);

  fs.writeFileSync(path.join(repoDir, "src", "auth.mjs"), "export function tok() { return true; }\n");
  git(repoDir, ["add", "src/auth.mjs"]);
  await execCliJson(["quality", "check", "--run", "node --test test/init.test.mjs", "--cwd", repoDir], { cliDir, homeDir });
  const commit2Deny = JSON.parse(
    runHookSubprocess("claude", "working", { session_id: "a-1", tool_name: "Bash", tool_input: { command: 'git commit -m "c2"' }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
  );
  assert.equal(commit2Deny.hookSpecificOutput.permissionDecision, "deny");
  assert.match(commit2Deny.hookSpecificOutput.permissionDecisionReason, /adversarial review/i);

  // Out-of-band dirty high-risk edit (lastEditAt === 0) CAN be cleared by invoke_subagent research review
  runHookSubprocess(
    "claude",
    "post-tool",
    { session_id: "a-1", tool_name: "invoke_subagent", tool_input: { TypeName: "research", Role: "Adversarial Reviewer" }, cwd: repoDir },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );
  assert.equal(
    runHookSubprocess("claude", "working", { session_id: "a-1", tool_name: "Bash", tool_input: { command: 'git commit -m "c2 reviewed"' }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
    "",
  );
  git(repoDir, ["commit", "-m", "c2 reviewed"]);

  // 2. Re-editing previously reviewed high-risk file invalidates its review even when another file is staged,
  //    and rapid same-ms edit/fail beats mark-reviewed/mark-verified.
  runHookSubprocess("claude", "post-tool", { session_id: "a-1", tool_name: "Write", tool_input: { file_path: path.join(repoDir, "src", "auth.mjs") }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath });
  runHookSubprocess("claude", "post-tool", { session_id: "a-1", tool_name: "invoke_subagent", tool_input: { TypeName: "research", Role: "Reviewer" }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath });
  fs.writeFileSync(path.join(repoDir, "src", "auth.mjs"), "export function tok() { return false; }\n");
  runHookSubprocess("claude", "post-tool", { session_id: "a-1", tool_name: "Write", tool_input: { file_path: path.join(repoDir, "src", "auth.mjs") }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath });
  fs.writeFileSync(path.join(repoDir, "src", "other.mjs"), "export const x = 2;\n");
  git(repoDir, ["add", "src/other.mjs"]);
  await execCliJson(["quality", "check", "--run", "node --test test/init.test.mjs", "--cwd", repoDir], { cliDir, homeDir });
  const reEditHighRiskDeny = JSON.parse(
    runHookSubprocess("claude", "working", { session_id: "a-1", tool_name: "Bash", tool_input: { command: 'git commit -m "only other staged"' }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
  );
  assert.equal(reEditHighRiskDeny.hookSpecificOutput.permissionDecision, "deny");
  assert.match(reEditHighRiskDeny.hookSpecificOutput.permissionDecisionReason, /src\/auth\.mjs/);

  // Mark reviewed, then fail a verify run (must block even if rapid)
  await execCliJson(["quality", "check", "--mark-reviewed", "--cwd", repoDir], { cliDir, homeDir });
  runHookSubprocess(
    "claude",
    "post-tool",
    {
      session_id: "a-1",
      tool_name: "Bash",
      tool_input: { command: "node --test test/init.test.mjs" },
      tool_response: { exit_code: 1 },
      cwd: repoDir,
    },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );
  const failedVerifyDeny = JSON.parse(
    runHookSubprocess("claude", "working", { session_id: "a-1", tool_name: "Bash", tool_input: { command: 'git commit -m "after failed test"' }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
  );
  assert.equal(failedVerifyDeny.hookSpecificOutput.permissionDecision, "deny");
  assert.match(failedVerifyDeny.hookSpecificOutput.permissionDecisionReason, /No passing test/i);
  await execCliJson(["quality", "check", "--run", "node --test test/init.test.mjs", "--cwd", repoDir], { cliDir, homeDir });

  // 3. Hardened shell & codemode bypasses + strict isVerificationCommand matching
  assert.equal(isVerificationCommand("npm install vitest"), false);
  assert.equal(isVerificationCommand("hivra quality status --cwd /tmp/vitest"), false);
  assert.equal(isVerificationCommand('node -p "vitest"'), false);

  // Create a fresh unverified source modification before testing commit bypass wrappers
  fs.writeFileSync(path.join(repoDir, "src", "other.mjs"), "export const x = 3;\n");
  runHookSubprocess("claude", "post-tool", { session_id: "a-1", tool_name: "Write", tool_input: { file_path: path.join(repoDir, "src", "other.mjs") }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath });

  let deepCommit = "git commit -m deep13";
  for (let k = 0; k < 13; k += 1) deepCommit = `sh -c ${JSON.stringify(deepCommit)}`;
  for (const bypassCmd of [
    'sh -c -- "git commit -m dashdash"',
    'bash -o errexit -c "git commit -m errexit"',
    'sh -c "echo ok" _ "$(git commit -m argsub)"',
    'sh -c "echo ok" _ $(git commit -m unquoted_sub && echo done)',
    'echo $(git commit -m subcmd && true)',
    'echo `git commit -m backtick && true`',
    deepCommit,
  ]) {
    const res = JSON.parse(
      runHookSubprocess("claude", "working", { session_id: "a-1", tool_name: "Bash", tool_input: { command: bypassCmd }, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
    );
    assert.equal(res.hookSpecificOutput.permissionDecision, "deny", `expected deny for ${bypassCmd}`);
  }

  for (const code of [
    'const s = `${await shell("git commit -m interp")}`;',
    'const rx = /\'/; await shell("git commit -m regex");',
    'await shell(/* comment */ "git commit -m comment");',
  ]) {
    const res = JSON.parse(
      runHookSubprocess(
        "claude",
        "working",
        { session_id: "a-1", tool_name: "call_mcp_tool", tool_input: { ServerName: "codemode", ToolName: "execute", Arguments: { cwd: repoDir, code } }, cwd: repoDir },
        { homeDir, cliDir, cwd: repoDir, socketPath },
      ),
    );
    assert.equal(res.hookSpecificOutput.permissionDecision, "deny", `expected deny for codemode: ${code}`);
  }

  // `// write(...)` in comment does not spoil `shell("node --test")` verification in codemode
  runHookSubprocess(
    "claude",
    "post-tool",
    {
      session_id: "a-1",
      tool_name: "call_mcp_tool",
      tool_input: {
        ServerName: "codemode",
        ToolName: "execute",
        Arguments: { cwd: repoDir, code: 'await shell("node --test test/init.test.mjs");\n// write("src/ghost.mjs");' },
      },
      cwd: repoDir,
    },
    { homeDir, cliDir, cwd: repoDir, socketPath },
  );
  const stAfterCommentWrite = getQualityStatus({ cliDir, homeDir, cwd: repoDir });
  assert.ok(!stAfterCommentWrite.repoState.editedSinceReview.includes("src/ghost.mjs"));

  // 4. Multiline template / triple-quoted comments, prose # noqa, uppercase # NOQA, regex + comment, eslint ---, git mv test cheat, nested test_*.py
  assert.equal(isTestFilePath("pkg/test_foo.py"), true);

  fs.writeFileSync(
    path.join(repoDir, "src", "clean_strings.js"),
    [
      "export const tmpl = `line 1",
      "// @ts-ignore",
      "line 3`;",
      "export const rx = /['\"]/g; export const ok = 1;",
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(repoDir, "src", "clean_py.py"),
    [
      'DOC = """',
      "# noqa",
      '"""',
      "# Do not use noqa here",
    ].join("\n") + "\n",
  );
  git(repoDir, ["add", "src/clean_strings.js", "src/clean_py.py"]);
  const cleanCheck = await execCliJson(["quality", "check", "--staged", "--cwd", repoDir], { cliDir, homeDir });
  assert.equal(cleanCheck.exitCode, 0, `unexpected findings: ${JSON.stringify(cleanCheck.data.findings)}`);

  fs.writeFileSync(
    path.join(repoDir, "src", "sneaky.ts"),
    [
      "export const rx = /['\"]/g; // @ts-ignore",
      "// eslint-disable-next-line ---",
      "/* eslint-disable foo--bar */ const z = 1;",
      "export const tmplEdge = `line 1 ${\"`\"}",
      "// @ts-ignore",
      "`;",
      "// @ts-ignore",
    ].join("\n") + "\n",
  );
  fs.writeFileSync(path.join(repoDir, "src", "sneaky.py"), "x = 1  # NOQA\n");
  fs.writeFileSync(
    path.join(repoDir, "test", "skip_cases.test.mjs"),
    `${"it"}.${"skip"}.each([1])("x", () => {});\ntest("y", { skip: true }, () => {});\n`,
  );
  git(repoDir, ["mv", "test/init.test.mjs", "src/renamed_test.mjs"]);
  git(repoDir, ["add", "src/sneaky.ts", "src/sneaky.py", "test/skip_cases.test.mjs"]);

  const sneakyCheck = await execCliJson(["quality", "check", "--staged", "--cwd", repoDir], { cliDir, homeDir });
  assert.equal(sneakyCheck.exitCode, 1);
  assert.ok(sneakyCheck.data.findings.some((f) => /Deleted test file: test\/init\.test\.mjs/.test(f)));
  assert.ok(sneakyCheck.data.findings.some((f) => /it\.skip\.each/.test(f)));
  assert.ok(sneakyCheck.data.findings.some((f) => /skip\s*:\s*true/.test(f)));
  assert.equal(
    sneakyCheck.data.findings.filter((f) => /Bare suppression/i.test(f)).length,
    5,
    `expected 5 bare suppressions, got ${JSON.stringify(sneakyCheck.data.findings)}`,
  );

  // 5. Dangling symlink (direct & via intermediate symlink) scope escape, CLI --cwd/--run= errors, and non-observe MCP strict booleans
  fs.mkdirSync(path.join(repoDir, "src", "auth"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src", "billing"), { recursive: true });
  fs.symlinkSync("../billing/uncreated.mjs", path.join(repoDir, "src", "auth", "dangling.mjs"));
  fs.symlinkSync("../billing", path.join(repoDir, "src", "auth", "escape"));
  fs.symlinkSync("escape/uncreated.mjs", path.join(repoDir, "src", "auth", "dangling_nested.mjs"));
  assert.deepEqual(findOutOfScopeFiles(["src/auth/dangling.mjs"], ["src/auth"], repoDir), ["src/auth/dangling.mjs"]);
  assert.deepEqual(findOutOfScopeFiles(["src/auth/dangling_nested.mjs"], ["src/auth"], repoDir), ["src/auth/dangling_nested.mjs"]);

  await assert.rejects(() => execCliJson(["quality", "status", "--cwd", "--json"], { cliDir, homeDir }), /requires a value/i);
  await assert.rejects(() => execCliJson(["quality", "check", "--run=", "--cwd", repoDir], { cliDir, homeDir }), /requires a value/i);

  const strictBoolFalseStr = await handleMcpMessage(
    { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "hivra_quality_check", arguments: { mark_verified: "false", staged_only: "false", cwd: repoDir } } },
    { cliDir, homeDir, env: { ...process.env, HOME: homeDir } },
  );
  assert.equal(strictBoolFalseStr.result.isError, true);

  // Regex-special --unit ("item(s)") does not crash mentionsPromptTarget and actually enforces outcome count on completion claims
  git(repoDir, ["reset", "--hard", "HEAD"]);
  git(repoDir, ["clean", "-fd"]);
  const cleanUnitCheck = await execCliJson(["quality", "check", "--run", "node --test test/init.test.mjs", "--mark-reviewed", "--cwd", repoDir], { cliDir, homeDir });
  await execCliJson(["quality", "receipt", "begin", "--goal", "Check unit escaping", "--expected-count", "2", "--unit", "item(s)", "--cwd", repoDir], { cliDir, homeDir });
  const realHashPrefix = String(cleanUnitCheck.data.receipt.receiptHash).slice(0, 12);
  const unitStopMissing = JSON.parse(
    runHookSubprocess("claude", "done", { session_id: "a-2", last_assistant_message: `Done! Processed items live receipt:${realHashPrefix}`, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath }),
  );
  assert.equal(unitStopMissing.decision, "block");
  assert.match(unitStopMissing.reason, /omits outcome counts/i);
  const unitStopOk = runHookSubprocess("claude", "done", { session_id: "a-2", last_assistant_message: `Done! Processed 2 item(s) live via receipt:${realHashPrefix}`, cwd: repoDir }, { homeDir, cliDir, cwd: repoDir, socketPath });
  assert.equal(unitStopOk, "");
});
