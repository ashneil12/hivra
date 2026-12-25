import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCli } from "../src/cli.mjs";
import { saveCliConfig } from "../src/config.mjs";
import {
  DesignClient,
  formatJobSummaryLines,
  normalizeDesignError,
  sanitizeUserMessage,
  suggestedNextCommand,
} from "../src/design.mjs";

const JOB_ID = "00000000-0000-4000-8000-000000000001";
const FAKE_TOKEN = "hivra_test_design_token_placeholder";

function makeIo() {
  let out = "";
  let err = "";
  return {
    stdout: { write: (chunk) => { out += String(chunk); } },
    stderr: { write: (chunk) => { err += String(chunk); } },
    getOut: () => out,
    getErr: () => err,
  };
}

function makeResponse(status, body, headers = {}) {
  const normalizedHeaders = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => normalizedHeaders.get(String(name).toLowerCase()) ?? null,
    },
    json: async () => body,
    arrayBuffer: async () => (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))),
  };
}

function sampleJob(overrides = {}) {
  return {
    id: JOB_ID,
    mode: "standard",
    selectionMode: "manual",
    siteType: "saas",
    brief: "A crisp B2B SaaS landing page for an analytics platform.",
    redesignUrl: null,
    harnessId: "hivra-design",
    harnessVersion: "3.3.0-canary",
    publicPhase: "concepts_ready",
    phaseIndex: 2,
    phaseLabel: "Visual Concepts",
    recommendedPollAfterSeconds: null,
    nextAllowedActions: ["select_pitch", "iterate_pitches", "cancel_job"],
    exportReady: false,
    pitchCount: 3,
    pitchRoundsUsed: 1,
    maxPitchRounds: 3,
    revisionsUsed: 0,
    maxRevisions: 5,
    selectedPitchId: null,
    pitches: [
      {
        pitchId: "pitch_1",
        round: 1,
        scope: "theme",
        title: "Editorial Slate",
        summary: "High-contrast Swiss grid with generous whitespace.",
        previewUrl: "https://canary.hermesos.cloud/api/v1/design/previews/tok1",
        createdAt: "2026-12-25T09:00:00Z",
      },
      {
        pitchId: "pitch_2",
        round: 1,
        scope: "theme",
        title: "Warm Studio",
        summary: "Soft cream surfaces with bold serif display headings.",
        previewUrl: "https://canary.hermesos.cloud/api/v1/design/previews/tok2",
        createdAt: "2026-12-25T09:00:00Z",
      },
    ],
    checkpoints: [
      {
        checkpointId: "cp_initial_01",
        phase: "concepts_ready",
        summary: "Initial visual concepts generated",
        previewUrl: null,
        createdAt: "2026-12-25T09:00:00Z",
      },
    ],
    previewUrl: null,
    pauseReason: null,
    resumeGuidance: null,
    pauseRecovery: null,
    errorCode: null,
    errorMessage: null,
    createdAt: "2026-12-25T08:59:00Z",
    updatedAt: "2026-12-25T09:00:00Z",
    ...overrides,
  };
}

test("hivra design help and top-level help expose dedicated design commands", async () => {
  const io1 = makeIo();
  const code1 = await runCli(["design", "help"], { stdout: io1.stdout, stderr: io1.stderr, env: {} });
  assert.equal(code1, 0);
  assert.match(io1.getOut(), /hivra design create/);
  assert.match(io1.getOut(), /hivra design watch/);
  assert.match(io1.getOut(), /hivra design select/);
  assert.match(io1.getOut(), /hivra design export/);

  const io2 = makeIo();
  const code2 = await runCli(["help", "design"], { stdout: io2.stdout, stderr: io2.stderr, env: {} });
  assert.equal(code2, 0);
  assert.equal(io2.getOut(), io1.getOut());

  const io3 = makeIo();
  const code3 = await runCli(["help"], { stdout: io3.stdout, stderr: io3.stderr, env: {} });
  assert.equal(code3, 0);
  assert.match(io3.getOut(), /hivra design <create\|list\|status/);
});

test("hivra design fails closed with actionable auth errors and rejects --token flags", async () => {
  const tmpDir = mkdtempSyncSafe();
  try {
    const ioMissing = makeIo();
    const codeMissing = await runCli(["design", "list", "--json"], {
      cliDir: tmpDir,
      stdout: ioMissing.stdout,
      stderr: ioMissing.stderr,
      env: {},
    });
    assert.equal(codeMissing, 1);
    const parsedMissing = JSON.parse(ioMissing.getOut());
    assert.equal(parsedMissing.ok, false);
    assert.equal(parsedMissing.error.code, "missing_auth");
    assert.match(parsedMissing.error.nextStep, /hivra login/);
    assert.match(parsedMissing.error.nextStep, /HIVRA_API_KEY/);

    const ioSecretFlag = makeIo();
    const codeSecretFlag = await runCli(["design", "list", "--token", "should-not-accept", "--json"], {
      cliDir: tmpDir,
      stdout: ioSecretFlag.stdout,
      stderr: ioSecretFlag.stderr,
      env: {},
    });
    assert.equal(codeSecretFlag, 1);
    const parsedSecretFlag = JSON.parse(ioSecretFlag.getOut());
    assert.equal(parsedSecretFlag.error.code, "unsafe_secret_flag");
    assert.doesNotMatch(ioSecretFlag.getOut(), /should-not-accept/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sanitizeUserMessage strips stack traces, local paths, and bearer/api tokens", () => {
  const dirty = [
    "Boom at /Users/example/secret/file.ts:42 with Bearer abc.def.ghi and /home/example/repo/foo.mjs",
    "    at runSomething (/opt/example/internal/runner.js:12:4)",
    "    at processTicksAndRejections (node:internal/process/task_queues:95:5)",
  ].join("\n");
  const clean = sanitizeUserMessage(dirty);
  assert.doesNotMatch(clean, /\/Users\/example/);
  assert.doesNotMatch(clean, /\/home\/example/);
  assert.doesNotMatch(clean, /\/opt\/example/);
  assert.doesNotMatch(clean, /abc\.def\.ghi/);
  assert.doesNotMatch(clean, /processTicksAndRejections/);
  assert.match(clean, /Bearer \[redacted\]/);
});

test("hivra design create -> watch -> select -> iterate -> steer -> rollback -> resume -> export -> cancel full REST contract", async () => {
  const tmpDir = mkdtempSyncSafe();
  saveCliConfig({ url: "https://canary.hermesos.cloud", token: FAKE_TOKEN, email: "qa@example.com" }, tmpDir);

  const calls = [];
  const bundleBytes = Buffer.from("PK\x03\x04mock-hivra-design-release-zip");
  const bundleSha = crypto.createHash("sha256").update(bundleBytes).digest("hex");
  let statusPolls = 0;

  const mockFetch = async (url, init = {}) => {
    const parsedUrl = new URL(url);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    calls.push({
      method: init.method || "GET",
      pathname: parsedUrl.pathname + parsedUrl.search,
      headers: init.headers || {},
      body,
    });

    if (parsedUrl.pathname === "/api/v1/design/jobs" && init.method === "POST") {
      return makeResponse(202, { job: sampleJob({ publicPhase: "planning", phaseIndex: 1, phaseLabel: "Planning", recommendedPollAfterSeconds: 2, pitches: [] }) }, { "x-request-id": "req_create" });
    }
    if (parsedUrl.pathname === "/api/v1/design/jobs" && (!init.method || init.method === "GET")) {
      return makeResponse(200, {
        data: [sampleJob()],
        nextCursor: null,
        hasMore: false,
        entitlement: {
          planKey: "prime",
          planName: "Hivra Prime",
          byokConfigured: true,
          startsRemainingThisCycle: 4,
          includedStartsPerCycle: 5,
          activeJobCount: 1,
          maxActiveJobs: 2,
        },
      });
    }
    if (parsedUrl.pathname === `/api/v1/design/jobs/${JOB_ID}` && (!init.method || init.method === "GET")) {
      statusPolls += 1;
      if (statusPolls === 1) {
        return makeResponse(429, { error: { code: "rate_limited", message: "Slow down", retryAfterSeconds: 1 } }, { "retry-after": "1" });
      }
      if (statusPolls === 2) {
        return makeResponse(200, { job: sampleJob({ publicPhase: "planning", phaseIndex: 1, phaseLabel: "Planning", recommendedPollAfterSeconds: 3, pitches: [] }) });
      }
      return makeResponse(200, { job: sampleJob({ publicPhase: "concepts_ready", phaseIndex: 2, phaseLabel: "Visual Concepts" }) }, { "x-request-id": "req_watch" });
    }
    if (parsedUrl.pathname === `/api/v1/design/jobs/${JOB_ID}/pitches/select`) {
      return makeResponse(200, { job: sampleJob({ publicPhase: "building", phaseIndex: 3, phaseLabel: "Building", selectedPitchId: body.pitchId }) });
    }
    if (parsedUrl.pathname === `/api/v1/design/jobs/${JOB_ID}/pitches/iterate`) {
      return makeResponse(200, { job: sampleJob({ pitchRoundsUsed: 2 }) });
    }
    if (parsedUrl.pathname === `/api/v1/design/jobs/${JOB_ID}/steer`) {
      return makeResponse(200, { job: sampleJob({ publicPhase: "building", revisionsUsed: 1 }) });
    }
    if (parsedUrl.pathname === `/api/v1/design/jobs/${JOB_ID}/resume`) {
      return makeResponse(200, { job: sampleJob({ publicPhase: "building", pauseReason: null }) });
    }
    if (parsedUrl.pathname === `/api/v1/design/jobs/${JOB_ID}/export` && (!init.method || init.method === "GET")) {
      return makeResponse(404, { error: { code: "not_found", message: "No verified release export yet." } });
    }
    if (parsedUrl.pathname === `/api/v1/design/jobs/${JOB_ID}/export` && init.method === "POST") {
      return makeResponse(200, {
        release: {
          id: "rel_123",
          jobId: JOB_ID,
          releaseSlug: "acme-saas",
          releasePath: "releases/acme-saas/",
          exportSchemaVersion: "1.0",
          harnessVersion: "3.3.0-canary",
          bundleSha256: bundleSha,
          fileCount: 12,
          totalBytes: bundleBytes.length,
          files: [{ path: "index.html", bytes: 1024, sha256: "a".repeat(64) }],
          downloadUrl: "https://canary.hermesos.cloud/downloads/acme-saas.zip",
          expiresAt: "2026-12-26T09:00:00Z",
          createdAt: "2026-12-25T09:05:00Z",
        },
      });
    }
    if (parsedUrl.pathname === "/downloads/acme-saas.zip") {
      return makeResponse(200, bundleBytes);
    }
    if (parsedUrl.pathname === `/api/v1/design/jobs/${JOB_ID}/cancel`) {
      return makeResponse(200, { job: sampleJob({ publicPhase: "cancelled", nextAllowedActions: [] }) });
    }
    throw new Error(`Unexpected mock request: ${init.method || "GET"} ${url}`);
  };

  const sleepDelays = [];
  const fastSleep = async (ms) => { sleepDelays.push(ms); };

  try {
    // 1. create
    const ioCreate = makeIo();
    assert.equal(
      await runCli(
        [
          "design", "create", "A crisp B2B SaaS landing page",
          "--mode", "standard",
          "--selection-mode", "manual",
          "--pitch-count", "3",
          "--site-type", "saas",
          "--include-video",
          "--video-source", "api",
          "--video-provider", "openrouter",
          "--idempotency-key", "idem-create-1",
          "--json",
        ],
        { cliDir: tmpDir, stdout: ioCreate.stdout, stderr: ioCreate.stderr, fetchImpl: mockFetch, env: {} },
      ),
      0,
    );
    const created = JSON.parse(ioCreate.getOut());
    assert.equal(created.ok, true);
    assert.equal(created.job.id, JOB_ID);
    assert.equal(calls[0].headers.authorization, `Bearer ${FAKE_TOKEN}`);
    assert.equal(calls[0].headers["idempotency-key"], "idem-create-1");
    assert.deepEqual(calls[0].body.videoOptions, {
      includeVideo: true,
      videoSource: "api",
      videoProvider: "openrouter",
    });

    // 2. list (human mode)
    const ioList = makeIo();
    assert.equal(
      await runCli(["design", "list", "--limit", "10"], {
        cliDir: tmpDir, stdout: ioList.stdout, stderr: ioList.stderr, fetchImpl: mockFetch, env: {},
      }),
      0,
    );
    assert.match(ioList.getOut(), /Plan: Hivra Prime \| Starts left: 4\/5/);
    assert.match(ioList.getOut(), /Vault BYOK: configured/);

    // 3. watch (handles 429 retry-after + recommendedPollAfterSeconds -> reaches concepts_ready)
    const ioWatch = makeIo();
    assert.equal(
      await runCli(["design", "watch", JOB_ID, "--json"], {
        cliDir: tmpDir, stdout: ioWatch.stdout, stderr: ioWatch.stderr, fetchImpl: mockFetch, env: {}, sleepImpl: fastSleep,
      }),
      0,
    );
    const watched = JSON.parse(ioWatch.getOut());
    assert.equal(watched.ok, true);
    assert.equal(watched.reachedPhase, "concepts_ready");
    assert.equal(watched.polls, 2);
    assert.deepEqual(sleepDelays, [1000, 3000]);

    // 4. select
    const ioSelect = makeIo();
    assert.equal(
      await runCli(["design", "select", JOB_ID, "pitch_1", "--scope", "theme", "--json"], {
        cliDir: tmpDir, stdout: ioSelect.stdout, stderr: ioSelect.stderr, fetchImpl: mockFetch, env: {},
      }),
      0,
    );
    assert.equal(JSON.parse(ioSelect.getOut()).job.selectedPitchId, "pitch_1");

    // 5. iterate
    const ioIter = makeIo();
    assert.equal(
      await runCli(["design", "iterate", JOB_ID, "--feedback", "Warmer typography", "--count", "2", "--json"], {
        cliDir: tmpDir, stdout: ioIter.stdout, stderr: ioIter.stderr, fetchImpl: mockFetch, env: {},
      }),
      0,
    );
    assert.equal(JSON.parse(ioIter.getOut()).job.pitchRoundsUsed, 2);

    // 6. steer & rollback
    const ioSteer = makeIo();
    assert.equal(
      await runCli(["design", "steer", JOB_ID, "Tighten hero headline", "--json"], {
        cliDir: tmpDir, stdout: ioSteer.stdout, stderr: ioSteer.stderr, fetchImpl: mockFetch, env: {},
      }),
      0,
    );
    assert.equal(calls.at(-1).body.instruction, "Tighten hero headline");

    const ioRollback = makeIo();
    assert.equal(
      await runCli(["design", "rollback", JOB_ID, "cp_initial_01", "--json"], {
        cliDir: tmpDir, stdout: ioRollback.stdout, stderr: ioRollback.stderr, fetchImpl: mockFetch, env: {},
      }),
      0,
    );
    assert.equal(calls.at(-1).body.checkpointId, "cp_initial_01");

    // 7. resume
    const ioResume = makeIo();
    assert.equal(
      await runCli(["design", "resume", JOB_ID, "--json"], {
        cliDir: tmpDir, stdout: ioResume.stdout, stderr: ioResume.stderr, fetchImpl: mockFetch, env: {},
      }),
      0,
    );
    assert.equal(JSON.parse(ioResume.getOut()).job.publicPhase, "building");

    // 8. export with 404->POST fallback + --out download + SHA-256 verification
    const outZip = path.join(tmpDir, "downloads", "acme.zip");
    const ioExport = makeIo();
    assert.equal(
      await runCli(["design", "export", JOB_ID, "--out", outZip, "--json"], {
        cliDir: tmpDir, stdout: ioExport.stdout, stderr: ioExport.stderr, fetchImpl: mockFetch, env: {},
      }),
      0,
    );
    const exported = JSON.parse(ioExport.getOut());
    assert.equal(exported.ok, true);
    assert.equal(exported.download.savedPath, outZip);
    assert.equal(exported.download.sha256, bundleSha);
    assert.deepEqual(fs.readFileSync(outZip), bundleBytes);

    // 9. cancel
    const ioCancel = makeIo();
    assert.equal(
      await runCli(["design", "cancel", JOB_ID, "--json"], {
        cliDir: tmpDir, stdout: ioCancel.stdout, stderr: ioCancel.stderr, fetchImpl: mockFetch, env: {},
      }),
      0,
    );
    assert.equal(JSON.parse(ioCancel.getOut()).job.publicPhase, "cancelled");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("hivra design local validation blocks bad UUIDs, missing redesign-url, and retired video providers", async () => {
  const tmpDir = mkdtempSyncSafe();
  let networkHit = false;
  const failFetch = async () => {
    networkHit = true;
    throw new Error("Should not hit network");
  };

  try {
    const ioUuid = makeIo();
    assert.equal(
      await runCli(["design", "status", "not-a-uuid", "--json"], {
        cliDir: tmpDir, stdout: ioUuid.stdout, stderr: ioUuid.stderr, fetchImpl: failFetch, env: { HIVRA_API_KEY: FAKE_TOKEN },
      }),
      1,
    );
    assert.equal(JSON.parse(ioUuid.getOut()).error.code, "validation_error");

    const ioRedesign = makeIo();
    assert.equal(
      await runCli(["design", "create", "Redesign my site", "--mode", "redesign", "--json"], {
        cliDir: tmpDir, stdout: ioRedesign.stdout, stderr: ioRedesign.stderr, fetchImpl: failFetch, env: { HIVRA_API_KEY: FAKE_TOKEN },
      }),
      1,
    );
    assert.match(JSON.parse(ioRedesign.getOut()).error.message, /--redesign-url is required/);

    const ioUseApi = makeIo();
    assert.equal(
      await runCli(["design", "create", "Cinematic site", "--include-video", "--video-provider", "useapi", "--json"], {
        cliDir: tmpDir, stdout: ioUseApi.stdout, stderr: ioUseApi.stderr, fetchImpl: failFetch, env: { HIVRA_API_KEY: FAKE_TOKEN },
      }),
      1,
    );
    assert.match(JSON.parse(ioUseApi.getOut()).error.message, /retired/);
    assert.equal(networkHit, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("hivra design maps BYOK, plan_required, scope, and not_ready errors into actionable Agent-DX messages", async () => {
  const hubUrl = "https://canary.hermesos.cloud";

  const byok = normalizeDesignError(
    { status: 422, code: "missing_byok_key", message: "No active AI provider key in Vault.", details: { vault_url: "/dashboard/vault?returnTo=/dashboard/design" } },
    { hubUrl },
  );
  assert.equal(byok.code, "missing_byok_key");
  assert.equal(byok.actionUrl, "https://canary.hermesos.cloud/dashboard/vault?returnTo=/dashboard/design");
  assert.match(byok.nextStep, /Hivra Vault/);

  const plan = normalizeDesignError(
    { status: 402, code: "plan_required", message: "", details: { upgrade_url: "/dashboard/billing" } },
    { hubUrl },
  );
  assert.equal(plan.code, "plan_required");
  assert.match(plan.message, /Hivra Prime/);
  assert.equal(plan.actionUrl, "https://canary.hermesos.cloud/dashboard/billing");

  const scope = normalizeDesignError(
    { status: 403, code: "insufficient_scope", message: "", details: { required_scope: "design:write" } },
    { hubUrl },
  );
  assert.equal(scope.code, "insufficient_scope");
  assert.match(scope.message, /design:write/);
  assert.match(scope.nextStep, /design:read and design:write/);

  const notReady = normalizeDesignError({ status: 409, code: "not_ready", message: "Job is still building." }, { hubUrl });
  assert.equal(notReady.code, "not_ready");
  assert.match(notReady.nextStep, /hivra design watch/);

  // Checksum mismatch fails closed and leaves no partial file
  const tmpDir = mkdtempSyncSafe();
  const badZipPath = path.join(tmpDir, "bad.zip");
  try {
    const mockFetch = async (url) => {
      if (String(url).includes("/export")) {
        return makeResponse(200, {
          release: {
            id: "rel_bad",
            jobId: JOB_ID,
            releaseSlug: "bad-site",
            bundleSha256: "f".repeat(64),
            fileCount: 1,
            totalBytes: 5,
            downloadUrl: "https://canary.hermesos.cloud/downloads/bad.zip",
          },
        });
      }
      return makeResponse(200, Buffer.from("corrupted-bytes"));
    };
    const ioBad = makeIo();
    assert.equal(
      await runCli(["design", "export", JOB_ID, "--out", badZipPath, "--json"], {
        cliDir: tmpDir, stdout: ioBad.stdout, stderr: ioBad.stderr, fetchImpl: mockFetch, env: { HIVRA_API_KEY: FAKE_TOKEN },
      }),
      1,
    );
    assert.equal(JSON.parse(ioBad.getOut()).error.code, "checksum_mismatch");
    assert.equal(fs.existsSync(badZipPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function mkdtempSyncSafe() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hivra-design-cli-test-"));
}

test("Stage 1 regressions: download SSRF/redirect blocking, missing flag value errors, repeated constraints, select --watch, and TypeError classification", async () => {
  const tmpDir = mkdtempSyncSafe();
  try {
    // 1. SSRF / redirect blocking in downloadRelease -> invalid_download_url (502)
    const ssrfFetch = async (url, init) => {
      if (String(url).includes("/export")) {
        return makeResponse(200, {
          release: {
            id: "rel_ssrf",
            jobId: JOB_ID,
            releaseSlug: "..evil",
            bundleSha256: null,
            fileCount: 1,
            totalBytes: 5,
            downloadUrl: "https://canary.hermesos.cloud/downloads/redirect",
          },
        });
      }
      assert.equal(init.redirect, "manual");
      return makeResponse(302, {}, { location: "http://169.254.169.254/latest/meta-data/" });
    };
    const ioSsrf = makeIo();
    assert.equal(
      await runCli(["design", "export", JOB_ID, "--out", tmpDir, "--json"], {
        cliDir: tmpDir, stdout: ioSsrf.stdout, stderr: ioSsrf.stderr, fetchImpl: ssrfFetch, env: { HIVRA_API_KEY: FAKE_TOKEN },
      }),
      1,
    );
    const parsedSsrf = JSON.parse(ioSsrf.getOut());
    assert.equal(parsedSsrf.error.code, "invalid_download_url");
    assert.equal(parsedSsrf.error.status, 502);

    // 2. Missing value for string flag (--out --json) fails closed instead of silently skipping
    const ioMissingVal = makeIo();
    assert.equal(
      await runCli(["design", "export", JOB_ID, "--out", "--json"], {
        cliDir: tmpDir, stdout: ioMissingVal.stdout, stderr: ioMissingVal.stderr, env: { HIVRA_API_KEY: FAKE_TOKEN },
      }),
      1,
    );
    assert.equal(JSON.parse(ioMissingVal.getOut()).error.code, "validation_error");
    assert.match(JSON.parse(ioMissingVal.getOut()).error.message, /--out requires a value/);

    // 3. Repeated --constraints joins all entries instead of dropping earlier ones
    let capturedBody = null;
    const createFetch = async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return makeResponse(202, { job: sampleJob({ publicPhase: "planning" }) });
    };
    const ioConstraints = makeIo();
    assert.equal(
      await runCli(["design", "create", "My site", "--constraints", "No purple gradients", "--constraints", "Keep hero under 600px", "--json"], {
        cliDir: tmpDir, stdout: ioConstraints.stdout, stderr: ioConstraints.stderr, fetchImpl: createFetch, env: { HIVRA_API_KEY: FAKE_TOKEN },
      }),
      0,
    );
    assert.equal(capturedBody.customerConstraints, "No purple gradients\nKeep hero under 600px");

    // 4. select --watch skips concepts_ready so pre-transition polls don't exit prematurely
    let selectPolls = 0;
    const selectWatchFetch = async (url, init) => {
      if (String(url).includes("/pitches/select")) {
        return makeResponse(200, { job: sampleJob({ publicPhase: "concepts_ready", selectedPitchId: "pitch_1" }) });
      }
      selectPolls += 1;
      if (selectPolls === 1) {
        return makeResponse(200, { job: sampleJob({ publicPhase: "concepts_ready", recommendedPollAfterSeconds: 1 }) });
      }
      return makeResponse(200, { job: sampleJob({ publicPhase: "ready", phaseIndex: 4, phaseLabel: "Finalizing", exportReady: true }) });
    };
    const ioSelectWatch = makeIo();
    assert.equal(
      await runCli(["design", "select", JOB_ID, "pitch_1", "--watch", "--json"], {
        cliDir: tmpDir, stdout: ioSelectWatch.stdout, stderr: ioSelectWatch.stderr, fetchImpl: selectWatchFetch, env: { HIVRA_API_KEY: FAKE_TOKEN }, sleepImpl: async () => {},
      }),
      0,
    );
    const parsedSelectWatch = JSON.parse(ioSelectWatch.getOut());
    assert.equal(parsedSelectWatch.reachedPhase, "ready");
    assert.equal(parsedSelectWatch.polls, 2);

    // 5. Internal TypeError is NOT misclassified as network_error
    const programmingErr = normalizeDesignError(new TypeError("Cannot read properties of undefined (reading 'foo')"));
    assert.equal(programmingErr.code, "design_error");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Cold Agent-DX regressions: cleartext http:// refusal, watch failed exit 1, hvu_* redaction, video BYOK fallback, awaiting_videos/cancel output, and private redesign-url blocking", async () => {
  const tmpDir = mkdtempSyncSafe();
  let networkCalls = 0;
  const failFetch = async () => {
    networkCalls += 1;
    throw new Error("Should not hit network");
  };

  try {
    // 1. P0: Cleartext http:// to non-loopback hub fails closed locally without hitting the wire
    const ioPlainHttp = makeIo();
    const codePlainHttp = await runCli(
      ["design", "list", "--url", "http://canary.hermesos.cloud", "--json"],
      {
        cliDir: tmpDir,
        stdout: ioPlainHttp.stdout,
        stderr: ioPlainHttp.stderr,
        fetchImpl: failFetch,
        env: { HIVRA_API_KEY: FAKE_TOKEN },
      },
    );
    assert.equal(codePlainHttp, 1);
    const parsedPlainHttp = JSON.parse(ioPlainHttp.getOut());
    assert.equal(parsedPlainHttp.ok, false);
    assert.equal(parsedPlainHttp.error.code, "validation_error");
    assert.match(parsedPlainHttp.error.message, /plaintext http:\/\//i);
    assert.match(parsedPlainHttp.error.nextStep, /https:\/\/canary\.hermesos\.cloud/);
    assert.equal(networkCalls, 0);

    // Loopback http:// hubs remain allowed for local dev / self-host
    for (const localHub of ["http://127.0.0.1:3000", "http://localhost:3000", "http://[::1]:3000"]) {
      const ioLocal = makeIo();
      const codeLocal = await runCli(["design", "list", "--url", localHub, "--json"], {
        cliDir: tmpDir,
        stdout: ioLocal.stdout,
        stderr: ioLocal.stderr,
        fetchImpl: async () => makeResponse(200, { data: [], nextCursor: null, hasMore: false }),
        env: { HIVRA_API_KEY: FAKE_TOKEN },
      });
      assert.equal(codeLocal, 0);
      assert.equal(JSON.parse(ioLocal.getOut()).ok, true);
    }

    // 2. P1: watch landing on terminal `failed` exits 1 with ok: false, structured error, and preserved job + reachedPhase
    const failedJob = sampleJob({
      publicPhase: "failed",
      phaseIndex: 3,
      phaseLabel: "Building",
      errorCode: "build_failed",
      errorMessage: "Provider request failed for token hvu_secret_token_9999",
    });
    const failedFetch = async () => makeResponse(200, { job: failedJob }, { "x-request-id": "req_fail_watch" });
    const ioWatchFail = makeIo();
    const codeWatchFail = await runCli(["design", "watch", JOB_ID, "--json"], {
      cliDir: tmpDir,
      stdout: ioWatchFail.stdout,
      stderr: ioWatchFail.stderr,
      fetchImpl: failedFetch,
      env: { HIVRA_API_KEY: FAKE_TOKEN },
      sleepImpl: async () => {},
    });
    assert.equal(codeWatchFail, 1);
    const parsedWatchFail = JSON.parse(ioWatchFail.getOut());
    assert.equal(parsedWatchFail.ok, false);
    assert.equal(parsedWatchFail.reachedPhase, "failed");
    assert.equal(parsedWatchFail.job.id, JOB_ID);
    assert.equal(parsedWatchFail.error.code, "build_failed");
    assert.equal(parsedWatchFail.error.requestId, "req_fail_watch");
    assert.doesNotMatch(parsedWatchFail.error.message, /hvu_secret_token_9999/);
    assert.match(parsedWatchFail.error.message, /hvu_\[redacted\]/);

    // Help text includes Watch & exit codes + copy-paste Examples
    const ioHelp = makeIo();
    assert.equal(await runCli(["design", "help"], { stdout: ioHelp.stdout, stderr: ioHelp.stderr, env: {} }), 0);
    assert.match(ioHelp.getOut(), /Watch & exit codes:/);
    assert.match(ioHelp.getOut(), /concepts_ready/);
    assert.match(ioHelp.getOut(), /awaiting_videos/);
    assert.match(ioHelp.getOut(), /paused_quota/);
    assert.match(ioHelp.getOut(), /Examples:/);
    assert.match(ioHelp.getOut(), /--selection-mode auto --watch --json/);

    // 3. P1: standalone hvu_* redaction + video BYOK fallback hint + awaiting_videos & cancel summary clarity
    const cleanHvu = sanitizeUserMessage("Auth failed for hvu_abc12345_secret and hvk_live_xyz98765");
    assert.doesNotMatch(cleanHvu, /hvu_abc12345_secret/);
    assert.doesNotMatch(cleanHvu, /hvk_live_xyz98765/);
    assert.match(cleanHvu, /hvu_\[redacted\]/);
    assert.match(cleanHvu, /hvk_\[redacted\]/);

    const videoByok = normalizeDesignError(
      {
        status: 422,
        code: "missing_byok_key",
        message: "Missing OpenRouter key for video generation.",
        details: {
          provider: "openrouter",
          vault_url: "/dashboard/vault?provider=openrouter",
          fallback_video_source: "manual",
        },
      },
      { hubUrl: "https://canary.hermesos.cloud" },
    );
    assert.match(videoByok.nextStep, /openrouter/i);
    assert.match(videoByok.nextStep, /--video-source manual/);
    assert.equal(videoByok.actionUrl, "https://canary.hermesos.cloud/dashboard/vault?provider=openrouter");

    const awaitingJob = sampleJob({
      publicPhase: "awaiting_videos",
      videoHandoff: {
        status: "awaiting_uploads",
        uploadedCount: 1,
        totalCount: 3,
        shots: [
          { id: "shot_1", title: "Hero intro", uploaded: true, aspect: "16:9", resolution: "1080p", hasStartFrame: true, hasEndFrame: false },
          { id: "shot_2", title: "Product walkthrough", uploaded: false, aspect: "16:9", resolution: "1080p", hasStartFrame: true, hasEndFrame: true },
        ],
      },
      credits: { startAccountingState: "committed" },
    });
    const awaitingLines = formatJobSummaryLines(awaitingJob).join("\n");
    assert.match(awaitingLines, /Videos:\s+1\/3 uploaded \(awaiting_uploads\)/);
    assert.doesNotMatch(awaitingLines, /shot_1/);
    assert.match(awaitingLines, /shot_2 \[pending\]: Product walkthrough/);
    assert.match(awaitingLines, /Starts:\s+committed/);
    assert.equal(suggestedNextCommand(awaitingJob), null);

    const readyToResumeJob = sampleJob({
      publicPhase: "awaiting_videos",
      videoHandoff: { status: "ready_to_resume", uploadedCount: 2, totalCount: 2, shots: [] },
    });
    assert.equal(suggestedNextCommand(readyToResumeJob), `hivra design resume ${JOB_ID}`);

    const cancelledJob = sampleJob({
      publicPhase: "cancelled",
      credits: { startAccountingState: "released" },
    });
    assert.match(formatJobSummaryLines(cancelledJob).join("\n"), /Starts:\s+released/);

    // 4. P2: private/loopback --redesign-url fails offline before hitting hub
    for (const privateUrl of ["http://127.0.0.1:8080/internal", "http://169.254.169.254/latest/meta-data/"]) {
      const ioPrivateRedesign = makeIo();
      const codePrivateRedesign = await runCli(
        ["design", "create", "Redesign my site", "--mode", "redesign", "--redesign-url", privateUrl, "--json"],
        {
          cliDir: tmpDir,
          stdout: ioPrivateRedesign.stdout,
          stderr: ioPrivateRedesign.stderr,
          fetchImpl: failFetch,
          env: { HIVRA_API_KEY: FAKE_TOKEN },
        },
      );
      assert.equal(codePrivateRedesign, 1);
      const parsedPriv = JSON.parse(ioPrivateRedesign.getOut());
      assert.equal(parsedPriv.error.code, "invalid_redesign_url");
      assert.equal(parsedPriv.error.status, 422);
    }
    assert.equal(networkCalls, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Stage 2 regressions: ?refresh=true polling, immediate watch exit on failed/cancelled with --until, trailing-dot SSRF + download hygiene, and P2 polish", async () => {
  const tmpDir = mkdtempSyncSafe();
  try {
    // 1. P1 #1: watch and status --refresh pass ?refresh=true; plain status omits it
    const seenUrls = [];
    const statusWatchFetch = async (url) => {
      seenUrls.push(String(url));
      return makeResponse(200, { job: sampleJob({ publicPhase: "ready", phaseIndex: 4, phaseLabel: "Finalizing" }) });
    };
    const ioStatusPlain = makeIo();
    assert.equal(
      await runCli(["design", "status", JOB_ID, "--json"], {
        cliDir: tmpDir, stdout: ioStatusPlain.stdout, stderr: ioStatusPlain.stderr, fetchImpl: statusWatchFetch, env: { HIVRA_API_KEY: FAKE_TOKEN },
      }),
      0,
    );
    const ioStatusRefresh = makeIo();
    assert.equal(
      await runCli(["design", "status", JOB_ID, "--refresh", "--json"], {
        cliDir: tmpDir, stdout: ioStatusRefresh.stdout, stderr: ioStatusRefresh.stderr, fetchImpl: statusWatchFetch, env: { HIVRA_API_KEY: FAKE_TOKEN },
      }),
      0,
    );
    const ioWatchRefresh = makeIo();
    assert.equal(
      await runCli(["design", "watch", JOB_ID, "--json"], {
        cliDir: tmpDir, stdout: ioWatchRefresh.stdout, stderr: ioWatchRefresh.stderr, fetchImpl: statusWatchFetch, env: { HIVRA_API_KEY: FAKE_TOKEN }, sleepImpl: async () => {},
      }),
      0,
    );
    assert.equal(seenUrls[0].endsWith(`/api/v1/design/jobs/${JOB_ID}`), true);
    assert.equal(seenUrls[1].endsWith(`/api/v1/design/jobs/${JOB_ID}?refresh=true`), true);
    assert.equal(seenUrls[2].endsWith(`/api/v1/design/jobs/${JOB_ID}?refresh=true`), true);

    // 2. P1 #2: watch --until ready breaks immediately (polls === 1, sleeps === 0) on failed & cancelled
    let failSleeps = 0;
    const ioUntilFailed = makeIo();
    const codeUntilFailed = await runCli(["design", "watch", JOB_ID, "--until", "ready", "--json"], {
      cliDir: tmpDir,
      stdout: ioUntilFailed.stdout,
      stderr: ioUntilFailed.stderr,
      fetchImpl: async () => makeResponse(200, { job: sampleJob({ publicPhase: "failed", errorCode: "build_failed", errorMessage: "Build crashed" }) }),
      env: { HIVRA_API_KEY: FAKE_TOKEN },
      sleepImpl: async () => { failSleeps += 1; },
    });
    assert.equal(codeUntilFailed, 1);
    assert.equal(failSleeps, 0);
    const parsedUntilFailed = JSON.parse(ioUntilFailed.getOut());
    assert.equal(parsedUntilFailed.ok, false);
    assert.equal(parsedUntilFailed.polls, 1);
    assert.equal(parsedUntilFailed.reachedPhase, "failed");
    assert.equal(parsedUntilFailed.error.code, "build_failed");

    let cancelSleeps = 0;
    const ioUntilCancelled = makeIo();
    const codeUntilCancelled = await runCli(["design", "watch", JOB_ID, "--until", "ready", "--json"], {
      cliDir: tmpDir,
      stdout: ioUntilCancelled.stdout,
      stderr: ioUntilCancelled.stderr,
      fetchImpl: async () => makeResponse(200, { job: sampleJob({ publicPhase: "cancelled" }) }),
      env: { HIVRA_API_KEY: FAKE_TOKEN },
      sleepImpl: async () => { cancelSleeps += 1; },
    });
    assert.equal(codeUntilCancelled, 1);
    assert.equal(cancelSleeps, 0);
    const parsedUntilCancelled = JSON.parse(ioUntilCancelled.getOut());
    assert.equal(parsedUntilCancelled.ok, false);
    assert.equal(parsedUntilCancelled.polls, 1);
    assert.equal(parsedUntilCancelled.reachedPhase, "cancelled");
    assert.equal(parsedUntilCancelled.error.code, "job_cancelled");

    // Default watch (without --until excluding cancelled) still exits 0 on cancelled
    const ioDefaultCancelled = makeIo();
    assert.equal(
      await runCli(["design", "watch", JOB_ID, "--json"], {
        cliDir: tmpDir,
        stdout: ioDefaultCancelled.stdout,
        stderr: ioDefaultCancelled.stderr,
        fetchImpl: async () => makeResponse(200, { job: sampleJob({ publicPhase: "cancelled" }) }),
        env: { HIVRA_API_KEY: FAKE_TOKEN },
        sleepImpl: async () => {},
      }),
      0,
    );
    assert.equal(JSON.parse(ioDefaultCancelled.getOut()).ok, true);

    // 3. P1 #3: Trailing-dot FQDN SSRF blocked in both --redesign-url and downloadRelease
    let offlineNetworkCalls = 0;
    const failFetch = async () => {
      offlineNetworkCalls += 1;
      throw new Error("Should not hit network");
    };
    for (const trailingDotUrl of ["https://localhost./secret", "https://metadata.google.internal./latest/meta-data/"]) {
      const ioTrailing = makeIo();
      const codeTrailing = await runCli(
        ["design", "create", "Redesign", "--mode", "redesign", "--redesign-url", trailingDotUrl, "--json"],
        { cliDir: tmpDir, stdout: ioTrailing.stdout, stderr: ioTrailing.stderr, fetchImpl: failFetch, env: { HIVRA_API_KEY: FAKE_TOKEN } },
      );
      assert.equal(codeTrailing, 1);
      assert.equal(JSON.parse(ioTrailing.getOut()).error.code, "invalid_redesign_url");
    }
    assert.equal(offlineNetworkCalls, 0);

    const client = new DesignClient({ hubUrl: "https://canary.hermesos.cloud", token: FAKE_TOKEN, fetchImpl: failFetch });
    for (const badDownloadUrl of ["https://localhost./secret.zip", "https://metadata.google.internal./latest/meta-data/"]) {
      await assert.rejects(
        () => client.downloadRelease(badDownloadUrl, path.join(tmpDir, "out.zip")),
        (err) => err?.code === "invalid_download_url" && err?.status === 502,
      );
    }

    // 3b. Malformed Location header returns invalid_download_url (502) and cancels 3xx body
    let bodyCancelled = false;
    const badRedirectClient = new DesignClient({
      hubUrl: "https://canary.hermesos.cloud",
      token: FAKE_TOKEN,
      fetchImpl: async () => ({
        ok: false,
        status: 302,
        headers: { get: (k) => (k.toLowerCase() === "location" ? "http://[::1" : null) },
        body: { cancel: async () => { bodyCancelled = true; } },
      }),
    });
    await assert.rejects(
      () => badRedirectClient.downloadRelease("https://canary.hermesos.cloud/bundle.zip", path.join(tmpDir, "out.zip")),
      (err) => err?.code === "invalid_download_url" && err?.status === 502,
    );
    assert.equal(bodyCancelled, true);

    // 3c. Malformed non-empty expectedSha256 fails closed with checksum_mismatch (502)
    await assert.rejects(
      () => client.downloadRelease("https://canary.hermesos.cloud/bundle.zip", path.join(tmpDir, "out.zip"), { expectedSha256: "not-a-sha256" }),
      (err) => err?.code === "checksum_mismatch" && err?.status === 502,
    );

    // 3d. Oversized download fails closed with download_too_large (502)
    const oversizedClient = new DesignClient({
      hubUrl: "https://canary.hermesos.cloud",
      token: FAKE_TOKEN,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === "content-length" ? "2048" : null) },
        body: { cancel: async () => {} },
        arrayBuffer: async () => Buffer.alloc(2048),
      }),
    });
    await assert.rejects(
      () => oversizedClient.downloadRelease("https://canary.hermesos.cloud/bundle.zip", path.join(tmpDir, "out.zip"), { maxBytes: 1024 }),
      (err) => err?.code === "download_too_large" && err?.status === 502,
    );

    // 4. P2 #1: Preserve server retryable: false on 409 not_ready / invalid_state_transition
    const ioRetryableFalse = makeIo();
    assert.equal(
      await runCli(["design", "export", JOB_ID, "--json"], {
        cliDir: tmpDir,
        stdout: ioRetryableFalse.stdout,
        stderr: ioRetryableFalse.stderr,
        fetchImpl: async () => makeResponse(409, { error: { code: "not_ready", message: "Job is still building.", retryable: false } }),
        env: { HIVRA_API_KEY: FAKE_TOKEN },
      }),
      1,
    );
    const parsedRetryable = JSON.parse(ioRetryableFalse.getOut());
    assert.equal(parsedRetryable.error.code, "not_ready");
    assert.equal(parsedRetryable.error.retryable, false);

    // 5. P2 #2: exportRelease preserves original 404 when POST /export returns 403 insufficient_scope
    const ioExport404 = makeIo();
    assert.equal(
      await runCli(["design", "export", JOB_ID, "--json"], {
        cliDir: tmpDir,
        stdout: ioExport404.stdout,
        stderr: ioExport404.stderr,
        fetchImpl: async (_url, init) => {
          if (init?.method === "POST") {
            return makeResponse(403, { error: { code: "insufficient_scope", message: "Missing design:write scope." } });
          }
          return makeResponse(404, { error: { code: "not_found", message: "Design job not found." } });
        },
        env: { HIVRA_API_KEY: FAKE_TOKEN },
      }),
      1,
    );
    const parsedExport404 = JSON.parse(ioExport404.getOut());
    assert.equal(parsedExport404.error.code, "not_found");
    assert.equal(parsedExport404.error.status, 404);

    // 6. P2 #3: sanitizeUserMessage preserves mid-URL paths while redacting standalone local paths
    assert.equal(
      sanitizeUserMessage("See https://example.com/home/pricing for details"),
      "See https://example.com/home/pricing for details",
    );
    assert.equal(
      sanitizeUserMessage("Failed reading /home/example/secret.txt and path=/var/log/app.log"),
      "Failed reading [local-path] and path=[local-path]",
    );

    // 7. P2 #4: --brief-file rejects directories and files > 64 KiB
    const ioDirBrief = makeIo();
    assert.equal(
      await runCli(["design", "create", "--brief-file", tmpDir, "--json"], {
        cliDir: tmpDir, stdout: ioDirBrief.stdout, stderr: ioDirBrief.stderr, fetchImpl: failFetch, env: { HIVRA_API_KEY: FAKE_TOKEN },
      }),
      1,
    );
    assert.equal(JSON.parse(ioDirBrief.getOut()).error.code, "validation_error");
    assert.match(JSON.parse(ioDirBrief.getOut()).error.message, /regular file/i);

    const bigBriefPath = path.join(tmpDir, "big-brief.txt");
    fs.writeFileSync(bigBriefPath, "a".repeat(70 * 1024));
    const ioBigBrief = makeIo();
    assert.equal(
      await runCli(["design", "create", "--brief-file", bigBriefPath, "--json"], {
        cliDir: tmpDir, stdout: ioBigBrief.stdout, stderr: ioBigBrief.stderr, fetchImpl: failFetch, env: { HIVRA_API_KEY: FAKE_TOKEN },
      }),
      1,
    );
    assert.equal(JSON.parse(ioBigBrief.getOut()).error.code, "validation_error");
    assert.match(JSON.parse(ioBigBrief.getOut()).error.message, /maximum supported size/i);

    // 8. SSRF parity with egress-proxy.mjs: Teredo, 6to4, NAT64, multicast, and reserved IPv4 blocked on --redesign-url
    const blockedRedesignUrls = [
      "https://[2001:0000::1]/",
      "https://[2002:7f00:1::1]/",
      "https://[64:ff9b::169.254.169.254]/",
      "https://[ff02::1]/",
      "https://198.18.0.1/",
      "https://224.0.0.1/",
    ];
    for (const badUrl of blockedRedesignUrls) {
      const ioBlocked = makeIo();
      assert.equal(
        await runCli(["design", "create", "Redesign test", "--mode", "redesign", "--redesign-url", badUrl, "--json"], {
          cliDir: tmpDir, stdout: ioBlocked.stdout, stderr: ioBlocked.stderr, fetchImpl: failFetch, env: { HIVRA_API_KEY: FAKE_TOKEN },
        }),
        1,
        `Expected --redesign-url ${badUrl} to be rejected`,
      );
      assert.equal(JSON.parse(ioBlocked.getOut()).error.code, "invalid_redesign_url");
    }

    // 9. Cross-hub token isolation: saved cli.json token must NOT leak when --url or HIVRA_HUB_URL overrides the hub origin
    const crossHubCliDir = path.join(tmpDir, "cross-hub-cli");
    fs.mkdirSync(crossHubCliDir, { recursive: true });
    saveCliConfig({ url: "https://hivra.cloud", token: FAKE_TOKEN }, crossHubCliDir);
    let fetchCalled = false;
    const spyFetch = async () => {
      fetchCalled = true;
      return makeResponse(200, { jobs: [] });
    };
    const ioCrossUrl = makeIo();
    assert.equal(
      await runCli(["design", "list", "--url", "https://other-hub.example", "--json"], {
        cliDir: crossHubCliDir, stdout: ioCrossUrl.stdout, stderr: ioCrossUrl.stderr, fetchImpl: spyFetch, env: {},
      }),
      1,
    );
    assert.equal(fetchCalled, false, "saved token must never be sent to an overridden --url hub");
    assert.equal(JSON.parse(ioCrossUrl.getOut()).error.code, "missing_auth");

    const ioCrossEnv = makeIo();
    assert.equal(
      await runCli(["design", "list", "--json"], {
        cliDir: crossHubCliDir,
        stdout: ioCrossEnv.stdout,
        stderr: ioCrossEnv.stderr,
        fetchImpl: spyFetch,
        env: { HIVRA_HUB_URL: "https://canary.hermesos.cloud" },
      }),
      1,
    );
    assert.equal(fetchCalled, false, "saved token must never be sent to an overridden HIVRA_HUB_URL hub");
    assert.equal(JSON.parse(ioCrossEnv.getOut()).error.code, "missing_auth");

    // Same-origin override still uses saved cli.json token
    const ioSameOrigin = makeIo();
    assert.equal(
      await runCli(["design", "list", "--url", "https://hivra.cloud/", "--json"], {
        cliDir: crossHubCliDir, stdout: ioSameOrigin.stdout, stderr: ioSameOrigin.stderr, fetchImpl: spyFetch, env: {},
      }),
      0,
    );
    assert.equal(fetchCalled, true, "same-origin hub should still use saved cli.json token");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
