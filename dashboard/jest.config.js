const ALL_TEST_MATCH = [
  "**/__tests__/**/*.test.ts",
  "**/__tests__/**/*.test.tsx",
  "**/__tests__/**/*.pglite.ts",
];

// Suites that need external binaries (Playwright Chromium, managed uv Python +
// PyYAML, real restic) or serial PostgreSQL/PGlite fixtures. Keeping them in a
// single canonical list guarantees unit and integration-serial are exact
// complements (zero overlap, zero dropped tests).
const INTEGRATION_SERIAL_SUFFIX_SPECS = [
  { glob: "**/__tests__/**/*.pglite.ts", ignorePattern: "\\.pglite\\.ts$" },
  { glob: "**/__tests__/**/*-sql.test.ts", ignorePattern: "-sql\\.test\\.ts$" },
  { glob: "**/__tests__/**/*-postgres.test.ts", ignorePattern: "-postgres\\.test\\.ts$" },
  { glob: "**/__tests__/**/*-migration.test.ts", ignorePattern: "-migration\\.test\\.ts$" },
];

const INTEGRATION_SERIAL_EXACT_FILES = [
  // Playwright Chromium browser suites
  "__tests__/remote-desktop-handoff-browser.test.ts",
  "src/components/branding/__tests__/HivraMark.sizing.test.tsx",
  "src/components/hivra/__tests__/ComputerFolderRecovery.styles.test.ts",
  "src/lib/infrastructure/__tests__/agent-zero-module-routing.test.ts",
  // Managed Python + PyYAML suites (HERMES_CONFIG_TEST_PYTHON)
  "src/lib/services/__tests__/classic-holder-idle-probe.test.ts",
  "src/lib/services/__tests__/idle-gated-update-builder.test.ts",
  "src/lib/services/__tests__/inflight-update-gate.test.ts",
  "src/lib/services/__tests__/webui-instance-builder.test.ts",
  "src/lib/services/__tests__/webui-session-retention.test.ts",
  "src/lib/services/__tests__/webui-terminal-config.test.ts",
  // Real restic binary restore drill & shell fixture suites
  "src/lib/services/__tests__/restic-restore-drill-real-restic.test.ts",
  "src/lib/hivra/__tests__/delete-hivra-agent-sleep.test.ts",
  "src/lib/services/proxmox/__tests__/provision-lock.test.ts",
  "src/lib/hivra/portable-kvm/__tests__/destination-prepare.test.ts",
  "src/lib/infrastructure/__tests__/first-boot-ssh.test.ts",
  // Non-suffix PostgreSQL/PGlite integration wrappers
  "__tests__/model-key-coordinator-integration.test.ts",
  "__tests__/remote-desktop-session-admission.test.ts",
  "src/__tests__/agent-network-authorization.test.ts",
  "src/__tests__/shared-memory-e2e-and-schema.test.ts",
  "src/lib/agent-computers/__tests__/attachment-contract-readback.test.ts",
  "src/lib/agent-computers/__tests__/attachment-staging-coordinator.test.ts",
  "src/lib/agent-computers/__tests__/relationship-reader.test.ts",
  "src/lib/billing/__tests__/token-holdings-refresh-cursor.test.ts",
  "src/lib/infrastructure/__tests__/provider-guest-discovery.test.ts",
];

function escapeRegex(value) {
  return value.replace(/[.+^$()|[\]\\*?{}]/g, "\\$&");
}

const INTEGRATION_SERIAL_TEST_MATCH = [
  ...INTEGRATION_SERIAL_SUFFIX_SPECS.map((spec) => spec.glob),
  ...INTEGRATION_SERIAL_EXACT_FILES.map((file) => `<rootDir>/${file}`),
];

const INTEGRATION_SERIAL_IGNORE_PATTERNS = [
  ...INTEGRATION_SERIAL_SUFFIX_SPECS.map((spec) => spec.ignorePattern),
  ...INTEGRATION_SERIAL_EXACT_FILES.map((file) => `<rootDir>/${escapeRegex(file)}$`),
];

const BASE_TEST_PATH_IGNORE_PATTERNS = [
  "/node_modules/",
  "<rootDir>/.next/",
  "<rootDir>/coverage/",
  "<rootDir>/.jest-cache/",
  "<rootDir>/node_modules.broken-",
];

const suiteMode = process.env.HIVRA_JEST_SUITE || "all";
// Clear after reading so child processes spawned by tests (e.g. check-test-wiring
// invoking jest --listTests) see the full repository config rather than inheriting
// the outer shard filter.
delete process.env.HIVRA_JEST_SUITE;
if (suiteMode !== "all" && suiteMode !== "unit" && suiteMode !== "integration-serial") {
  throw new Error(`Unknown HIVRA_JEST_SUITE="${suiteMode}" (expected "all", "unit", or "integration-serial")`);
}

/** @type {import('jest').Config} */
const config = {
  preset: "ts-jest",
  testEnvironment: "node",
  cacheDirectory: "<rootDir>/.jest-cache",
  moduleNameMapper: {
    // Keep asset aliases ahead of the @/ source alias. Otherwise an imported
    // @/components/foo.module.css path is resolved to the raw stylesheet
    // before Jest gets a chance to apply the style mock.
    "\\.(css|less|scss|sass)$": "<rootDir>/__mocks__/styleMock.js",
    "^@/(.*)$": "<rootDir>/src/$1",
  },
  testMatch: suiteMode === "integration-serial" ? INTEGRATION_SERIAL_TEST_MATCH : ALL_TEST_MATCH,
  roots: [
    "<rootDir>/src",
    "<rootDir>/__tests__",
  ],
  setupFilesAfterEnv: ["<rootDir>/jest.setup.tsx"],
  // Balances `--shard=i/n` (Dashboard CI) by measured suite duration.
  testSequencer: "<rootDir>/scripts/jest-duration-sequencer.cjs",
  // Clear mock.calls / mock.results between tests so test:ci's
  // --runInBand serial run doesn't bleed call history from one test
  // into the next. Without this, mocks declared at module scope
  // (e.g. `jest.mock("@/lib/x", () => ({ fn: jest.fn() }))`) accumulate
  // calls across the whole file, and a later test's
  // `expect(fn).toHaveBeenCalledWith(...)` matches against an earlier
  // test's call instead of its own — making which test "fails first"
  // dependent on test ordering. clearMocks preserves
  // `mockImplementation` / `mockReturnValue` so existing per-test
  // setup keeps working; only the call ledger gets wiped.
  clearMocks: true,
  transform: {
    "^.+\\.tsx?$": [
      "ts-jest",
      {
        // Use ts-jest with isolatedModules + diagnostics:false (typechecking
        // runs in `npm run typecheck`). Benchmarked @swc/jest, which breaks
        // jest.spyOn on non-configurable ESM exports and TDZ jest.mock hoisting
        // in existing route suites.
        useESM: false,
        diagnostics: false,
        tsconfig: {
          module: "commonjs",
          esModuleInterop: true,
          jsx: "react-jsx",
          strict: false,
          isolatedModules: true,
        },
      },
    ],
  },
  collectCoverageFrom: [
    "src/lib/**/*.ts",
    "src/app/api/**/*.ts",
    "!src/**/*.d.ts",
  ],
  modulePathIgnorePatterns: [
    "<rootDir>/.next/",
    "<rootDir>/coverage/",
    "<rootDir>/.jest-cache/",
    "<rootDir>/node_modules.broken-",
  ],
  testPathIgnorePatterns:
    suiteMode === "unit"
      ? [...BASE_TEST_PATH_IGNORE_PATTERNS, ...INTEGRATION_SERIAL_IGNORE_PATTERNS]
      : BASE_TEST_PATH_IGNORE_PATTERNS,
  watchPathIgnorePatterns: [
    "<rootDir>/.next/",
    "<rootDir>/coverage/",
    "<rootDir>/.jest-cache/",
    "<rootDir>/node_modules.broken-",
  ],
};

module.exports = config;
