import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { runCaptureHook, scrubSecretsFromText } from "../src/capture-hook.mjs";
import { runCli } from "../src/cli.mjs";
import { joinWithNonce } from "../src/gateway-client.mjs";
import { ensureAgentKeyPair, saveConfig } from "../src/key-store.mjs";
import {
  buildLocalCliCommand,
  detectAvailableCli,
  parseSummarizerJsonOutput,
  RECURSION_GUARD_ENV,
  runLocalCliSummarizeJob,
  runSummarizeWorkerFile,
} from "../src/local-cli-summarizer.mjs";

function tmpDir(prefix = "hivra-local-cli-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setupState(stateDir) {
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
        JSON.stringify({ nonce: "test-nonce", expiresAt: new Date(Date.now() + 60_000).toISOString() }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (String(url).includes("/token")) {
      return new Response(
        JSON.stringify({ token: "hvra_brain_v1.fake.sig", expiresAt: new Date(Date.now() + 60_000).toISOString() }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    recorded.push(body);
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id ?? 1,
        result: {
          content: [{ type: "text", text: "OK" }],
          structuredContent: { id: "ok-1" },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
}

describe("local-cli-summarizer", () => {
  it("builds safe non-interactive argv for claude haiku and codex exec", () => {
    const c = buildLocalCliCommand("claude", "haiku");
    assert.equal(c.model, "haiku");
    assert.ok(c.args.includes("-p"));
    assert.ok(c.args.includes("--no-session-persistence"));
    assert.ok(c.args.includes("--tools"));

    const x = buildLocalCliCommand("codex", "gpt-4o-mini");
    assert.equal(x.model, "gpt-4o-mini");
    assert.equal(x.args[0], "exec");
    assert.ok(x.args.includes("--sandbox"));
  });

  it("detects preferred or auto CLI cleanly", () => {
    const which = (bin) => (bin === "codex" ? "/usr/local/bin/codex" : null);
    assert.deepEqual(detectAvailableCli({ preferredCli: "auto", whichImpl: which }), {
      cliKind: "codex",
      bin: "/usr/local/bin/codex",
    });
    assert.equal(detectAvailableCli({ preferredCli: "claude", whichImpl: which }), null);
  });

  it("parses JSON output and scrubs any leaked secrets", () => {
    const fakeKey = ["sk", "live", "1234567890abcdef12345678"].join("_");
    const parsed = parseSummarizerJsonOutput(
      `Here is the JSON:\n${JSON.stringify({
        summary: `Fixed proxy matcher using ${fakeKey} safely`,
        concepts: ["Auth", "JWT", "Middleware", "401"],
        mistakeLesson: {
          title: "Exclude capability routes from Clerk JWT parsing",
          lesson: "Always exclude non-Clerk bearer endpoints in proxy.ts matcher.",
          rationale: "Prevents HTTP 500 on 3-segment capability tokens.",
        },
      })}`,
      scrubSecretsFromText,
    );
    assert.ok(parsed);
    assert.ok(!parsed.summary.includes(fakeKey));
    assert.ok(parsed.summary.includes("[REDACTED]"));
    assert.deepEqual(parsed.concepts, ["auth", "jwt", "middleware", "401"]);
    assert.equal(parsed.mistakeLesson?.title, "Exclude capability routes from Clerk JWT parsing");
  });

  it("upgrades parent summary with semantic concept tags and proposes mistake lesson via local CLI", async () => {
    const stateDir = tmpDir();
    try {
      setupState(stateDir);
      const recorded = [];
      const res = await runLocalCliSummarizeJob(
        {
          stateDir,
          preferredCli: "claude",
          model: "haiku",
          pendingParents: [
            {
              id: "ep-parent-99",
              level: 1,
              tags: ["auto-capture", "mistake"],
              child1Summary: "Hit 500 on MCP route due to Clerk JWT middleware",
              child2Summary: "Excluded MCP route in proxy.ts and added regression test",
            },
          ],
        },
        {
          whichImpl: (bin) => (bin === "claude" ? "/usr/local/bin/claude" : null),
          execCliImpl: async () =>
            JSON.stringify({
              summary: "Fixed HTTP 500 on MCP endpoint by excluding it from Clerk JWT middleware in proxy.ts.",
              concepts: ["clerk", "jwt", "middleware", "mcp", "auth"],
              mistakeLesson: {
                title: "Exclude custom bearer endpoints from Clerk proxy matcher",
                lesson: "Always exclude non-Clerk 3-segment capability bearer routes in proxy.ts.",
                rationale: "Prevents Clerk from crashing while parsing custom bearer headers.",
              },
            }),
          scrubFn: scrubSecretsFromText,
          fetchImpl: makeFakeFetch(recorded),
        },
      );

      assert.equal(res.ok, true);
      assert.equal(res.cli, "claude:haiku");
      assert.equal(res.upgraded, 1);
      assert.equal(res.lessonsProposed, 1);
      assert.equal(recorded.length, 2);
      assert.equal(recorded[0].params.name, "memory_upgrade_episode_summary");
      assert.deepEqual(recorded[0].params.arguments.tags, ["clerk", "jwt", "middleware", "mcp", "auth"]);
      assert.equal(recorded[1].params.name, "memory_propose_lesson");
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("honors HIVRA_CAPTURE_HOOK_SKIP=1 recursion guard inside capture-hook", async () => {
    const prev = process.env[RECURSION_GUARD_ENV];
    process.env[RECURSION_GUARD_ENV] = "1";
    try {
      const res = await runCaptureHook({
        event: "turn-stop",
        stdinText: JSON.stringify({ session_id: "s1", last_assistant_message: "Long enough text that would otherwise be captured." }),
      });
      assert.equal(res.captured, false);
      assert.equal(res.reason, "recursion_guard");
    } finally {
      if (prev === undefined) delete process.env[RECURSION_GUARD_ENV];
      else process.env[RECURSION_GUARD_ENV] = prev;
    }
  });

  it("Wave 10: refuses to delete non-job files or symlinks in runSummarizeWorkerFile", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-w10-summ-"));
    try {
      const precious = path.join(dir, "config.json");
      fs.writeFileSync(precious, '{"keep":true}', "utf8");
      const r1 = await runSummarizeWorkerFile(precious);
      assert.equal(r1.ok, false);
      assert.equal(r1.reason, "invalid_job_file");
      assert.equal(fs.existsSync(precious), true, "non-job file must not be deleted");

      const link = path.join(dir, "pending-summarize-link.json");
      fs.symlinkSync(precious, link);
      const r2 = await runSummarizeWorkerFile(link);
      assert.equal(r2.ok, false);
      assert.equal(r2.reason, "invalid_job_file");
      assert.equal(fs.existsSync(precious), true);
      assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Wave 10: rejects invalid gatewayUrl schemes and boolean init flags, and scrubs peer inbox JSON", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-w10-cli-"));
    try {
      await assert.rejects(
        () => joinWithNonce({ stateDir: dir, gatewayUrl: "file:///etc/passwd", orgId: "o1", principalId: "p1", nonce: "n1" }),
        /http|https|gateway/i,
      );

      let stderr = "";
      const rc = await runCli(["init", "--gateway", "--org", "o1", "--principal", "p1", "--nonce", "n1"], {
        stateDir: dir,
        stdout: { write() {} },
        stderr: { write(s) { stderr += s; } },
      });
      assert.equal(rc, 2);
      assert.match(stderr, /Missing or empty value for "--gateway"|Usage: hivra-mem init/);

      // Configure valid stateDir to test peer inbox scrubbing & signal timeout
      const { saveConfig, ensureAgentKeyPair } = await import("../src/key-store.mjs");
      const { publicKey } = ensureAgentKeyPair(dir);
      saveConfig(dir, {
        gatewayUrl: "https://example.invalid",
        orgId: "o1",
        principalId: "p1",
        publicKey,
      });

      let capturedSignal = null;
      let stdoutJson = "";
      const fakeFetch = async (url, init) => {
        if (String(url).includes("/challenge")) {
          return new Response(
            JSON.stringify({ nonce: "test-nonce-w10", expiresAt: new Date(Date.now() + 60_000).toISOString() }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (String(url).includes("/token")) {
          return new Response(
            JSON.stringify({ token: "hvra_brain_v1.fake.w10", expiresAt: new Date(Date.now() + 60_000).toISOString() }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        capturedSignal = init?.signal ?? null;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            messages: [
              {
                message_id: "m1",
                from_peer_id: "cloud:agent\ninjected",
                body_md: "token is sk-ant-api03-1234567890abcdefghijklmnop",
              },
            ],
          }),
        };
      };

      const rcInbox = await runCli(["peer", "inbox", "--json"], {
        stateDir: dir,
        stdout: { write(s) { stdoutJson += s; } },
        stderr: { write() {} },
        fetchImpl: fakeFetch,
      });
      assert.equal(rcInbox, 0);
      assert.ok(capturedSignal instanceof AbortSignal, "mesh fetch must attach AbortSignal timeout");
      const parsed = JSON.parse(stdoutJson);
      assert.doesNotMatch(parsed.messages[0].body_md, /sk-ant-api03/);

      let stdoutText = "";
      const rcInboxText = await runCli(["peer", "inbox"], {
        stateDir: dir,
        stdout: { write(s) { stdoutText += s; } },
        stderr: { write() {} },
        fetchImpl: fakeFetch,
      });
      assert.equal(rcInboxText, 0);
      assert.doesNotMatch(stdoutText, /from: \[CLOUD\] cloud:agent\ninjected/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
