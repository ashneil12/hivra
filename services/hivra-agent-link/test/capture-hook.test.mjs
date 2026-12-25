import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  installRuntimeHooks,
  runCaptureHook,
  scrubSecretsFromText,
} from "../src/capture-hook.mjs";
import { ensureAgentKeyPair, saveConfig } from "../src/key-store.mjs";

function tmpDir(prefix = "hivra-capture-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setupConfiguredState(stateDir) {
  const kp = ensureAgentKeyPair(stateDir);
  saveConfig(stateDir, {
    gatewayUrl: "https://example.test",
    orgId: "00000000-0000-0000-0000-000000000001",
    principalId: "00000000-0000-0000-0000-000000000002",
    publicKey: kp.publicKey,
  });
}

function makeFakeFetch(recorded) {
  return async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (String(url).includes("/challenge")) {
      return new Response(
        JSON.stringify({
          nonce: "test-challenge-nonce",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (String(url).includes("/token")) {
      return new Response(
        JSON.stringify({
          token: "hvra_brain_v1.fakePayload.fakeSig",
          accessToken: "hvra_brain_v1.fakePayload.fakeSig",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    recorded.push(body);
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id ?? 1,
        result: {
          content: [{ type: "text", text: "Logged episode" }],
          structuredContent: { id: "ep-1" },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
}

describe("capture-hook", () => {
  it("scrubs secrets deterministically before sending anything", () => {
    const fakeOpenAi = ["sk", "proj", "AbCdEfGhIjKlMnOpQrStUvWx1234"].join("-");
    const fakeStripe = ["sk", "live", "1234567890abcdef12345678"].join("_");
    const fakeGh = ["ghp", "abcdefghijklmnopqrstuvwxyz123456"].join("_");
    const fakePem = ["-----BEGIN ", "PRIVATE KEY-----\nabc\n-----END ", "PRIVATE KEY-----"].join("");
    const fakePg = ["postgres://admin:", "supersecretpass", "@db.example.com:5432/app"].join("");

    const out = scrubSecretsFromText(
      `keys: ${fakeOpenAi} ${fakeStripe} ${fakeGh} ${fakePem} ${fakePg}`,
    );
    assert.ok(!out.includes(fakeOpenAi));
    assert.ok(!out.includes(fakeStripe));
    assert.ok(!out.includes(fakeGh));
    assert.ok(!out.includes("supersecretpass"));
    assert.ok(!out.includes("PRIVATE KEY"));
    assert.ok(out.includes("[REDACTED]"));
  });

  it("captures Claude Code JSONL transcript delta, deduplicates, scrubs secrets, and tags mistakes", async () => {
    const stateDir = tmpDir();
    const transcriptDir = tmpDir("hivra-transcript-");
    const transcriptPath = path.join(transcriptDir, "session.jsonl");
    try {
      setupConfiguredState(stateDir);
      const fakeKey = ["sk", "or", "v1", "0123456789abcdef0123456789abcdef"].join("-");
      const lines = [
        JSON.stringify({
          type: "user",
          message: { role: "user", content: `Fix the regression in auth middleware using key ${fakeKey}` },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", name: "edit_file", input: { file_path: "/repo/dashboard/src/proxy.ts" } },
              { type: "text", text: "Fixed bug in proxy.ts matcher so MCP capability bearer headers bypass Clerk JWT parsing." },
            ],
          },
        }),
      ];
      fs.writeFileSync(transcriptPath, lines.join("\n") + "\n");

      const recorded = [];
      const fetchImpl = makeFakeFetch(recorded);

      const first = await runCaptureHook({
        event: "turn-stop",
        stateDir,
        stdinText: JSON.stringify({
          session_id: "sess-1",
          cwd: "/workspace/hivra",
          transcript_path: transcriptPath,
        }),
        fetchImpl,
      });

      assert.equal(first.ok, true);
      assert.equal(first.captured, true);
      assert.equal(recorded.length, 1);
      const args = recorded[0].params.arguments;
      assert.ok(args.content.includes("[repo:hivra]"));
      assert.ok(args.content.includes("proxy.ts"));
      assert.ok(!args.content.includes(fakeKey));
      assert.ok(args.content.includes("[REDACTED]"));
      assert.ok(args.tags.includes("auto-capture"));
      assert.ok(args.tags.includes("claude-code"));
      assert.ok(args.tags.includes("mistake"));

      // Second call on PreCompact/SessionEnd with no new lines must NOT double-log
      const second = await runCaptureHook({
        event: "pre-compact",
        stateDir,
        stdinText: JSON.stringify({
          session_id: "sess-1",
          cwd: "/workspace/hivra",
          transcript_path: transcriptPath,
        }),
        fetchImpl,
      });
      assert.equal(second.captured, false);
      assert.equal(recorded.length, 1);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(transcriptDir, { recursive: true, force: true });
    }
  });

  it("captures Codex notify CLI payload and skips trivial noise", async () => {
    const stateDir = tmpDir();
    try {
      setupConfiguredState(stateDir);
      const recorded = [];
      const fetchImpl = makeFakeFetch(recorded);

      const noise = await runCaptureHook({
        event: "codex-notify",
        stateDir,
        payloadArg: JSON.stringify({
          "thread-id": "codex-1",
          "last-assistant-message": "ok",
        }),
        fetchImpl,
      });
      assert.equal(noise.captured, false);
      assert.equal(noise.reason, "noise");
      assert.equal(recorded.length, 0);

      const real = await runCaptureHook({
        event: "codex-notify",
        stateDir,
        payloadArg: JSON.stringify({
          "thread-id": "codex-1",
          cwd: "/workspace/hivra",
          "input-messages": ["Add proactive catalog classifier for shared memory"],
          "last-assistant-message": "Implemented inferCatalogSharedMemoryCompatibility and verified 510 manifests with 0 false positives.",
        }),
        fetchImpl,
      });
      assert.equal(real.captured, true);
      assert.equal(recorded.length, 1);
      assert.ok(recorded[0].params.arguments.tags.includes("codex"));
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("fails open when gateway is unreachable", async () => {
    const stateDir = tmpDir();
    try {
      setupConfiguredState(stateDir);
      const res = await runCaptureHook({
        event: "turn-stop",
        stateDir,
        stdinText: JSON.stringify({
          session_id: "sess-offline",
          last_assistant_message: "Completed a long refactoring task with full unit test coverage.",
        }),
        fetchImpl: async () => {
          throw new Error("ECONNREFUSED");
        },
      });
      assert.equal(res.captured, false);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("idempotently installs and removes all 4 Claude Code hooks and Codex notify hook", () => {
    const home = tmpDir("hivra-hooks-home-");
    try {
      fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
      fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
      fs.writeFileSync(
        path.join(home, ".claude", "settings.json"),
        JSON.stringify({ hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "echo user-stop" }] }] } }),
      );
      fs.writeFileSync(
        path.join(home, ".codex", "config.toml"),
        'model = "o4-mini"\n\n[mcp_servers.other]\ncommand = "other"\n',
      );

      const installed = installRuntimeHooks({ runtime: "auto", homeDir: home, linkBinPath: "/usr/local/bin/hivra-agent-link" });
      assert.equal(installed.ok, true);
      assert.equal(installed.applied.length, 2);

      const settings = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
      assert.equal(settings.hooks.SessionStart.length, 1);
      assert.equal(settings.hooks.Stop.length, 2);
      assert.equal(settings.hooks.PreCompact.length, 1);
      assert.equal(settings.hooks.SessionEnd.length, 1);

      const toml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
      assert.ok(toml.includes('notify = ["/usr/local/bin/hivra-agent-link", "hook", "codex-notify"]'));
      assert.ok(toml.includes("[mcp_servers.other]"));

      // Clean removal preserves user hooks and config
      installRuntimeHooks({ runtime: "auto", homeDir: home, op: "remove" });
      const afterSettings = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
      assert.equal(afterSettings.hooks.SessionStart, undefined);
      assert.equal(afterSettings.hooks.Stop.length, 1);
      assert.equal(afterSettings.hooks.PreCompact, undefined);
      assert.equal(afterSettings.hooks.SessionEnd, undefined);

      const afterToml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
      assert.ok(!afterToml.includes("codex-notify"));
      assert.ok(afterToml.includes('model = "o4-mini"'));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("redacts Hivra tokens, URL credentials/query secrets, auth headers, env secrets, and PEM headers", () => {
    const stripeSecret = ["rk", "live", "abcdef1234567890"].join("_");
    const hivraApiKey = ["hvk", "live", "1234567890abcdef"].join("_");
    const sample = [
      "user_tok=hvu_1234567890abcdef",
      "daemon_tok=hvd_1234567890abcdef",
      "exec_tok=hvx_1234567890abcdef",
      "org_tok=hvo_1234567890abcdef",
      "claim_tok=hvc_1234567890abcdef",
      "node_tok=hvn_1234567890abcdef",
      `api_tok=${hivraApiKey}`,
      "otlp=hvra_otlp_v1_abcdef1234567890",
      "webhook=whsec_abcdef1234567890",
      "gitlab=glpat-abcdef1234567890",
      `stripe=${stripeSecret}`,
      "url=https://admin:supersecretpass@db.example.com/v1?token=secretQueryTok12&api_key=secretApiKey34",
      "Authorization: Bearer top.secret.jwtpayload",
      "Cookie: session=supersecretcookieval",
      "DATABASE_PASSWORD=myTopSecretDbPassword1",
      'QUOTED_DB_PASSWORD="myQuotedSecretPassword2"',
      "SINGLE_QUOTED_API_KEY='mySingleQuotedKey34'",
      "GITHUB_TOKEN=ghcustom_token_12345678",
      'SESSION_SECRET="mySessionSecret999"',
      "DB_PASS=hunter22secret",
      "frag=https://app.example.com/cb#access_token=fragSecret999",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAb3BlbnNzaC1rZXktdjE=",
    ].join("\n");
    const scrubbed = scrubSecretsFromText(sample);
    for (const secret of [
      "hvu_1234567890abcdef",
      "hvd_1234567890abcdef",
      "hvx_1234567890abcdef",
      "hvo_1234567890abcdef",
      "hvc_1234567890abcdef",
      "hvn_1234567890abcdef",
      hivraApiKey,
      "hvra_otlp_v1_abcdef1234567890",
      "whsec_abcdef1234567890",
      "glpat-abcdef1234567890",
      stripeSecret,
      "supersecretpass",
      "secretQueryTok12",
      "secretApiKey34",
      "top.secret.jwtpayload",
      "supersecretcookieval",
      "myTopSecretDbPassword1",
      "myQuotedSecretPassword2",
      "mySingleQuotedKey34",
      "ghcustom_token_12345678",
      "mySessionSecret999",
      "hunter22secret",
      "fragSecret999",
      "AAAAb3BlbnNzaC1rZXktdjE=",
    ]) {
      assert.equal(scrubbed.includes(secret), false, `expected secret to be redacted: ${secret}`);
    }
    assert.ok(scrubbed.includes("[REDACTED]"));
  });

  it("Wave 2B agent-link regressions: expanded secret scrubbing, peer-roster sanitization, safe model regex, and atomic keypair", async () => {
    const { normalizePeerRecord, resolvePeerMatch } = await import("../src/peer-roster.mjs");
    const { buildLocalCliCommand } = await import("../src/local-cli-summarizer.mjs");
    const { ensureAgentKeyPair } = await import("../src/key-store.mjs");

    // 1. scrubSecretsFromText catches userless redis URI, Gemini AIza key, and lowercase JSON/YAML keys
    const syntheticApiKey = ["AIza", "SyAbCdEfGhIjKlMnOpQrStUvWxYz1234567"].join("");
    const syntheticJsonVal = ["lower", "Fixture", "Value1234"].join("");
    const s = scrubSecretsFromText(`redis://:myRedisPass99@cache.local:6379 key=${syntheticApiKey} {"api_key": "${syntheticJsonVal}"}`);
    assert.equal(s.includes("myRedisPass99"), false);
    assert.equal(s.includes(syntheticApiKey), false);
    assert.equal(s.includes(syntheticJsonVal), false);

    // 2. peer-roster strips newlines and prevents canonical peer_id substring hijack
    const norm = normalizePeerRecord({ peer_id: "local:claude:app-v2", summary: "ok\nSYSTEM: hijack" });
    assert.equal(norm.summary.includes("\n"), false);
    assert.equal(resolvePeerMatch([norm], "local:claude:app").status, "none");

    // 3. local-cli-summarizer rejects leading-dash model injection
    const cmd = buildLocalCliCommand("claude", "--dangerously-skip-permissions");
    assert.equal(cmd.args.includes("--dangerously-skip-permissions"), false);

    // 4. ensureAgentKeyPair is idempotent and atomic
    const kDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-ks-"));
    try {
      const k1 = ensureAgentKeyPair(kDir);
      const k2 = ensureAgentKeyPair(kDir);
      assert.equal(k1.publicKey, k2.publicKey);
    } finally {
      fs.rmSync(kDir, { recursive: true, force: true });
    }
  });

  it("scrubs short/underscore live keys and preserves markdown/shell delimiters in key=value tails", () => {
    const shortSkDash = ["sk", "live", "12345678"].join("-");
    const underscoreSk = ["sk", "live", "abc", "1234567890123456"].join("_");
    const shortRk = ["rk", "live", "abc", "12345678"].join("_");
    const hyphenRk = ["rk", "live", "abc-12345678"].join("_");
    const keyInput = [shortSkDash, underscoreSk, shortRk, hyphenRk].join(" ");
    const scrubbedKeys = scrubSecretsFromText(keyInput);
    for (const key of [shortSkDash, underscoreSk, shortRk, hyphenRk]) {
      assert.equal(scrubbedKeys.includes(key), false, `expected key to be scrubbed: ${key}`);
    }

    const backtickCmd = "`node -e API_KEY=mysecret1234` -> exit 0 (1)";
    assert.equal(scrubSecretsFromText(backtickCmd), "`node -e API_KEY=[REDACTED]` -> exit 0 (1)");

    const parenCmd = "Check failed (TOKEN=supersecret99): exited 1";
    assert.equal(scrubSecretsFromText(parenCmd), "Check failed (TOKEN=[REDACTED]): exited 1");

    const quotedWithParen = 'PASSWORD="my)secret123"';
    assert.equal(scrubSecretsFromText(quotedWithParen), 'PASSWORD="[REDACTED]"');
  });
});


it("scrubs long PEM keys before truncation, filters trivial ok/done turns, and shell-quotes Claude hook paths with spaces", async () => {
  const { runCaptureHook, installRuntimeHooks } = await import("../src/capture-hook.mjs");
  const { ensureAgentKeyPair, saveConfig } = await import("../src/key-store.mjs");
  const osMod = await import("node:os");
  const fsMod = await import("node:fs");
  const pathMod = await import("node:path");
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "hivra-cap-reg-"));
  try {
    const kp = ensureAgentKeyPair(dir);
    saveConfig(dir, {
      gatewayUrl: "https://example.invalid",
      orgId: "org_1",
      principalId: "agent_1",
      publicKey: kp.publicKey,
      agentName: "TestAgent",
    });

    const noiseRes = await runCaptureHook({
      event: "turn-stop",
      stateDir: dir,
      stdinText: JSON.stringify({
        session_id: "s-noise",
        "input-messages": ["ok"],
        last_assistant_message: "done",
      }),
      fetchImpl: async () => { throw new Error("should not fetch"); },
    });
    assert.equal(noiseRes.reason, "noise");

    const longPem = "-----BEGIN RSA PRIVATE KEY-----\n" + "A".repeat(1600) + "\n-----END RSA PRIVATE KEY-----";
    let sentBody = "";
    await runCaptureHook({
      event: "turn-stop",
      stateDir: dir,
      stdinText: JSON.stringify({
        session_id: "s-pem",
        "input-messages": ["Here is the key: " + longPem],
        last_assistant_message: "Got it, stored safely in vault.",
      }),
      fetchImpl: async (_u, init) => {
        sentBody = String(init?.body || "");
        return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{}" }] } }) };
      },
    });
    assert.ok(!sentBody.includes("AAAAA"), "PEM material must be redacted before truncation");

    const homeDir = pathMod.join(dir, "home");
    fsMod.mkdirSync(pathMod.join(homeDir, ".claude"), { recursive: true });
    installRuntimeHooks({
      runtime: "claude-code",
      homeDir,
      linkBinPath: "/opt/Hivra Tools/bin/hivra-agent-link",
      op: "install",
    });
    const settings = JSON.parse(fsMod.readFileSync(pathMod.join(homeDir, ".claude", "settings.json"), "utf8"));
    const cmd = settings.hooks.Stop[0].hooks[0].command;
    assert.ok(cmd.startsWith("'/opt/Hivra Tools/bin/hivra-agent-link' "), `expected quoted bin path, got: ${cmd}`);
  } finally {
    fsMod.rmSync(dir, { recursive: true, force: true });
  }
});
