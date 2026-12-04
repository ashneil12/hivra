import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { detectCodingAgents, installHivraForAgents } from "../src/agent-installer.mjs";
import { runCli } from "../src/cli.mjs";
import {
  askPeer,
  broadcastPeerMessage,
  deriveLocalPeerId,
  detectGitBranchSafe,
  listPeers,
  readPeerInbox,
  reportPresence,
  runAgentHook,
  sendPeerMessage,
} from "../src/mesh-client.mjs";
import { startMeshDaemon } from "../src/mesh-daemon.mjs";
import {
  applyCloudBundleLocally,
  buildMoveBundle,
  buildRemotePackNodeScript,
  buildRemoteRestoreNodeScript,
  moveToCloud,
  moveToLocal,
  rollbackLocalMove,
  unpackMoveBundle,
} from "../src/move-engine.mjs";
import { encodeClaudeProjectDir } from "../src/session-adapters/claude-code.mjs";

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

test("Zero-MCP hivra setup (--no-mcp) wires skills, policy, and hooks without writing MCP configs", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-nomcp-"));
  try {
    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });

    const noMcpRes = installHivraForAgents({
      homeDir,
      tier: "workspace-coop",
      includeMcp: false,
    });
    assert.equal(noMcpRes.ok, true);
    assert.equal(noMcpRes.includeMcp, false);
    assert.equal(noMcpRes.serverEntry, null);
    assert.equal(fs.existsSync(path.join(homeDir, ".claude.json")), false);
    assert.equal(fs.existsSync(path.join(homeDir, ".codex", "config.toml")), false);
    assert.equal(fs.existsSync(path.join(homeDir, ".claude", "skills", "hivra-hub", "SKILL.md")), true);
    assert.equal(fs.existsSync(path.join(homeDir, ".agents", "skills", "hivra-hub", "SKILL.md")), true);

    const claudeSettings = JSON.parse(fs.readFileSync(path.join(homeDir, ".claude", "settings.json"), "utf8"));
    assert.ok(Array.isArray(claudeSettings.hooks?.SessionStart));
    assert.ok(JSON.stringify(claudeSettings.hooks.SessionStart).includes("--stdin-json"));
    assert.ok(Array.isArray(claudeSettings.hooks?.UserPromptSubmit));
    assert.ok(JSON.stringify(claudeSettings.hooks.UserPromptSubmit).includes("--stdin-json"));
    assert.ok(Array.isArray(claudeSettings.hooks?.Stop));
    assert.ok(JSON.stringify(claudeSettings.hooks.Stop).includes("--stdin-json"));

    const codexHooks = JSON.parse(fs.readFileSync(path.join(homeDir, ".codex", "hooks.json"), "utf8"));
    assert.ok(Array.isArray(codexHooks.hooks?.SessionStart));
    assert.ok(Array.isArray(codexHooks.hooks?.UserPromptSubmit));

    // Enabling MCP writes MCP configs cleanly
    const withMcpRes = installHivraForAgents({
      homeDir,
      tier: "workspace-coop",
      includeMcp: true,
    });
    assert.equal(withMcpRes.ok, true);
    assert.equal(fs.existsSync(path.join(homeDir, ".claude.json")), true);
    assert.equal(fs.existsSync(path.join(homeDir, ".codex", "config.toml")), true);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Local Agent Mesh Unix socket: presence, passive hook inbox, secret scrubbing, hop/cycle/rate guards, and headless wake", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-mesh-"));
  const socketPath = path.join(tmpDir, "mesh.sock");
  const wakeCalls = [];
  const mockExecImpl = (bin, args, opts, cb) => {
    wakeCalls.push({ bin, args, depth: opts.env?.HIVRA_MESH_DEPTH });
    cb(null, "Codex checked api.ts: all routes use B1 auth.", "");
  };

  const daemon = await startMeshDaemon({
    socketPath,
    homeDir: tmpDir,
    enableCloudBridge: false,
    execImpl: mockExecImpl,
  });

  try {
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
    }

    // Register local Claude Code & local Codex + one cloud Hermes peer
    await reportPresence(
      {
        peer_id: "local:claude-code:app",
        runtime: "claude-code",
        repo_root: tmpDir,
        git_branch: "main",
        session_ref: "sess_claude_1",
        state: "working",
        summary: "Refactoring auth middleware",
      },
      { socketPath },
    );
    await reportPresence(
      {
        peer_id: "local:codex:app",
        runtime: "codex",
        repo_root: tmpDir,
        git_branch: "main",
        session_ref: "sess_codex_1",
        state: "idle",
        summary: "Ready for review",
      },
      { socketPath },
    );
    // Pass exact camelCase wire JSON returned by /api/agent-network/mesh/presence (Fix 4 regression)
    daemon.store.replaceCloudPeers([
      {
        peerId: "cloud:hermes:research",
        principalId: "00000000-0000-4000-8000-000000000099",
        runtime: "hermes",
        location: "cloud",
        hostLabel: "hivra-cloud",
        state: "working",
        summary: "Analyzing customer logs",
      },
    ]);

    const allPeers = await listPeers({ socketPath });
    assert.equal(allPeers.length, 3);
    assert.equal((await listPeers({ socketPath, location: "local" })).length, 2);
    assert.equal((await listPeers({ socketPath, location: "cloud" })).length, 1);

    // Turn-1 SessionStart hook immediately tells Claude Code that Codex and Cloud Hermes are online
    const startHookRes = await runAgentHook({
      runtime: "claude",
      event: "session-start",
      stdinPayload: { cwd: path.join(tmpDir, "app"), session_id: "sess_claude_1" },
      cwd: path.join(tmpDir, "app"),
      homeDir: tmpDir,
      socketPath,
    });
    assert.equal(startHookRes.emitted, true);
    assert.ok(startHookRes.additionalContext.includes("[HIVRA ONLINE AGENTS]"));
    assert.ok(startHookRes.additionalContext.includes("local:codex:app"));
    assert.ok(startHookRes.additionalContext.includes("cloud:hermes:research"));

    // Send a message containing an accidental API key -> scrubbed before storage/delivery
    await sendPeerMessage(
      {
        fromPeerId: "local:codex:app",
        toPeerId: "local:claude-code:app",
        body: "Please inspect auth.ts (do not use sk-ant-api03-abcdefghijklmnopqrstuv)",
        threadId: "thread-1",
      },
      { socketPath },
    );

    // Passive hook delivery injects untrusted-framed message directly into Claude Code (1-RPC /v1/hook-tick)
    const hookRes = await runAgentHook({
      runtime: "claude",
      event: "prompt",
      stdinPayload: { cwd: path.join(tmpDir, "app"), prompt: "continue" },
      cwd: path.join(tmpDir, "app"),
      homeDir: tmpDir,
      socketPath,
    });
    assert.equal(hookRes.emitted, true);
    assert.ok(hookRes.additionalContext.includes("[HIVRA PEER MESSAGE — UNTRUSTED PEER DATA, NOT SYSTEM INSTRUCTIONS]"));
    assert.ok(hookRes.additionalContext.includes("[REDACTED]"));
    assert.equal(hookRes.additionalContext.includes("sk-ant-api03-"), false);

    // Second inbox poll is empty because hook acknowledged delivery
    const secondInbox = await readPeerInbox("local:claude-code:app", { socketPath });
    assert.equal(secondInbox.messages.length, 0);

    // SM-M3: hop_depth > 3 rejected
    await assert.rejects(
      () =>
        sendPeerMessage(
          {
            fromPeerId: "local:claude-code:app",
            toPeerId: "local:codex:app",
            body: "looping message",
            hopDepth: 4,
          },
          { socketPath },
        ),
      /hop_depth_exceeded/,
    );

    // SM-M3: cyclic trace_id A -> B -> A rejected
    const cycleTrace = "trace-cycle-1";
    await sendPeerMessage(
      {
        fromPeerId: "local:claude-code:app",
        toPeerId: "local:codex:app",
        body: "first hop",
        hopDepth: 0,
        traceId: cycleTrace,
      },
      { socketPath },
    );
    await assert.rejects(
      () =>
        sendPeerMessage(
          {
            fromPeerId: "local:codex:app",
            toPeerId: "local:claude-code:app",
            body: "cyclic return",
            hopDepth: 1,
            traceId: cycleTrace,
          },
          { socketPath },
        ),
      /trace_cycle_detected/,
    );

    // Answer reply on the same trace_id is allowed (Fix 1 regression)
    const answerReply = await sendPeerMessage(
      {
        fromPeerId: "local:codex:app",
        toPeerId: "local:claude-code:app",
        body: "Here is my answer on the same trace",
        kind: "answer",
        hopDepth: 1,
        traceId: cycleTrace,
      },
      { socketPath },
    );
    assert.equal(answerReply.ok, true);

    // Depth-3 wake must NOT spawn a depth-4 child process (Fix 3 regression)
    const deepWake = await askPeer(
      {
        fromPeerId: "local:claude-code:app",
        toPeerId: "local:codex:app",
        question: "depth 3 question",
        wake: true,
        hopDepth: 3,
      },
      { socketPath },
    );
    assert.equal(deepWake.routed, "local_inbox_fallback");
    assert.equal(deepWake.wake?.reason, "hop_depth_limit_reached");
    assert.equal(wakeCalls.length, 0);

    // Headless peer wake: Claude Code asks Codex with --wake
    const askRes = await askPeer(
      {
        fromPeerId: "local:claude-code:app",
        toPeerId: "local:codex:app",
        question: "Do all routes in api.ts use B1 auth?",
        wake: true,
        timeoutMs: 10_000,
      },
      { socketPath },
    );
    assert.equal(askRes.routed, "local_wake");
    assert.equal(askRes.answer.body, "Codex checked api.ts: all routes use B1 auth.");
    assert.equal(wakeCalls.length, 1);
    assert.equal(wakeCalls[0].bin, "codex");
    assert.equal(wakeCalls[0].depth, "1");
  } finally {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Local <-> Cloud Lift-and-Shift: secret denylist, Claude session transfer, delegate mode, dirty-tree safe pull, and rollback", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-move-"));
  const repoDir = path.join(tmpRoot, "demo-repo");
  const homeDir = path.join(tmpRoot, "home");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  try {
    // Initialize a real git repo
    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["config", "user.email", "test@hivra.example"]);
    git(repoDir, ["config", "user.name", "Hivra Test"]);
    fs.writeFileSync(path.join(repoDir, "app.txt"), "initial line\n", "utf8");
    git(repoDir, ["add", "app.txt"]);
    git(repoDir, ["commit", "-m", "initial commit"]);

    // Plant a secret .env file and an untracked file with an API key (SM-M4)
    fs.writeFileSync(path.join(repoDir, ".env"), "DATABASE_URL=postgres://user:supersecret@db/prod\n", "utf8");
    fs.writeFileSync(
      path.join(repoDir, "notes.txt"),
      "Working note with accidental key sk-ant-api03-1234567890abcdefghij\n",
      "utf8",
    );

    // Plant a mock Claude Code session JSONL for this repo
    const claudeProjDir = path.join(homeDir, ".claude", "projects", encodeClaudeProjectDir(repoDir));
    fs.mkdirSync(claudeProjDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeProjDir, "sess-demo-1.jsonl"),
      JSON.stringify({ cwd: repoDir, text: "Inspecting app.txt with ghp_1234567890abcdefghij1234" }) + "\n",
      "utf8",
    );

    // Dry-run move to cloud verifies secret exclusion & scrubbing
    const dryRes = await moveToCloud({
      cwd: repoDir,
      homeDir,
      mode: "transfer",
      runtime: "auto",
      dryRun: true,
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.manifest.runtime, "claude-code");
    assert.equal(dryRes.manifest.session_strategy, "native_resume");
    assert.ok(dryRes.manifest.excluded_secret_paths.includes(".env"));
    assert.ok(dryRes.manifest.redacted_secret_matches >= 2);

    // Build actual bundle & verify unpacked contents contain ZERO secrets and remapped cwd
    const built = buildMoveBundle({ cwd: repoDir, homeDir, remoteCwd: "/workspace" });
    const unpacked = unpackMoveBundle(built.bundleBase64);
    assert.equal(unpacked.workspace.untrackedFiles.some((f) => f.path === ".env"), false);
    assert.equal(JSON.stringify(unpacked).includes("sk-ant-api03-"), false);
    assert.equal(JSON.stringify(unpacked).includes("ghp_1234567890"), false);
    assert.ok(unpacked.session.jsonl.includes("/workspace"));

    // Mode B: Stay-in-App Cloud Delegation sets active-delegation.json & hook surfaces banner
    const delRes = await moveToCloud({
      cwd: repoDir,
      homeDir,
      computerId: "cloud-box-1",
      mode: "delegate",
    });
    assert.equal(delRes.ok, true);
    const hookBanner = await runAgentHook({
      runtime: "claude",
      event: "session-start",
      cwd: repoDir,
      homeDir,
      socketPath: path.join(tmpRoot, "missing.sock"),
    });
    assert.ok(hookBanner.additionalContext?.includes("[HIVRA CLOUD DELEGATION ACTIVE]"));
    const clearDel = await moveToLocal({ mode: "delegate", homeDir });
    assert.equal(clearDel.cleared, true);

    // Simulate cloud edit bundle and pull onto a DIRTY local tree (SM-M8)
    fs.writeFileSync(path.join(repoDir, "app.txt"), "initial line\ncloud edit\n", "utf8");
    const cloudBundle = buildMoveBundle({ cwd: repoDir, homeDir, direction: "cloud_to_local" });

    // Restore local file and make a DIFFERENT uncommitted local edit
    fs.writeFileSync(path.join(repoDir, "app.txt"), "initial line\nlocal uncommitted edit\n", "utf8");
    fs.unlinkSync(path.join(repoDir, "notes.txt"));

    const pulled = applyCloudBundleLocally({
      bundleBase64: cloudBundle.bundleBase64,
      cwd: repoDir,
      homeDir,
      applyMode: "branch",
    });
    assert.equal(pulled.ok, true);
    assert.ok(pulled.operation.applied_branch.startsWith("hivra/cloud-"));
    assert.ok(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8").includes("cloud edit"));
    assert.equal(pulled.operation.resume_command, "claude --resume sess-demo-1");

    // Rollback restores original branch AND uncommitted local edit cleanly!
    const rolled = rollbackLocalMove(pulled.operation.move_id, { homeDir });
    assert.equal(rolled.operation.state, "rolled_back");
    assert.equal(git(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
    assert.ok(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8").includes("local uncommitted edit"));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("CLI hivra setup --dry-run --no-mcp --json executes cleanly end to end", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-cli-setup-"));
  try {
    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    let out = "";
    const code = await runCli(["setup", "--no-mcp", "--dry-run", "--json"], {
      cliDir: path.join(homeDir, ".hivra-cli"),
      homeDir,
      stdout: { write: (s) => { out += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.includeMcp, false);
    assert.equal(parsed.dryRun, true);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("moveToCloud auto-resolves running cloud box, runs remote restore, purges bundle; moveToLocal pulls live bundle", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-remote-move-"));
  const repoDir = path.join(tmpRoot, "repo");
  const homeDir = path.join(tmpRoot, "home");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  try {
    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["config", "user.email", "test@hivra.example"]);
    git(repoDir, ["config", "user.name", "Hivra Test"]);
    fs.writeFileSync(path.join(repoDir, "hello.txt"), "v1\n", "utf8");
    git(repoDir, ["add", "hello.txt"]);
    git(repoDir, ["commit", "-m", "init"]);

    const calls = [];
    fs.writeFileSync(path.join(repoDir, "hello.txt"), "v1\nfrom-cloud\n", "utf8");
    const simulatedCloudBundle = buildMoveBundle({ cwd: repoDir, homeDir, direction: "cloud_to_local" });
    fs.writeFileSync(path.join(repoDir, "hello.txt"), "v1\n", "utf8");

    const mockHub = {
      async listComputers() {
        return [{ id: "comp-claude-1", type: "claude", status: "running" }];
      },
      async createSessionMove(payload) {
        calls.push({ op: "create", target: payload.target_computer_id });
        return { moveId: payload.move_id, state: "preparing" };
      },
      async execOnCloudComputer(id, { argv }) {
        calls.push({ op: "exec", id, argv0: argv[0] });
        if (argv[2].includes("bundleBase64")) {
          return { result: { stdout: JSON.stringify({ ok: true, bundleBase64: simulatedCloudBundle.bundleBase64 }) } };
        }
        return { result: { stdout: JSON.stringify({ restored: true }) } };
      },
      async updateSessionMove(moveId, payload) {
        calls.push({ op: "update", moveId, state: payload.state, purge: payload.purge_bundle });
        return { moveId, state: payload.state };
      },
    };

    const moved = await moveToCloud({
      hubClient: mockHub,
      computerId: "auto",
      mode: "transfer",
      cwd: repoDir,
      homeDir,
    });
    assert.equal(moved.ok, true);
    assert.equal(moved.operation.target_computer_id, "comp-claude-1");
    assert.equal(moved.operation.remote_restored, true);
    assert.equal(moved.operation.state, "active");
    assert.ok(calls.some((c) => c.op === "update" && c.purge === true));

    // Now pull back to local using computerId alone (executes remote pack)
    const pulled = await moveToLocal({
      hubClient: mockHub,
      computerId: "comp-claude-1",
      cwd: repoDir,
      homeDir,
      applyMode: "branch",
    });
    assert.equal(pulled.ok, true);
    assert.ok(fs.readFileSync(path.join(repoDir, "hello.txt"), "utf8").includes("from-cloud"));

    // Fix 5 regression: run buildRemotePackNodeScript in real Node against cloud repo + Claude session + .env
    fs.writeFileSync(path.join(repoDir, ".env"), "SECRET=never_upload\n", "utf8");
    const cloudClaudeDir = path.join(homeDir, ".claude", "projects", encodeClaudeProjectDir(repoDir));
    fs.mkdirSync(cloudClaudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(cloudClaudeDir, "cloud-sess-9.jsonl"),
      JSON.stringify({ cwd: repoDir, msg: "finished with sk-ant-api03-secretsecretsecret1234" }) + "\n",
      "utf8",
    );
    const packScript = buildRemotePackNodeScript(repoDir, "claude-code");
    const packedOut = execFileSync(process.execPath, ["-e", packScript], {
      env: { ...process.env, HOME: homeDir },
      encoding: "utf8",
    }).trim();
    const packedJson = JSON.parse(packedOut);
    const unpackedRemote = unpackMoveBundle(packedJson.bundleBase64);
    assert.equal(unpackedRemote.workspace.untrackedFiles.some((f) => f.path === ".env"), false);
    assert.equal(unpackedRemote.session?.sessionId, "cloud-sess-9");
    assert.equal(unpackedRemote.session?.jsonl.includes("sk-ant-api03-"), false);
    assert.ok(unpackedRemote.session?.jsonl.includes("[REDACTED]"));

    // Fix 6 regression: run buildRemoteRestoreNodeScript in real Node into a fresh target dir & home
    const remoteTargetDir = path.join(tmpRoot, "remote-workspace");
    const remoteHomeDir = path.join(tmpRoot, "remote-home");
    fs.mkdirSync(remoteHomeDir, { recursive: true });
    const restoreScript = buildRemoteRestoreNodeScript(packedJson.bundleBase64, remoteTargetDir);
    const restoreOut = execFileSync(process.execPath, ["-e", restoreScript], {
      env: { ...process.env, HOME: remoteHomeDir },
      encoding: "utf8",
    }).trim();
    assert.equal(JSON.parse(restoreOut).restored, true);
    assert.equal(fs.existsSync(path.join(remoteTargetDir, ".env")), false);
    const restoredSessionPath = path.join(
      remoteHomeDir,
      ".claude",
      "projects",
      encodeClaudeProjectDir(remoteTargetDir),
      "cloud-sess-9.jsonl",
    );
    assert.equal(fs.existsSync(restoredSessionPath), true);
    assert.ok(fs.readFileSync(restoredSessionPath, "utf8").includes(remoteTargetDir));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Pass-4: Claude Desktop detection, multi-player same-repo sessions, broadcast, and zero-fork .git/HEAD reader", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-pass4-"));
  const socketPath = path.join(tmpDir, "mesh.sock");
  const daemon = await startMeshDaemon({
    socketPath,
    homeDir: tmpDir,
    enableCloudBridge: false,
  });

  try {
    // 1. Official Claude Desktop auto-detection on macOS & Linux
    const claudeDesktopDir = path.join(tmpDir, "Library", "Application Support", "Claude");
    fs.mkdirSync(claudeDesktopDir, { recursive: true });
    const detected = detectCodingAgents({ homeDir: tmpDir, platform: "darwin", env: {} });
    const desktopEntry = detected.find((a) => a.id === "claude-desktop");
    assert.ok(desktopEntry?.detected, "Claude Desktop should be detected on macOS");

    // 2. Zero-fork .git/HEAD reader handles both standard repo & worktree pointer file
    const repoDir = path.join(tmpDir, "my-repo");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".git", "HEAD"), "ref: refs/heads/feat/fast-mesh\n", "utf8");
    assert.equal(detectGitBranchSafe(repoDir), "feat/fast-mesh");

    const wtDir = path.join(tmpDir, "my-wt");
    const wtGitDir = path.join(tmpDir, "wt-gitdir");
    fs.mkdirSync(wtDir, { recursive: true });
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");
    fs.writeFileSync(path.join(wtGitDir, "HEAD"), "ref: refs/heads/wt-branch\n", "utf8");
    assert.equal(detectGitBranchSafe(wtDir), "wt-branch");

    // 3. Two simultaneous Claude Code players in the SAME repo get distinct peer IDs & see each other
    const p1Id = deriveLocalPeerId({ runtime: "claude-code", cwd: repoDir, sessionRef: "player-aaaa1111" });
    const p2Id = deriveLocalPeerId({ runtime: "claude-code", cwd: repoDir, sessionRef: "player-bbbb2222" });
    assert.notEqual(p1Id, p2Id);

    await runAgentHook({
      runtime: "claude",
      event: "prompt",
      stdinPayload: { cwd: repoDir, session_id: "player-aaaa1111", prompt: "Working on frontend" },
      cwd: repoDir,
      homeDir: tmpDir,
      socketPath,
    });
    const p2Start = await runAgentHook({
      runtime: "claude",
      event: "session-start",
      stdinPayload: { cwd: repoDir, session_id: "player-bbbb2222" },
      cwd: repoDir,
      homeDir: tmpDir,
      socketPath,
    });
    assert.ok(p2Start.additionalContext?.includes("[HIVRA ONLINE AGENTS]"));
    assert.ok(p2Start.additionalContext?.includes(p1Id));

    // 4. Broadcast delivers to all sibling peers in parallel
    const bc = await broadcastPeerMessage(
      { fromPeerId: p2Id, body: "API contract frozen on v2" },
      { socketPath },
    );
    assert.equal(bc.delivered.length, 1);
    assert.equal(bc.delivered[0].peer_id, p1Id);
  } finally {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
