import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  SWEEP_LEDGER_SCHEMA,
  SweepFailure,
  SweepRecorder,
  appendMissingSweepLedgerEntries,
  appendSweepLedgerEntry,
  buildSweepLedgerEntry,
  normalizeTargetOrigin,
  readResults,
  readSweepLedgerEntries,
  sanitizeSweepLedgerText,
  sweepMarkdown,
  sweepVerdict,
} from "../e2e/launch-sweep/result";
import { SWEEP_CHAT_ANSWER, SWEEP_CHAT_PROMPT, SWEEP_TARGETS, selectedTargets } from "../e2e/launch-sweep/targets";
import { PRIVATE_ONLY_QUESTION } from "../e2e/launch-sweep/private-only";
import { softwareEvidenceFromResponse } from "../e2e/launch-sweep/software";
import { UNIVERSAL_CATALOG_MANIFESTS } from "../src/lib/hivra/catalog-manifests/manifests/index";

function recorder(profileId: string, tile: string, knownBroken?: string) {
  return new SweepRecorder({ runId: "r1", baseUrl: "https://canary.example", profileId, tile, kind: "agent", knownBroken });
}

describe("launch sweep results", () => {
  it("fails the run only for customer-facing breakage, not known-broken or not-offered tiles", () => {
    const pass = recorder("hermes-computer", "Hermes");
    pass.done("chat");
    pass.result.passed = true;
    const known = recorder("aeon", "Aeon", "fails at the host step");
    known.fail(new SweepFailure("ready", "product", "host step"), "ready");
    const absent = recorder("nuphos", "Nuphos");
    absent.fail(new SweepFailure("choose", "not_offered", "no tile"), "choose");

    expect(sweepVerdict([pass.result, known.result, absent.result]).ok).toBe(true);

    const broken = recorder("agent-zero", "Agent Zero");
    broken.fail(new SweepFailure("ready", "product", "gateway sign-in check timed out"), "ready");
    const verdict = sweepVerdict([pass.result, broken.result]);
    expect(verdict.ok).toBe(false);
    expect(verdict.broken.map(row => row.tile)).toEqual(["Agent Zero"]);
    expect(sweepMarkdown([pass.result, broken.result])).toContain("| Agent Zero | **Fail** | nothing |");
  });

  it("fails the run when teardown leaves anything running", () => {
    const row = recorder("openclaw", "OpenClaw");
    row.result.passed = true;
    row.result.teardown = { agentsLeft: 1, instancesLeft: 0, accountDeleted: false };
    expect(sweepVerdict([row.result]).leaked).toHaveLength(1);
  });

  it("lists the private-models check per agent and fails the run when it broke", () => {
    const passed = recorder("hermes-computer", "Hermes");
    passed.result.passed = true;
    passed.result.privateOnly = { state: "passed", savedModel: "deepseek-v4-1-flash", replySeconds: 12 };
    const off = recorder("codex", "Codex");
    off.result.passed = true;
    off.result.privateOnly = { state: "not_offered", reason: "this agent does not use the managed gateway" };
    expect(sweepVerdict([passed.result, off.result]).ok).toBe(true);

    const failed = recorder("openclaw", "OpenClaw");
    failed.result.passed = true;
    failed.result.privateOnly = { state: "failed", reason: "turning the setting on answered HTTP 403", savedModel: "deepseek-v4-1-flash" };
    const verdict = sweepVerdict([passed.result, off.result, failed.result]);
    expect(verdict.ok).toBe(false);
    expect(verdict.broken).toHaveLength(0);
    expect(verdict.privateOnlyFailed.map(row => row.tile)).toEqual(["OpenClaw"]);

    const markdown = sweepMarkdown([passed.result, off.result, failed.result]);
    expect(markdown).toContain("## Launch sweep: every launch works, private models only failed on 1");
    expect(markdown).toContain("| Hermes | Pass | Still answered in 12s on deepseek-v4-1-flash |");
    expect(markdown).toContain("| Codex | Not offered | this agent does not use the managed gateway |");
    expect(markdown).toContain("| OpenClaw | **Fail** | turning the setting on answered HTTP 403 |");
  });

  it("writes and reads results for one run", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sweep-"));
    try {
      const row = new SweepRecorder({
        runId: "r1",
        baseUrl: "https://canary.example",
        profileId: "it-tools",
        tile: "IT Tools",
        kind: "agent",
        checkoutSha: "d".repeat(40),
        expectedCanarySha: "a".repeat(40),
        expectedProvisionerVersion: "2026.01.01.1",
        catalog: {
          manifestSha256: "b".repeat(64),
          runtimeKind: "docker-web",
          hostPort: 3201,
          healthPath: "/",
          runtimeRefs: ["corentinth/it-tools:latest"],
        },
      });
      row.fail(new Error("boom\nstack"), "chat");
      row.write(dir);
      const read = readResults(dir, "r1");
      expect(read).toHaveLength(1);
      expect(read[0].failure).toEqual({ stage: "chat", category: "product", reason: "boom" });
      expect(read[0].checkoutSha).toBe("d".repeat(40));
      expect(read[0].expectedCanarySha).toBe("a".repeat(40));
      expect(read[0].expectedProvisionerVersion).toBe("2026.01.01.1");
      expect(read[0].catalog).toMatchObject({
        manifestSha256: "b".repeat(64),
        runtimeKind: "docker-web",
        hostPort: 3201,
        runtimeRefs: ["corentinth/it-tools:latest"],
      });
      expect(readResults(dir, "other")).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("launch sweep targets", () => {
  it("asks questions whose answers are not in the questions, and not each other's", () => {
    expect(SWEEP_CHAT_PROMPT).not.toContain(SWEEP_CHAT_ANSWER);
    expect(PRIVATE_ONLY_QUESTION.prompt).not.toContain(PRIVATE_ONLY_QUESTION.answer);
    expect(PRIVATE_ONLY_QUESTION.answer).not.toBe(SWEEP_CHAT_ANSWER);
    expect(SWEEP_CHAT_PROMPT).not.toContain(PRIVATE_ONLY_QUESTION.answer);
  });

  it("has one entry per profile and filters by id or tile name", () => {
    const ids = SWEEP_TARGETS.map(target => target.profileId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(selectedTargets("agent-zero, OpenClaw").map(target => target.profileId)).toEqual(["openclaw", "agent-zero"]);
    expect(selectedTargets("")).toHaveLength(SWEEP_TARGETS.length);
  });

  it("reduces the owner software API response to compact sweep evidence", () => {
    expect(softwareEvidenceFromResponse({ supported: false })).toEqual({ supported: false });
    expect(softwareEvidenceFromResponse({
      supported: true,
      app: "it-tools",
      cli: null,
      observedAt: "2026-01-01T00:00:00Z",
      view: { kind: "current", installed: "sha256:" + "c".repeat(64) },
    })).toEqual({
      supported: true,
      name: "it-tools",
      state: "current",
      installed: "sha256:" + "c".repeat(64),
      observedAt: "2026-01-01T00:00:00Z",
    });
  });

  it("attaches reproducible manifest evidence to every universal-catalog target", () => {
    const catalogTargets = SWEEP_TARGETS.filter((target) => target.catalog);
    expect(catalogTargets).toHaveLength(UNIVERSAL_CATALOG_MANIFESTS.length);
    expect(catalogTargets.map((target) => target.profileId)).toContain("it-tools");
    for (const target of catalogTargets) {
      expect(target.catalog!.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(target.catalog!.runtimeRefs.length).toBeGreaterThan(0);
      if (target.proof === "app-open" || target.proof === "agent-ui-chat") {
        expect(target.catalog!.hostPort).not.toBeNull();
        expect(target.catalog!.healthPath).toMatch(/^\//);
      }
    }
    expect(SWEEP_TARGETS.find((target) => target.profileId === "claude-code")!.catalog).toBeUndefined();
  });

  it("lists idle use per agent, lightest first, and names agents it couldn't read", () => {
    const base = { minutes: 10, cpuPercentMax: 3, vcpus: 2, memoryMbMax: 900, memoryMbSize: 4096, memoryIncludesCache: true, diskUsedGb: 6.2, diskAllocatedGb: 40 };
    const heavy = recorder("openclaw", "OpenClaw");
    heavy.result.passed = true;
    heavy.result.idle = { ...base, samples: 16, cpuPercentMedian: 2.1, memoryMbMedian: 1300 };
    const light = recorder("ubuntu-server", "Linux computer");
    light.result.passed = true;
    light.result.idle = { ...base, samples: 16, cpuPercentMedian: 0.4, memoryMbMedian: 310 };
    const unread = recorder("omarchy", "Omarchy");
    unread.result.passed = true;
    unread.result.idle = { ...base, samples: 0, cpuPercentMedian: null, memoryMbMedian: null, note: "usage answered HTTP 404" };

    const markdown = sweepMarkdown([heavy.result, light.result, unread.result]);
    expect(markdown).toContain("### Idle use (10 min");
    expect(markdown.indexOf("| Linux computer | 310 MB")).toBeLessThan(markdown.indexOf("| OpenClaw | 1300 MB"));
    expect(markdown).toContain("No idle reading: Omarchy (usage answered HTTP 404).");
  });
});

describe("launch sweep append-only JSONL ledger", () => {
  it("builds structured PASS and FAIL entries with durations, revision SHA, and teardown leak classification", () => {
    const pass = new SweepRecorder({
      runId: "run-20270102-a",
      resourceRunId: "res-1",
      baseUrl: "https://user:pass@canary.example:443/dashboard?token=abc",
      profileId: "hermes-computer",
      tile: "Hermes",
      kind: "agent",
      checkoutSha: "c".repeat(40),
      expectedCanarySha: "d".repeat(40),
    });
    pass.result.startedAt = "2027-01-02T08:30:00.000Z";
    pass.result.finishedAt = "2027-01-02T08:32:05.500Z";
    pass.result.reached = "teardown";
    pass.result.stageSeconds = { account: 2, launch: 5, ready: 90, open: 4, chat: 12, teardown: 8 };
    pass.result.stageMs = { account: 1800, launch: 4650, ready: 90250, open: 3800, chat: 12100, teardown: 7900 };
    pass.result.chat = { surface: "workspace-chat", replySeconds: 7.4 };
    pass.result.passed = true;
    pass.result.teardown = { agentsLeft: 0, instancesLeft: 0, accountDeleted: false };

    const passEntry = buildSweepLedgerEntry(pass.result);
    expect(passEntry).toMatchObject({
      schema: SWEEP_LEDGER_SCHEMA,
      suite: "launch-sweep",
      timestamp: "2027-01-02T08:32:05.500Z",
      run_id: "run-20270102-a",
      resource_run_id: "res-1",
      commit_sha: "d".repeat(40),
      checkout_sha: "c".repeat(40),
      expected_canary_sha: "d".repeat(40),
      target_origin: "https://canary.example",
      runtime: "hermes-computer",
      passed: true,
      status: "pass",
      reached: "teardown",
      boot_ms: 94900,
      ready_ms: 90250,
      open_ms: 3800,
      reply_ms: 7400,
      total_ms: 125500,
      chat_surface: "workspace-chat",
      error_class: null,
      error_summary: null,
      teardown: { agents_left: 0, instances_left: 0, account_deleted: false, error: null },
    });

    // Preserves explicit zero durations instead of coercing to null
    const zeroRow = recorder("codex", "Codex");
    zeroRow.result.stageMs = { launch: 0, ready: 0, open: 0 };
    zeroRow.result.chat = { surface: "terminal", replySeconds: 0 };
    zeroRow.result.passed = true;
    const zeroEntry = buildSweepLedgerEntry(zeroRow.result);
    expect(zeroEntry.boot_ms).toBe(0);
    expect(zeroEntry.ready_ms).toBe(0);
    expect(zeroEntry.open_ms).toBe(0);
    expect(zeroEntry.reply_ms).toBe(0);

    // Teardown leak overrides passed=true so the ledger never reports a false PASS
    const leak = recorder("openclaw", "OpenClaw");
    leak.result.passed = true;
    leak.result.teardown = { agentsLeft: 1, instancesLeft: 0, accountDeleted: false };
    const leakEntry = buildSweepLedgerEntry(leak.result);
    expect(leakEntry.passed).toBe(false);
    expect(leakEntry.status).toBe("fail");
    expect(leakEntry.error_class).toBe("teardown_leak");
    expect(leakEntry.error_summary).toContain("1 agent(s)");

    // Product failure records category:stage
    const fail = recorder("agent-zero", "Agent Zero");
    fail.fail(new SweepFailure("ready", "product", "gateway check timed out"), "ready");
    const failEntry = buildSweepLedgerEntry(fail.result);
    expect(failEntry.passed).toBe(false);
    expect(failEntry.status).toBe("fail");
    expect(failEntry.error_class).toBe("product:ready");
    expect(failEntry.error_summary).toBe("gateway check timed out");

    // Private-only failure is surfaced as fail
    const privFail = recorder("claude-code", "Claude Code");
    privFail.result.passed = true;
    privFail.result.privateOnly = { state: "failed", reason: "HTTP 403 on private model" };
    const privEntry = buildSweepLedgerEntry(privFail.result);
    expect(privEntry.passed).toBe(false);
    expect(privEntry.status).toBe("fail");
    expect(privEntry.error_class).toBe("private_only_failed");

    // Recorder.fail() clears passed=true, and buildSweepLedgerEntry never reports PASS when failure is set
    const lateFail = recorder("hermes-computer", "Hermes");
    lateFail.result.passed = true;
    lateFail.fail(new SweepFailure("idle", "product", "metrics endpoint 500"), "idle");
    expect(lateFail.result.passed).toBe(false);
    lateFail.result.passed = true; // simulate legacy/corrupt JSON with passed=true + failure set
    const lateEntry = buildSweepLedgerEntry(lateFail.result);
    expect(lateEntry.passed).toBe(false);
    expect(lateEntry.status).toBe("fail");
    expect(lateEntry.error_class).toBe("product:idle");

    // Harness failures on knownBroken tiles still count as fail (never masked as known_broken)
    const knownHarnessFail = recorder("aeon", "Aeon", "known product bug");
    knownHarnessFail.fail(new SweepFailure("account", "harness_environment", "QA login broken"), "account");
    expect(buildSweepLedgerEntry(knownHarnessFail.result).status).toBe("fail");

    // Primary failure + teardown leak preserves primary error_class while surfacing both reasons
    const bothFail = recorder("agent-zero", "Agent Zero");
    bothFail.fail(new SweepFailure("ready", "product", "boot timeout"), "ready");
    bothFail.result.teardown = { agentsLeft: 1, instancesLeft: 0, accountDeleted: false, error: "   " };
    const bothEntry = buildSweepLedgerEntry(bothFail.result);
    expect(bothEntry.status).toBe("fail");
    expect(bothEntry.error_class).toBe("product:ready");
    expect(bothEntry.error_summary).toContain("boot timeout");
    expect(bothEntry.error_summary).toContain("1 agent(s)");
    expect(bothEntry.teardown?.error).toBeNull();

    // Empty/invalid expectedCanarySha falls back to valid checkoutSha; non-HTTP(S) URLs fail closed
    const shaRow = new SweepRecorder({
      runId: "r-sha",
      baseUrl: "postgres://admin:secretPass@db.internal:5432/app",
      profileId: "codex",
      tile: "Codex",
      kind: "agent",
      checkoutSha: "e".repeat(40),
      expectedCanarySha: "",
    });
    shaRow.result.passed = true;
    const shaEntry = buildSweepLedgerEntry(shaRow.result);
    expect(shaEntry.commit_sha).toBe("e".repeat(40));
    expect(shaEntry.expected_canary_sha).toBeNull();
    expect(shaEntry.target_origin).toBe("unknown");
    expect(normalizeTargetOrigin("https://u:p@bad host/")).toBe("unknown");
  });

  it("scrubs emails, cookies, headers, URL userinfo, truncated JWTs, query secrets, Hivra prefixes, ANSI escapes, and explicit sensitive values", () => {
    const fakeBearer = ["Bearer", "example" + "SecretValue12345"].join(" ");
    const fakeBasic = "Basic " + ["dXNlcjpw", "YXNzMTIzNA=="].join("");
    const fakeTruncatedJwt = ["eyJ", "aaaaaaaaaa", ".", "bbbbbbbbbb"].join("");
    const fakeKey = ["hivra", "_", "exampleKeyValue99"].join("");
    const fakeCookieVal = ["tok", "sig12345"].join(".");
    const fakeCookieHeader = ["Cookie: ", "__Host-hivra.session_token", "=", fakeCookieVal].join("");
    const fakeApiKeyHeader = ["apikey: ", "rawApi", "KeyValue99"].join("");
    const raw =
      `\u001b[31mFailed\u001b[0m for qa+clerk_test@example.com and qa%2Bclerk_test%40example.com and qa%2540example.com with ${fakeBearer} ${fakeBasic} ` +
      `jwt=${fakeTruncatedJwt} key=${fakeKey} ${fakeCookieHeader} ` +
      `${fakeApiKeyHeader} https://u:p@canary.example/cb?token=secretValue123&__clerk_db_jwt=clk999&ok=1 custom.secret+(1)\nnext line`;

    const cleaned = sanitizeSweepLedgerText(raw, ["secretValue123", "custom.secret+(1)"]);
    expect(cleaned).not.toContain("qa+clerk_test@example.com");
    expect(cleaned).not.toContain("qa%2Bclerk_test%40example.com");
    expect(cleaned).not.toContain("qa%2540example.com");
    expect(cleaned).not.toContain("exampleSecretValue12345");
    expect(cleaned).not.toContain(["dXNlcjpw", "YXNzMTIzNA=="].join(""));
    expect(cleaned).not.toContain(fakeTruncatedJwt);
    expect(cleaned).not.toContain(fakeKey);
    expect(cleaned).not.toContain(fakeCookieVal);
    expect(cleaned).not.toContain(["rawApi", "KeyValue99"].join(""));
    expect(cleaned).not.toContain("u:p@");
    expect(cleaned).not.toContain("clk999");
    expect(cleaned).not.toContain("secretValue123");
    expect(cleaned).not.toContain("custom.secret+(1)");
    expect(cleaned).not.toContain("\n");
    expect(cleaned).not.toContain("\u001b");
    expect(cleaned).toContain("[REDACTED_EMAIL]");
    expect(cleaned).toContain("Bearer [REDACTED]");
    expect(cleaned).toContain("Basic [REDACTED]");
    expect(cleaned).toContain("[REDACTED_JWT]");
    expect(cleaned).toContain("[REDACTED_TOKEN]");
    expect(cleaned).toContain("[REDACTED]");

    // Multi-cookie header, quoted cookies, suffixed Clerk/Better Auth cookies, JSON headers, nested query params, non-HTTP userinfo, and Hivra secret prefixes
    const quotedCookie = ['__Secure-hivra.session_token="', "quoted", " val 123", '"'].join("");
    const sessionDataCookie = ["hivra.session_data", "=", "dataVal999"].join("");
    const clerkDbCookie = ["__clerk_db_jwt_abc", "=", "clkJwt888"].join("");
    const refreshCookie = ["__refresh_xyz", "=", "refTok777"].join("");
    const jsonHeaders = JSON.stringify({
      authorization: ["Bearer", "jsonSecret999"].join(" "),
      cookie: ["__session", "=", "jsonCookie999"].join(""),
    });
    const hvenTok = ["hven_live", "_", "aaaaaaaaaa"].join("");
    const hbgTok = ["hbg_canary", "_", "bbbbbbbbbb"].join("");
    const hwoTok = ["hwo", "_", "cccccccccc"].join("");
    const hseTok = ["hse1", "_", "dddddddddd"].join("");
    const otlpTok = ["hvra_otlp_v1", ".", "eeeeeeeeee"].join("");
    const bkTok = ["bk", "_", "ffffffffff"].join("");
    const nestedUrl = "https://canary.example/login?next=https%3A%2F%2Fcanary.example%2Fcb%3Ftoken%3DnestedSecret55%26a%3D1&ok=1";
    const dbUrl = "postgres://dbuser:dbpass@internal.db:5432/app";

    const multi = sanitizeSweepLedgerText(
      `Cookie: theme=dark; __session_abc123=clerkSecret99; custom_sess=tok999 trailing ${quotedCookie} ${sessionDataCookie} ${clerkDbCookie} ${refreshCookie} ${jsonHeaders} ${hvenTok} ${hbgTok} ${hwoTok} ${hseTok} ${otlpTok} ${bkTok} ${nestedUrl} ${dbUrl}`,
      [],
      2000
    );
    for (const secret of [
      "clerkSecret99",
      "tok999",
      "quoted val 123",
      "dataVal999",
      "clkJwt888",
      "refTok777",
      "jsonSecret999",
      "jsonCookie999",
      hvenTok,
      hbgTok,
      hwoTok,
      hseTok,
      otlpTok,
      bkTok,
      "nestedSecret55",
      "dbuser:dbpass@",
    ]) {
      expect(multi).not.toContain(secret);
    }
    expect(multi).toContain("[REDACTED_COOKIE_HEADER]");
    expect(multi).toContain("[REDACTED_COOKIE]");
    expect(multi).toContain("[REDACTED_HEADER]");
    expect(multi).toContain("postgres://[REDACTED]@internal.db:5432/app");
    expect(multi).toContain("trailing");
    expect(multi).toContain("&ok=1");
  });

  it("preserves reached stage and isolates teardown timing after failure", () => {
    const failed = recorder("agent-zero", "Agent Zero");
    failed.done("account");
    failed.done("launch");
    failed.fail(new SweepFailure("ready", "product", "boot timed out"), "ready");
    failed.resetStageTimer();
    failed.done("teardown");

    expect(failed.result.reached).toBe("launch");
    expect(failed.result.stageMs?.teardown).toBeGreaterThanOrEqual(0);
    expect(failed.result.stageMs?.teardown).toBeLessThan(1_000);

    const passed = recorder("hermes-computer", "Hermes");
    passed.done("account");
    passed.done("chat");
    passed.result.passed = true;
    passed.resetStageTimer();
    passed.done("teardown");
    expect(passed.result.reached).toBe("teardown");
  });

  it("appends PASS and FAIL entries atomically without overwriting, enforces 0600, deduplicates backfills, and rejects symlinks and FIFOs", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sweep-ledger-"));
    try {
      const ledgerPath = path.join(dir, "nested", "canary-launch-sweep.jsonl");
      const first = recorder("hermes-computer", "Hermes");
      first.result.resourceRunId = "res-a";
      first.result.passed = true;
      first.done("ready");
      first.result.finishedAt = "2027-01-02T08:31:00.000Z";

      const second = recorder("agent-zero", "Agent Zero");
      second.result.resourceRunId = "res-b";
      second.fail(new SweepFailure("chat", "product", "no reply for qa@example.com"), "chat");
      second.result.finishedAt = "2027-01-02T08:34:00.000Z";

      appendSweepLedgerEntry(ledgerPath, first.result);
      appendSweepLedgerEntry(ledgerPath, second.result, { sensitiveValues: ["qa@example.com"] });

      const mode = statSync(ledgerPath).mode & 0o777;
      expect(mode).toBe(0o600);

      const rawLines = readFileSync(ledgerPath, "utf8").trim().split("\n");
      expect(rawLines).toHaveLength(2);
      expect(rawLines[1]).not.toContain("qa@example.com");

      const entries = readSweepLedgerEntries(ledgerPath);
      expect(entries.map((e) => [e.runtime, e.status])).toEqual([
        ["hermes-computer", "pass"],
        ["agent-zero", "fail"],
      ]);

      // Idempotent backfill skips already-recorded entries and appends only new ones
      const third = recorder("codex", "Codex");
      third.result.resourceRunId = "res-c";
      third.result.passed = true;
      const added = appendMissingSweepLedgerEntries(ledgerPath, [first.result, second.result, third.result]);
      expect(added).toHaveLength(1);
      expect(added[0].runtime).toBe("codex");
      expect(readSweepLedgerEntries(ledgerPath)).toHaveLength(3);

      // Tolerates a malformed historical line when reading/deduplicating
      writeFileSync(ledgerPath, `${readFileSync(ledgerPath, "utf8")}{not-valid-json\n`, { mode: 0o600 });
      expect(readSweepLedgerEntries(ledgerPath)).toHaveLength(3);
      expect(appendMissingSweepLedgerEntries(ledgerPath, [third.result])).toHaveLength(0);

      // Rejects symlink ledger target (O_NOFOLLOW) and symlinked parent dir
      const symlinkPath = path.join(dir, "ledger-link.jsonl");
      symlinkSync(ledgerPath, symlinkPath);
      expect(() => appendSweepLedgerEntry(symlinkPath, third.result)).toThrow();
      expect(() => readSweepLedgerEntries(symlinkPath)).toThrow();

      const symlinkDir = path.join(dir, "nested-link");
      symlinkSync(path.join(dir, "nested"), symlinkDir);
      expect(() =>
        appendSweepLedgerEntry(path.join(symlinkDir, "canary-launch-sweep.jsonl"), third.result)
      ).toThrow();

      // Rejects FIFO without blocking (O_NONBLOCK)
      if (process.platform !== "win32") {
        const fifoPath = path.join(dir, "sweep.fifo");
        execFileSync("mkfifo", [fifoPath]);
        expect(() => appendSweepLedgerEntry(fifoPath, third.result)).toThrow();
        expect(() => readSweepLedgerEntries(fifoPath)).toThrow();
      }

      // Rejects symlinked ancestor directory (not only immediate parent)
      mkdirSync(path.join(dir, "nested", "deep"), { recursive: true });
      expect(() =>
        appendSweepLedgerEntry(path.join(symlinkDir, "deep", "sub", "canary-launch-sweep.jsonl"), third.result)
      ).toThrow(/must not be a symlink/);

      // Reaps stale lock owned by a dead PID atomically
      const lockPath = `${ledgerPath}.lock`;
      writeFileSync(lockPath, "999999999\n", { mode: 0o600 });
      const oldDate = new Date(Date.now() - 60_000);
      utimesSync(lockPath, oldDate, oldDate);
      const fourth = recorder("openclaw", "OpenClaw");
      fourth.result.resourceRunId = "res-d";
      fourth.result.passed = true;
      appendSweepLedgerEntry(ledgerPath, fourth.result);
      expect(readSweepLedgerEntries(ledgerPath)).toHaveLength(4);

      // Rejects dangling symlink at .lock promptly without busy-spinning
      symlinkSync(path.join(dir, "does-not-exist"), lockPath);
      expect(() => appendSweepLedgerEntry(ledgerPath, third.result)).toThrow(/not a regular file/);
      rmSync(lockPath, { force: true });


    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles multi-process concurrent appends and real launch-sweep-summary CLI idempotent backfill", async () => {
    const { spawn } = await import("node:child_process");
    const dir = mkdtempSync(path.join(tmpdir(), "sweep-mp-"));
    try {
      const ledgerPath = path.join(dir, "mp-ledger.jsonl");
      const outDir = path.join(dir, "results");
      const r1 = recorder("hermes-computer", "Hermes");
      r1.result.resourceRunId = "cli-res-1";
      r1.result.passed = true;
      r1.done("chat");
      r1.write(outDir);

      // Verify per-run result JSON is written with 0600 permissions
      const writtenJson = path.join(outDir, "r1-hermes-computer.json");
      expect(statSync(writtenJson).mode & 0o777).toBe(0o600);

      // Run 4 concurrent launch-sweep-summary CLI processes pointing at the same ledger
      const dashboardDir = path.resolve(__dirname, "..");
      const tsNodeEnv = {
        ...process.env,
        TS_NODE_TRANSPILE_ONLY: "true",
        TS_NODE_COMPILER_OPTIONS: JSON.stringify({ module: "commonjs", moduleResolution: "node" }),
      };
      const runSummary = () =>
        new Promise<number>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            ["-r", "ts-node/register/transpile-only", "-r", "tsconfig-paths/register", "scripts/launch-sweep-summary.ts", "r1"],
            {
              cwd: dashboardDir,
              env: {
                ...tsNodeEnv,
                LAUNCH_SWEEP_OUT_DIR: outDir,
                LAUNCH_SWEEP_LEDGER_PATH: ledgerPath,
              },
              stdio: "ignore",
            }
          );
          child.on("error", reject);
          child.on("close", (code) => resolve(code ?? 1));
        });

      const codes = await Promise.all([runSummary(), runSummary(), runSummary(), runSummary()]);
      expect(codes).toEqual([0, 0, 0, 0]);
      // Exactly 1 deduplicated line despite 4 concurrent CLI backfill writers
      expect(readSweepLedgerEntries(ledgerPath)).toHaveLength(1);
      expect(statSync(ledgerPath).mode & 0o777).toBe(0o600);

      // Spawn 6 concurrent processes each appending distinct entries via tsx
      const mpLedger = path.join(dir, "concurrent.jsonl");
      const snippet = `
        const { appendSweepLedgerEntry, SweepRecorder } = require('./e2e/launch-sweep/result');
        const ledger = process.env.TEST_LEDGER;
        const w = process.env.TEST_W;
        for (let i = 0; i < 5; i += 1) {
          const r = new SweepRecorder({ runId: 'run-' + w + '-' + i, baseUrl: 'https://canary.example', profileId: 'p-' + w, tile: 'Tile', kind: 'agent' });
          r.result.passed = true;
          appendSweepLedgerEntry(ledger, r.result);
        }
      `;
      const runWorker = (w: number) =>
        new Promise<number>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            ["-r", "ts-node/register/transpile-only", "-e", snippet],
            {
              cwd: dashboardDir,
              env: { ...tsNodeEnv, TEST_LEDGER: mpLedger, TEST_W: String(w) },
              stdio: "ignore",
            }
          );
          child.on("error", reject);
          child.on("close", (code) => resolve(code ?? 1));
        });

      const workerCodes = await Promise.all([0, 1, 2, 3, 4, 5].map(runWorker));
      expect(workerCodes).toEqual([0, 0, 0, 0, 0, 0]);
      const mpEntries = readSweepLedgerEntries(mpLedger);
      expect(mpEntries).toHaveLength(30);
      expect(new Set(mpEntries.map((e) => e.run_id)).size).toBe(30);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
