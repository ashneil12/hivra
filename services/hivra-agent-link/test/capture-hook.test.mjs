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
          cwd: "/Users/ash/Projects/hivra",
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
          cwd: "/Users/ash/Projects/hivra",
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
          cwd: "/Users/ash/Projects/hivra",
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
});
