/** @jest-environment node */

import {
  COLD_STATE_MANIFEST_VERSION,
  COMMON_TIER2_EPHEMERAL_EXCLUDES,
  DEFAULT_FULL_DISK_BYTES,
  DEFAULT_INTERACTIVE_WAKE_BUDGET_MS,
  DEFAULT_TIER0_SOFT_CAP_BYTES,
  estimateColdWakePlan,
  partitionWorkspaceEntries,
  resolveRuntimeStateProfile,
  RUNTIME_STATE_PROFILES,
  validateColdStateManifest,
  type BuiltinRuntimeId,
  type ColdStateManifest,
  type WorkspaceEntry,
} from "../cold-state-pack";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const HASH_D = "d".repeat(64);

const HOUR_MS = 60 * 60 * 1000;
const BASE_TIME_MS = Date.UTC(2026, 10, 30, 12, 0, 0);

function makeValidManifest(overrides: Partial<ColdStateManifest> = {}): ColdStateManifest {
  const profile = RUNTIME_STATE_PROFILES.hermes;
  return {
    schemaVersion: COLD_STATE_MANIFEST_VERSION,
    agentId: "agent-hermes-1",
    runtimeId: profile.runtimeId,
    generationId: "gen-0001",
    createdAt: "2026-11-30T12:00:00.000Z",
    fencingEpoch: 5,
    baseLayer: profile.baseLayer,
    tier0: {
      archiveSha256: HASH_A,
      totalUncompressedBytes: 12_000,
      totalCompressedBytes: 3_000,
      entries: [
        {
          path: ".hermes/config.yaml",
          kind: "file",
          sizeBytes: 4_000,
          compressedBytes: 1_000,
          sha256: HASH_B,
        },
        {
          path: ".hermes/state.db",
          kind: "file",
          sizeBytes: 8_000,
          compressedBytes: 2_000,
          sha256: HASH_C,
        },
      ],
    },
    tier1: {
      archiveSha256: HASH_D,
      totalUncompressedBytes: 400_000,
      totalCompressedBytes: 100_000,
      entries: [
        {
          path: "webui-workspace/report.pdf",
          kind: "file",
          sizeBytes: 400_000,
          compressedBytes: 100_000,
          sha256: HASH_B,
        },
      ],
    },
    ...overrides,
  };
}

describe("RUNTIME_STATE_PROFILES and resolveRuntimeStateProfile", () => {
  const builtinIds: BuiltinRuntimeId[] = [
    "hermes",
    "claude-code",
    "codex",
    "openclaw",
    "agent-zero",
    "catalog-app",
  ];

  test.each(builtinIds)("registers a complete immutable profile for %s", (runtimeId) => {
    const profile = RUNTIME_STATE_PROFILES[runtimeId];
    expect(profile.runtimeId).toBe(runtimeId);
    expect(profile.baseLayer.runtimeId).toBe(runtimeId);
    expect(profile.baseLayer.versionPin.length).toBeGreaterThan(0);
    expect(profile.baseLayer.staysOnHost).toBe(true);
    expect(profile.tier0SoftCapBytes).toBe(DEFAULT_TIER0_SOFT_CAP_BYTES);
    expect(profile.tier0StartupPaths.length).toBeGreaterThan(0);
    expect(profile.tier1BackgroundPaths.length).toBeGreaterThan(0);
    for (const common of COMMON_TIER2_EPHEMERAL_EXCLUDES) {
      expect(profile.tier2EphemeralExcludes).toContain(common);
    }
  });

  test("resolves arbitrary Universal Catalog app IDs onto catalog-app defaults with pinned baseLayer", () => {
    const profile = resolveRuntimeStateProfile("open-webui");
    expect(profile.runtimeId).toBe("open-webui");
    expect(profile.baseLayer).toEqual({
      runtimeId: "open-webui",
      versionPin: "hivra-runtime/catalog-app/open-webui:v1",
      staysOnHost: true,
    });
    expect(profile.tier0StartupPaths).toEqual(RUNTIME_STATE_PROFILES["catalog-app"].tier0StartupPaths);
    expect(profile.tier0SoftCapBytes).toBe(DEFAULT_TIER0_SOFT_CAP_BYTES);
  });

  test("supports custom versionPin and tier0SoftCapBytes overrides", () => {
    const profile = resolveRuntimeStateProfile("n8n", {
      versionPin: "ghcr.io/n8nio/n8n@sha256:1234",
      tier0SoftCapBytes: 25 * 1024 * 1024,
    });
    expect(profile.baseLayer.versionPin).toBe("ghcr.io/n8nio/n8n@sha256:1234");
    expect(profile.baseLayer.staysOnHost).toBe(true);
    expect(profile.tier0SoftCapBytes).toBe(25 * 1024 * 1024);
  });

  test("falls back to catalog-app when runtimeId is empty or nullish", () => {
    expect(resolveRuntimeStateProfile(null)).toBe(RUNTIME_STATE_PROFILES["catalog-app"]);
    expect(resolveRuntimeStateProfile("   ")).toBe(RUNTIME_STATE_PROFILES["catalog-app"]);
  });
});

describe("partitionWorkspaceEntries — runtime classification", () => {
  test("classifies Hermes startup state, background workspace, and ephemeral caches", () => {
    const plan = partitionWorkspaceEntries(RUNTIME_STATE_PROFILES.hermes, [
      { path: ".hermes/config.yaml", sizeBytes: 4_000, compressedBytes: 1_200 },
      { path: ".hermes/state.db", sizeBytes: 2_000_000, compressedBytes: 500_000 },
      { path: "webui-state/memory/facts.json", sizeBytes: 40_000, compressedBytes: 10_000 },
      { path: ".hivra/envelope.json", sizeBytes: 2_000, compressedBytes: 800 },
      { path: "webui-workspace/research/deck.pptx", sizeBytes: 20_000_000, compressedBytes: 15_000_000 },
      { path: "workspace/app/node_modules/react/index.js", sizeBytes: 120_000, compressedBytes: 40_000 },
      { path: ".cache/uv/archive.tar", sizeBytes: 50_000_000, compressedBytes: 25_000_000 },
    ]);

    expect(plan.rejected).toHaveLength(0);
    expect(plan.tier0.map((e) => e.path)).toEqual([
      ".hivra/envelope.json",
      ".hermes/config.yaml",
      "webui-state/memory/facts.json",
      ".hermes/state.db",
    ]);
    expect(plan.tier1.map((e) => e.path)).toEqual(["webui-workspace/research/deck.pptx"]);
    expect(plan.excluded.map((e) => e.path)).toEqual([
      ".cache/uv/archive.tar",
      "workspace/app/node_modules/react/index.js",
    ]);
    expect(plan.stats.excludedUncompressedBytes).toBe(50_120_000);
    expect(plan.stats.excludedCompressedBytes).toBe(25_040_000);
  });

  test("supports wildcard Tier-0 startup rules for Claude Code", () => {
    const plan = partitionWorkspaceEntries(RUNTIME_STATE_PROFILES["claude-code"], [
      { path: ".claude/settings.json", sizeBytes: 2_000, compressedBytes: 600 },
      { path: ".claude/projects/my-repo/sessions-index.json", sizeBytes: 16_000, compressedBytes: 4_000 },
      { path: ".claude/projects/my-repo/session-001.jsonl", sizeBytes: 8_000_000, compressedBytes: 2_000_000 },
      { path: ".claude/debug/trace.log", sizeBytes: 5_000_000, compressedBytes: 1_000_000 },
    ]);

    expect(plan.tier0.map((e) => e.path)).toEqual([
      ".claude/settings.json",
      ".claude/projects/my-repo/sessions-index.json",
    ]);
    expect(plan.tier1.map((e) => e.path)).toEqual([
      ".claude/projects/my-repo/session-001.jsonl",
    ]);
    expect(plan.excluded.map((e) => e.path)).toEqual([".claude/debug/trace.log"]);
  });

  test("classifies Codex, OpenClaw, Agent Zero, and Universal Catalog apps cleanly", () => {
    const codexPlan = partitionWorkspaceEntries(RUNTIME_STATE_PROFILES.codex, [
      { path: ".codex/config.toml", sizeBytes: 1_000, compressedBytes: 400 },
      { path: ".agents/skills/cdp/SKILL.md", sizeBytes: 4_000, compressedBytes: 1_200 },
      { path: ".codex/sessions/2026-11-30.jsonl", sizeBytes: 6_000_000, compressedBytes: 1_500_000 },
      { path: "workspace/rust-app/target/debug/bin", sizeBytes: 100_000_000, compressedBytes: 30_000_000 },
    ]);
    expect(codexPlan.tier0.map((e) => e.path)).toEqual([
      ".codex/config.toml",
      ".agents/skills/cdp/SKILL.md",
    ]);
    expect(codexPlan.tier1.map((e) => e.path)).toEqual([".codex/sessions/2026-11-30.jsonl"]);
    expect(codexPlan.excluded.map((e) => e.path)).toEqual(["workspace/rust-app/target/debug/bin"]);

    const openclawPlan = partitionWorkspaceEntries(RUNTIME_STATE_PROFILES.openclaw, [
      { path: ".openclaw/openclaw.json", sizeBytes: 2_000, compressedBytes: 700 },
      { path: ".openclaw/cron/jobs-state.json", sizeBytes: 4_000, compressedBytes: 1_000 },
      { path: ".openclaw/media/voice-note.ogg", sizeBytes: 3_000_000, compressedBytes: 2_800_000 },
    ]);
    expect(openclawPlan.tier0.map((e) => e.path)).toEqual([
      ".openclaw/openclaw.json",
      ".openclaw/cron/jobs-state.json",
    ]);
    expect(openclawPlan.tier1.map((e) => e.path)).toEqual([".openclaw/media/voice-note.ogg"]);

    const a0Plan = partitionWorkspaceEntries(RUNTIME_STATE_PROFILES["agent-zero"], [
      { path: "usr/settings.json", sizeBytes: 3_000, compressedBytes: 900 },
      { path: "usr/scheduler/tasks.json", sizeBytes: 1_500, compressedBytes: 500 },
      { path: "usr/chats/chat-1/history.json", sizeBytes: 900_000, compressedBytes: 200_000 },
      { path: "usr/tmp/scratch.bin", sizeBytes: 90_000_000, compressedBytes: 45_000_000 },
    ]);
    expect(a0Plan.tier0.map((e) => e.path)).toEqual([
      "usr/scheduler/tasks.json",
      "usr/settings.json",
    ]);
    expect(a0Plan.tier1.map((e) => e.path)).toEqual(["usr/chats/chat-1/history.json"]);
    expect(a0Plan.excluded.map((e) => e.path)).toEqual(["usr/tmp/scratch.bin"]);

    const catalogPlan = partitionWorkspaceEntries(resolveRuntimeStateProfile("n8n"), [
      { path: "data/state.db", sizeBytes: 4_000_000, compressedBytes: 1_000_000 },
      { path: "uploads/archive.zip", sizeBytes: 50_000_000, compressedBytes: 48_000_000 },
      { path: "workspace/.venv/lib/python3.12/site.py", sizeBytes: 100_000, compressedBytes: 25_000 },
    ]);
    expect(catalogPlan.tier0.map((e) => e.path)).toEqual(["data/state.db"]);
    expect(catalogPlan.tier1.map((e) => e.path)).toEqual(["uploads/archive.zip"]);
    expect(catalogPlan.excluded.map((e) => e.path)).toEqual([
      "workspace/.venv/lib/python3.12/site.py",
    ]);
  });
});

describe("partitionWorkspaceEntries — security invariants", () => {
  test("rejects absolute paths, path traversal, null bytes, backslashes, symlinks, hardlinks, devices, FIFOs, and duplicates", () => {
    const unsafeEntries: WorkspaceEntry[] = [
      { path: "/etc/passwd", sizeBytes: 100 },
      { path: "C:/Windows/win.ini", sizeBytes: 100 },
      { path: "../host-secret.key", sizeBytes: 100 },
      { path: "workspace/../../etc/shadow", sizeBytes: 100 },
      // Safety check must run BEFORE Tier-2 excludes so traversal inside node_modules is rejected, not silently excluded.
      { path: "node_modules/../../etc/hosts", sizeBytes: 100 },
      { path: ".hermes/config\0.yaml", sizeBytes: 100 },
      { path: ".hermes/config\n.yaml", sizeBytes: 100 },
      { path: ".hermes\\config.yaml", sizeBytes: 100 },
      { path: "./.hermes/config.yaml", sizeBytes: 100 },
      { path: ".hermes//config.yaml", sizeBytes: 100 },
      { path: "workspace/escape-link", kind: "symlink", linkTarget: "../../etc/passwd", sizeBytes: 0 },
      { path: "workspace/abs-link", kind: "symlink", linkTarget: "/etc/passwd", sizeBytes: 0 },
      { path: "workspace/internal-link", kind: "symlink", linkTarget: "notes.md", sizeBytes: 0 },
      { path: "workspace/escape-hardlink", kind: "hardlink", linkTarget: "../outside", sizeBytes: 0 },
      { path: "workspace/internal-hardlink", kind: "hardlink", linkTarget: "notes.md", sizeBytes: 0 },
      { path: "dev/sda", kind: "block-device", sizeBytes: 0 },
      { path: "dev/null", kind: "char-device", sizeBytes: 0 },
      { path: "run/pipe", kind: "fifo", sizeBytes: 0 },
      { path: "run/app.sock", kind: "socket", sizeBytes: 0 },
      { path: "workspace/bad-size.txt", sizeBytes: -5 },
      // Valid entry followed by duplicate path:
      { path: ".hermes/config.yaml", sizeBytes: 1_000, compressedBytes: 300 },
      { path: ".hermes/config.yaml", sizeBytes: 2_000, compressedBytes: 600 },
    ];

    const plan = partitionWorkspaceEntries(RUNTIME_STATE_PROFILES.hermes, unsafeEntries);

    expect(plan.tier0.map((e) => e.path)).toEqual([".hermes/config.yaml"]);
    expect(plan.tier1).toHaveLength(0);
    expect(plan.excluded).toHaveLength(0);
    expect(plan.rejected).toHaveLength(unsafeEntries.length - 1);

    const reasonsByPath = new Map(plan.rejected.map((r) => [r.entry.path, r.reason]));
    expect(reasonsByPath.get("/etc/passwd")).toBe("absolute-path");
    expect(reasonsByPath.get("C:/Windows/win.ini")).toBe("absolute-path");
    expect(reasonsByPath.get("../host-secret.key")).toBe("path-traversal");
    expect(reasonsByPath.get("workspace/../../etc/shadow")).toBe("path-traversal");
    expect(reasonsByPath.get("node_modules/../../etc/hosts")).toBe("path-traversal");
    expect(reasonsByPath.get(".hermes/config\0.yaml")).toBe("null-byte");
    expect(reasonsByPath.get(".hermes/config\n.yaml")).toBe("control-char");
    expect(reasonsByPath.get(".hermes\\config.yaml")).toBe("backslash");
    expect(reasonsByPath.get("./.hermes/config.yaml")).toBe("non-canonical-segment");
    expect(reasonsByPath.get(".hermes//config.yaml")).toBe("non-canonical-segment");
    expect(reasonsByPath.get("workspace/escape-link")).toBe("escaping-symlink");
    expect(reasonsByPath.get("workspace/abs-link")).toBe("escaping-symlink");
    expect(reasonsByPath.get("workspace/internal-link")).toBe("symlink-not-allowed");
    expect(reasonsByPath.get("workspace/escape-hardlink")).toBe("escaping-hardlink");
    expect(reasonsByPath.get("workspace/internal-hardlink")).toBe("hardlink-not-allowed");
    expect(reasonsByPath.get("dev/sda")).toBe("forbidden-entry-kind");
    expect(reasonsByPath.get("dev/null")).toBe("forbidden-entry-kind");
    expect(reasonsByPath.get("run/pipe")).toBe("forbidden-entry-kind");
    expect(reasonsByPath.get("run/app.sock")).toBe("forbidden-entry-kind");
    expect(reasonsByPath.get("workspace/bad-size.txt")).toBe("invalid-size");
    expect(reasonsByPath.get(".hermes/config.yaml")).toBe("duplicate-path");
  });

  test("still rejects escaping symlinks even when allowInternalLinks is enabled", () => {
    const plan = partitionWorkspaceEntries(
      RUNTIME_STATE_PROFILES.hermes,
      [
        { path: "workspace/a/safe-link", kind: "symlink", linkTarget: "../b/file.txt", sizeBytes: 0 },
        { path: "workspace/a/escape-link", kind: "symlink", linkTarget: "../../../etc/passwd", sizeBytes: 0 },
      ],
      { allowInternalLinks: true },
    );

    expect(plan.tier1.map((e) => e.path)).toEqual(["workspace/a/safe-link"]);
    expect(plan.rejected).toHaveLength(1);
    expect(plan.rejected[0].reason).toBe("escaping-symlink");
  });
});

describe("partitionWorkspaceEntries — Tier-0 soft-cap overflow and Tier-1 priority ordering", () => {
  test("overflows oversized Tier-0 entries to the front of Tier-1 while keeping small startup files in Tier-0", () => {
    const cap = 10 * 1024 * 1024; // 10 MiB
    const plan = partitionWorkspaceEntries(
      RUNTIME_STATE_PROFILES.hermes,
      [
        { path: ".hermes/config.yaml", sizeBytes: 4_000, compressedBytes: 1_000, mtimeMs: BASE_TIME_MS - 10 * HOUR_MS },
        { path: ".hermes/state.db", sizeBytes: 20_000_000, compressedBytes: 6 * 1024 * 1024, mtimeMs: BASE_TIME_MS - 10 * HOUR_MS },
        { path: "webui-state/memory/huge-embeddings.bin", sizeBytes: 40_000_000, compressedBytes: 8 * 1024 * 1024, mtimeMs: BASE_TIME_MS - 10 * HOUR_MS },
        { path: "workspace/recent-large.bin", sizeBytes: 5_000_000, compressedBytes: 2_000_000, mtimeMs: BASE_TIME_MS },
        { path: "workspace/recent-small.txt", sizeBytes: 4_000, compressedBytes: 1_000, mtimeMs: BASE_TIME_MS - 5 * 60_000 },
        { path: "workspace/old-tiny.txt", sizeBytes: 500, compressedBytes: 200, mtimeMs: BASE_TIME_MS - 48 * HOUR_MS },
      ],
      { tier0SoftCapBytes: cap },
    );

    // Smallest Tier-0 entries fit under 10 MiB; the 8 MiB file overflows to Tier-1.
    expect(plan.tier0.map((e) => e.path)).toEqual([
      ".hermes/config.yaml",
      ".hermes/state.db",
    ]);
    expect(plan.stats.tier0OverSoftCap).toBe(false);
    expect(plan.stats.tier0OverflowCount).toBe(1);
    expect(plan.stats.tier0OverflowCompressedBytes).toBe(8 * 1024 * 1024);

    // Tier-1 order:
    // 1. Overflowed Tier-0 file first
    // 2. Recent bucket (smallest-first within the same hour)
    // 3. Older bucket last
    expect(plan.tier1.map((e) => e.path)).toEqual([
      "webui-state/memory/huge-embeddings.bin",
      "workspace/recent-small.txt",
      "workspace/recent-large.bin",
      "workspace/old-tiny.txt",
    ]);
    expect(plan.tier1[0].overflowedFromTier0).toBe(true);
  });

  test("keeps pinned Tier-0 entries unless strictSoftCap is set and flags tier0OverSoftCap", () => {
    const cap = 1_000;
    const entries: WorkspaceEntry[] = [
      { path: ".hermes/state.db", sizeBytes: 10_000, compressedBytes: 2_500, pinned: true },
      { path: ".hermes/config.yaml", sizeBytes: 2_000, compressedBytes: 500 },
    ];

    const softPlan = partitionWorkspaceEntries(RUNTIME_STATE_PROFILES.hermes, entries, {
      tier0SoftCapBytes: cap,
    });
    expect(softPlan.tier0.map((e) => e.path)).toEqual([".hermes/state.db"]);
    expect(softPlan.stats.tier0OverSoftCap).toBe(true);
    expect(softPlan.tier1.map((e) => e.path)).toEqual([".hermes/config.yaml"]);

    const strictPlan = partitionWorkspaceEntries(RUNTIME_STATE_PROFILES.hermes, entries, {
      tier0SoftCapBytes: cap,
      strictSoftCap: true,
    });
    expect(strictPlan.tier0.map((e) => e.path)).toEqual([".hermes/config.yaml"]);
    expect(strictPlan.stats.tier0OverSoftCap).toBe(false);
    expect(strictPlan.tier1.map((e) => e.path)).toEqual([".hermes/state.db"]);
  });

  test("quantifies ephemeral exclude savings across common dev/browser/package caches", () => {
    const plan = partitionWorkspaceEntries(RUNTIME_STATE_PROFILES["claude-code"], [
      { path: ".claude/settings.json", sizeBytes: 4_000, compressedBytes: 1_000 },
      { path: "workspace/app/node_modules/pkg/bundle.js", sizeBytes: 250_000_000 },
      { path: "workspace/app/.next/cache/webpack/0.pack", sizeBytes: 180_000_000 },
      { path: "workspace/py/.venv/lib/torch.so", sizeBytes: 600_000_000 },
      { path: "workspace/py/__pycache__/main.cpython-312.pyc", sizeBytes: 200_000 },
      { path: ".config/chromium/Default/Cache/data_1", sizeBytes: 120_000_000 },
      { path: "var/cache/apt/archives/pkg.deb", sizeBytes: 50_000_000 },
    ]);

    expect(plan.tier0).toHaveLength(1);
    expect(plan.tier1).toHaveLength(0);
    expect(plan.excluded).toHaveLength(6);
    expect(plan.stats.excludedUncompressedBytes).toBe(1_200_200_000);
    expect(plan.stats.excludedCompressedBytes).toBeGreaterThan(250_000_000);
  });
});

describe("validateColdStateManifest", () => {
  test("accepts a valid manifest with matching base layer, SHA-256 digests, and current epoch", () => {
    const manifest = makeValidManifest({ fencingEpoch: 5 });
    const result = validateColdStateManifest(manifest, 5, {
      profile: RUNTIME_STATE_PROFILES.hermes,
    });
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test("rejects stale fencing epochs and replays", () => {
    const stale = makeValidManifest({ fencingEpoch: 4 });
    const staleResult = validateColdStateManifest(stale, 5);
    expect(staleResult.valid).toBe(false);
    expect(staleResult.errors.map((e) => e.code)).toContain("stale-fencing-epoch");

    const replay = makeValidManifest({ fencingEpoch: 5 });
    const replayResult = validateColdStateManifest(replay, 5, { requireStrictAdvance: true });
    expect(replayResult.valid).toBe(false);
    expect(replayResult.errors.map((e) => e.code)).toContain("stale-fencing-epoch");

    const zeroEpoch = makeValidManifest({ fencingEpoch: 0 });
    const zeroResult = validateColdStateManifest(zeroEpoch, 0);
    expect(zeroResult.valid).toBe(false);
    expect(zeroResult.errors.map((e) => e.code)).toContain("invalid-fencing-epoch");
  });

  test("rejects base-layer pin mismatch or staysOnHost !== true", () => {
    const wrongPin = makeValidManifest({
      baseLayer: {
        runtimeId: "hermes",
        versionPin: "hivra-runtime/hermes:v999-drifted",
        staysOnHost: true,
      },
    });
    const mismatchResult = validateColdStateManifest(wrongPin, 5, {
      profile: RUNTIME_STATE_PROFILES.hermes,
    });
    expect(mismatchResult.valid).toBe(false);
    expect(mismatchResult.errors.map((e) => e.code)).toContain("base-layer-mismatch");

    const packedBase = makeValidManifest({
      baseLayer: {
        runtimeId: "hermes",
        versionPin: "hivra-runtime/hermes:v1",
        staysOnHost: false as unknown as true,
      },
    });
    const packedResult = validateColdStateManifest(packedBase, 5);
    expect(packedResult.valid).toBe(false);
    expect(packedResult.errors.map((e) => e.code)).toContain("invalid-base-layer");
  });

  test("rejects invalid SHA-256 digests, unsafe paths in Tier-0/Tier-1, cross-tier duplicates, and tampered byte totals", () => {
    const badManifest = makeValidManifest({
      tier0: {
        archiveSha256: "NOT-A-VALID-SHA256",
        totalUncompressedBytes: 999_999, // tampered total
        totalCompressedBytes: 1_000,
        entries: [
          {
            path: "../escape.yaml",
            kind: "file",
            sizeBytes: 4_000,
            compressedBytes: 1_000,
            sha256: "short",
          },
          {
            path: ".hermes/config.yaml",
            kind: "file",
            sizeBytes: 4_000,
            compressedBytes: 1_000,
            sha256: HASH_B,
          },
        ],
      },
      tier1: {
        archiveSha256: HASH_D,
        totalUncompressedBytes: 4_000,
        totalCompressedBytes: 1_000,
        entries: [
          // Duplicate of Tier-0 path + forbidden kind
          {
            path: ".hermes/config.yaml",
            kind: "file",
            sizeBytes: 4_000,
            compressedBytes: 1_000,
            sha256: HASH_B,
          },
          {
            path: "workspace/dev-node",
            kind: "block-device" as unknown as "file",
            sizeBytes: 0,
            compressedBytes: 0,
            sha256: HASH_C,
          },
        ],
      },
    });

    const result = validateColdStateManifest(badManifest, 5);
    expect(result.valid).toBe(false);
    const codes = new Set(result.errors.map((e) => e.code));
    expect(codes.has("invalid-sha256")).toBe(true);
    expect(codes.has("unsafe-path")).toBe(true);
    expect(codes.has("duplicate-path")).toBe(true);
    expect(codes.has("byte-total-mismatch")).toBe(true);
  });
});

describe("estimateColdWakePlan", () => {
  test("matches HIVR-39 calibration: 71 MB compressed Tier-0 pack wakes in ~4.6 s vs ~170 s full disk", () => {
    const estimate = estimateColdWakePlan({
      tier0CompressedBytes: 71_000_000,
      tier1CompressedBytes: 186_000_000,
      excludedUncompressedBytes: 1_500_000_000,
      excludedCompressedBytes: 400_000_000,
    });

    // 71 MB -> ~4.59 s (within 4.4s - 4.8s around 4.6s target)
    expect(estimate.tier0EstimatedMs).toBeGreaterThanOrEqual(4_400);
    expect(estimate.tier0EstimatedMs).toBeLessThanOrEqual(4_800);
    expect(estimate.tier0TransferMs).toBe(710);
    expect(estimate.exceedsInteractiveBudget).toBe(false);
    expect(estimate.wakeStatus).toBe("waking-fast");
    expect(estimate.interactiveBudgetMs).toBe(DEFAULT_INTERACTIVE_WAKE_BUDGET_MS);

    // Full 8.36 GiB disk restore takes minutes (> 150 s), giving > 30x speedup
    expect(estimate.fullDiskRestoreMs).toBeGreaterThan(150_000);
    expect(estimate.speedupVsFullDisk).toBeGreaterThan(30);
    expect(estimate.tier1BackgroundHydrateMs).toBeGreaterThan(0);
    expect(estimate.totalFullHydrateMs).toBe(
      estimate.tier0EstimatedMs + estimate.tier1BackgroundHydrateMs,
    );
    expect(estimate.ephemeralSavedUncompressedBytes).toBe(1_500_000_000);
  });

  test("flags when Tier-0 exceeds the interactive wake budget so UI shows honest waking-slow status", () => {
    const estimate = estimateColdWakePlan({
      tier0CompressedBytes: 200_000_000, // 200 MB -> ~12.5 s > 10 s budget
      tier1CompressedBytes: 500_000_000,
    });

    expect(estimate.tier0EstimatedMs).toBeGreaterThan(DEFAULT_INTERACTIVE_WAKE_BUDGET_MS);
    expect(estimate.exceedsInteractiveBudget).toBe(true);
    expect(estimate.wakeStatus).toBe("waking-slow");
    expect(estimate.statusMessage).toContain("startup state is larger");
  });

  test("accepts both WorkspacePartitionPlan and ColdStateManifest directly", () => {
    const partition = partitionWorkspaceEntries(RUNTIME_STATE_PROFILES.hermes, [
      { path: ".hermes/config.yaml", sizeBytes: 4_000, compressedBytes: 1_000 },
      { path: ".hermes/state.db", sizeBytes: 100_000_000, compressedBytes: 24_000_000 },
      { path: "webui-workspace/video.mp4", sizeBytes: 80_000_000, compressedBytes: 75_000_000 },
      { path: "workspace/node_modules/pkg/a.js", sizeBytes: 200_000_000, compressedBytes: 50_000_000 },
    ]);

    const fromPartition = estimateColdWakePlan(partition);
    expect(fromPartition.tier0CompressedBytes).toBe(24_001_000);
    expect(fromPartition.tier1CompressedBytes).toBe(75_000_000);
    expect(fromPartition.ephemeralSavedCompressedBytes).toBe(50_000_000);
    expect(fromPartition.exceedsInteractiveBudget).toBe(false);
    expect(fromPartition.tier0EstimatedMs).toBeLessThan(2_000);

    const fromManifest = estimateColdWakePlan(makeValidManifest(), {
      fullDiskBytes: DEFAULT_FULL_DISK_BYTES,
    });
    expect(fromManifest.tier0CompressedBytes).toBe(3_000);
    expect(fromManifest.tier1CompressedBytes).toBe(100_000);
    expect(fromManifest.exceedsInteractiveBudget).toBe(false);
  });
});
