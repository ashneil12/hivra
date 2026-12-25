/** @jest-environment node */
import fs from "node:fs";
import path from "node:path";
import {
  buildPreflightPlan,
  parseArgs,
  resolveBaseRef,
  resolveJestRunner,
  resolveNpmRunner,
  runPreflight,
  sanitizedGitEnv,
} from "../scripts/preflight.cjs";

const DASHBOARD_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(DASHBOARD_DIR, "..");

describe("unified npm run preflight runner (public repo parity)", () => {
  it("parses CLI flags cleanly without leaking ambient env vars", () => {
    expect(parseArgs(["--base", "HEAD", "--fail-fast", "--skip-heavy"], {})).toEqual({
      base: "HEAD",
      failFast: true,
      allowMissingGitleaks: false,
      skipHeavy: true,
      help: false,
    });
    expect(
      parseArgs(["--base=HEAD", "--allow-missing-gitleaks"], {})
    ).toMatchObject({
      base: "HEAD",
      allowMissingGitleaks: true,
    });
    expect(parseArgs([], { HIVRA_PREFLIGHT_ALLOW_MISSING_GITLEAKS: "1" })).toMatchObject({
      allowMissingGitleaks: true,
    });
    expect(parseArgs(["--help"], {})).toMatchObject({ help: true });
    expect(parseArgs(["-h"], {})).toMatchObject({ help: true });

    expect(() => parseArgs(["--base", "--fail-fast"], {})).toThrow(/Missing value for --base/);
    expect(() => parseArgs(["--base="], {})).toThrow(/Missing value for --base/);
    expect(() => parseArgs(["--base=-bad"], {})).toThrow(/Missing value for --base/);
    expect(() => parseArgs(["--unknown-flag"], {})).toThrow(/Unknown preflight flag/);
    expect(() => parseArgs(["origin/main"], {})).toThrow(/Unexpected positional argument/);
  });

  it("validates git base refs as real commits and rejects leading-dash or non-commit refs", () => {
    expect(resolveBaseRef(REPO_ROOT, "HEAD", {})).toBe("HEAD");
    expect(resolveBaseRef(REPO_ROOT, null, { HIVRA_PREFLIGHT_BASE: "HEAD" })).toBe("HEAD");
    expect(() => resolveBaseRef(REPO_ROOT, "--all", {})).toThrow(/must not start with "-"/);
    expect(() => resolveBaseRef(REPO_ROOT, "refs/heads/definitely-does-not-exist-999", {})).toThrow(
      /does not resolve to a git commit/
    );
    expect(() => resolveBaseRef(REPO_ROOT, "HEAD:README.md", {})).toThrow(
      /does not resolve to a git commit/
    );
  });

  it("sanitizes git hook override env variables", () => {
    const cleaned = sanitizedGitEnv({
      PATH: "/usr/bin",
      GIT_DIR: "/tmp/.git",
      GIT_WORK_TREE: "/tmp",
      GIT_PREFIX: "dashboard/",
      GIT_INDEX_FILE: "/tmp/index",
      GIT_COMMON_DIR: "/tmp/common",
      GIT_OBJECT_DIRECTORY: "/tmp/objects",
      GIT_ALTERNATE_OBJECT_DIRECTORIES: "/tmp/alt",
    });
    expect(cleaned.PATH).toBe("/usr/bin");
    expect(cleaned.GIT_DIR).toBeUndefined();
    expect(cleaned.GIT_WORK_TREE).toBeUndefined();
    expect(cleaned.GIT_PREFIX).toBeUndefined();
    expect(cleaned.GIT_INDEX_FILE).toBeUndefined();
    expect(cleaned.GIT_COMMON_DIR).toBeUndefined();
    expect(cleaned.GIT_OBJECT_DIRECTORY).toBeUndefined();
    expect(cleaned.GIT_ALTERNATE_OBJECT_DIRECTORIES).toBeUndefined();
  });

  it("avoids win32 .cmd EINVAL by preferring process.execPath + JS entrypoints and SHA-sanitized shell fallback", () => {
    const fakeNpmCli = path.join(DASHBOARD_DIR, "scripts", "preflight.cjs");
    expect(fs.existsSync(fakeNpmCli)).toBe(true);

    expect(resolveNpmRunner({ npm_execpath: fakeNpmCli }, "win32")).toEqual({
      cmd: process.execPath,
      prefixArgs: [fakeNpmCli],
      shell: false,
    });
    expect(resolveNpmRunner({}, "win32")).toEqual({
      cmd: "npm.cmd",
      prefixArgs: [],
      shell: true,
    });

    const jestRunner = resolveJestRunner(DASHBOARD_DIR, "win32");
    expect(jestRunner.cmd).toBe(process.execPath);
    expect(jestRunner.shell).toBe(false);
    expect(jestRunner.prefixArgs[0]).toMatch(/jest/);

    const winPlan = buildPreflightPlan({
      dashboardDir: DASHBOARD_DIR,
      repoRoot: REPO_ROOT,
      base: "HEAD",
      env: {},
      platform: "win32",
      hasGitleaks: true,
    });
    const hotStep = winPlan.steps.find((s) => s.name === "guard:hot-surfaces");
    expect(hotStep?.shell).toBe(true);
    const baseIdx = hotStep?.args?.indexOf("--base") ?? -1;
    expect(hotStep?.args?.[baseIdx + 1]).toMatch(/^[0-9a-f]{40,64}$/i);
  });

  it("includes every public-repo L1/L2/L3 preflight step and respects --allow-missing-gitleaks", () => {
    const { steps } = buildPreflightPlan({
      dashboardDir: DASHBOARD_DIR,
      repoRoot: REPO_ROOT,
      base: "HEAD",
      env: {},
      hasGitleaks: true,
    });
    const names = steps.map((s) => s.name);

    expect(names).toEqual(
      expect.arrayContaining([
        "public-tree-hygiene",
        "guard:slop-ratchet",
        "guard:feature-map",
        "guard:workflow-hygiene",
        "guard:hot-surfaces",
        "db:types:check",
        "check-test-wiring",
        "check-supabase-migration-hygiene",
        "token-geo-surfaces",
        "user-copy-vocabulary",
        "verify:formal",
        "gitleaks:staged",
        "gitleaks:working-tree",
        "lint",
        "typecheck",
      ])
    );

    const tokenStep = steps.find((s) => s.name === "token-geo-surfaces");
    expect(tokenStep?.args).toContain("--runTestsByPath");

    const nonOptional = steps.filter((s) => !s.optional).map((s) => s.name);
    expect(nonOptional).toContain("public-tree-hygiene");
    expect(nonOptional).toContain("guard:slop-ratchet");
    expect(nonOptional).toContain("guard:feature-map");
    expect(nonOptional).toContain("guard:workflow-hygiene");
    expect(nonOptional).toContain("guard:hot-surfaces");
    expect(nonOptional).toContain("check-test-wiring");
    expect(nonOptional).toContain("check-supabase-migration-hygiene");
    expect(nonOptional).toContain("token-geo-surfaces");
    expect(nonOptional).toContain("verify:formal");
    expect(nonOptional).toContain("gitleaks:staged");
    expect(nonOptional).toContain("gitleaks:working-tree");
    expect(nonOptional).toContain("lint");
    expect(nonOptional).toContain("typecheck");

    // Fail-closed when gitleaks is missing without opt-in
    const failClosed = buildPreflightPlan({
      dashboardDir: DASHBOARD_DIR,
      repoRoot: REPO_ROOT,
      base: "HEAD",
      env: {},
      hasGitleaks: false,
      allowMissingGitleaks: false,
    });
    expect(failClosed.steps.some((s) => s.name === "gitleaks:staged" && !s.optional)).toBe(true);

    // Explicitly skipped with --allow-missing-gitleaks
    const allowedMissing = buildPreflightPlan({
      dashboardDir: DASHBOARD_DIR,
      repoRoot: REPO_ROOT,
      base: "HEAD",
      env: {},
      hasGitleaks: false,
      allowMissingGitleaks: true,
    });
    const skippedGitleaks = allowedMissing.steps.find((s) => s.name === "gitleaks");
    expect(skippedGitleaks?.optional).toBe(true);
    expect(skippedGitleaks?.skipReason).toMatch(/--allow-missing-gitleaks/);
  });

  it("schedules diff-scoped jest:related for changed dashboard/src files and omits it when empty or --skip-heavy", () => {
    const withChangedSrc = buildPreflightPlan({
      dashboardDir: DASHBOARD_DIR,
      repoRoot: REPO_ROOT,
      base: "HEAD",
      env: {},
      hasGitleaks: true,
      changedDashboardSrcFiles: [
        "dashboard/src/lib/v1/sandboxes-create.ts",
        "dashboard/src/lib/mcp/hub-mcp-server.ts",
        "dashboard/src/lib/v1/sandboxes-create.ts",
        "dashboard/src/README.md",
      ],
      changedWorkflowFiles: [],
    });
    const relatedStep = withChangedSrc.steps.find((s) => s.name === "jest:related");
    expect(relatedStep).toBeDefined();
    expect(relatedStep?.optional).toBe(false);
    expect(relatedStep?.cmd).toBe(process.execPath);
    expect(relatedStep?.args?.[0]).toBe("--experimental-vm-modules");
    expect(relatedStep?.args?.[1]).toMatch(/jest/);
    expect(relatedStep?.env).toBeUndefined();
    expect(relatedStep?.args).toEqual(
      expect.arrayContaining([
        "--experimental-vm-modules",
        "--findRelatedTests",
        "--passWithNoTests",
        "--no-coverage",
        "--runInBand",
        "src/lib/mcp/hub-mcp-server.ts",
        "src/lib/v1/sandboxes-create.ts",
      ])
    );
    expect(relatedStep?.args).not.toContain("src/README.md");

    // npx fallback appends --experimental-vm-modules to NODE_OPTIONS without clobbering existing options
    const withNpxFallback = buildPreflightPlan({
      dashboardDir: DASHBOARD_DIR,
      repoRoot: REPO_ROOT,
      base: "HEAD",
      env: { NODE_OPTIONS: "--max-old-space-size=4096" },
      hasGitleaks: true,
      jestRunner: { cmd: "npx", prefixArgs: ["--no-install", "jest"], shell: false },
      changedDashboardSrcFiles: ["dashboard/src/lib/v1/sandboxes-create.ts"],
      changedWorkflowFiles: [],
    });
    const npxRelatedStep = withNpxFallback.steps.find((s) => s.name === "jest:related");
    expect(npxRelatedStep?.cmd).toBe("npx");
    expect(npxRelatedStep?.args?.[0]).toBe("--no-install");
    expect(npxRelatedStep?.args).not.toContain("--experimental-vm-modules");
    expect(npxRelatedStep?.env?.NODE_OPTIONS).toBe(
      "--max-old-space-size=4096 --experimental-vm-modules"
    );

    const observedStepEnvs: Array<Record<string, string | undefined> | undefined> = [];
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(
        runPreflight([], {
          env: { NODE_OPTIONS: "--max-old-space-size=4096" },
          plan: { baseRef: "HEAD", steps: npxRelatedStep ? [npxRelatedStep] : [] },
          spawnFn: (
            _cmd: string,
            _args: string[],
            opts?: { env?: Record<string, string | undefined> }
          ) => {
            observedStepEnvs.push(opts?.env);
            return { status: 0 };
          },
        })
      ).toBe(0);
    } finally {
      logSpy.mockRestore();
    }
    expect(observedStepEnvs[0]?.NODE_OPTIONS).toBe(
      "--max-old-space-size=4096 --experimental-vm-modules"
    );

    // Empty dashboard/src diff omits jest:related completely
    const withNoChangedSrc = buildPreflightPlan({
      dashboardDir: DASHBOARD_DIR,
      repoRoot: REPO_ROOT,
      base: "HEAD",
      env: {},
      hasGitleaks: true,
      changedDashboardSrcFiles: [],
      changedWorkflowFiles: [],
    });
    expect(withNoChangedSrc.steps.find((s) => s.name === "jest:related")).toBeUndefined();

    // --skip-heavy omits jest:related even when dashboard/src files changed
    const withSkipHeavy = buildPreflightPlan({
      dashboardDir: DASHBOARD_DIR,
      repoRoot: REPO_ROOT,
      base: "HEAD",
      env: {},
      hasGitleaks: true,
      skipHeavy: true,
      changedDashboardSrcFiles: ["dashboard/src/lib/v1/sandboxes-create.ts"],
      changedWorkflowFiles: [],
    });
    expect(withSkipHeavy.steps.find((s) => s.name === "jest:related")).toBeUndefined();
    expect(withSkipHeavy.steps.find((s) => s.name === "lint")).toBeUndefined();
    expect(withSkipHeavy.steps.find((s) => s.name === "typecheck")).toBeUndefined();

    // Workflow changes schedule workflow-inventory check; non-workflow diffs omit it
    const withWorkflowChange = buildPreflightPlan({
      dashboardDir: DASHBOARD_DIR,
      repoRoot: REPO_ROOT,
      base: "HEAD",
      env: {},
      hasGitleaks: true,
      changedDashboardSrcFiles: [],
      changedWorkflowFiles: [".github/workflows/dashboard-ci.yml"],
    });
    const wfStep = withWorkflowChange.steps.find((s) => s.name === "workflow-inventory");
    expect(wfStep).toBeDefined();
    expect(wfStep?.args?.[0]).toBe("--test");
    expect(wfStep?.args?.[1]).toMatch(/public-release-metadata\.test\.mjs$/);
    expect(withNoChangedSrc.steps.find((s) => s.name === "workflow-inventory")).toBeUndefined();
  });

  it("returns deterministic exit codes for pass, fail, --fail-fast, and --help", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(runPreflight(["--help"], { env: {} })).toBe(0);

      const plan = {
        baseRef: "HEAD",
        steps: [
          { name: "step-1", cmd: "node", args: ["-v"], cwd: DASHBOARD_DIR, optional: false },
          { name: "step-2", cmd: "node", args: ["-v"], cwd: DASHBOARD_DIR, optional: false },
        ],
      };

      expect(
        runPreflight([], {
          env: {},
          plan,
          spawnFn: () => ({ status: 0 }),
        })
      ).toBe(0);

      let calls = 0;
      expect(
        runPreflight([], {
          env: {},
          plan,
          spawnFn: () => {
            calls += 1;
            return { status: calls === 1 ? 1 : 0 };
          },
        })
      ).toBe(1);
      expect(calls).toBe(2);

      let fastCalls = 0;
      expect(
        runPreflight(["--fail-fast"], {
          env: {},
          plan,
          spawnFn: () => {
            fastCalls += 1;
            return { status: 1 };
          },
        })
      ).toBe(1);
      expect(fastCalls).toBe(1);
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});
