import {
  decryptMoveBundle,
  encryptMoveBundle,
  loadMoveBundleKey,
  mapSessionMoveRow,
} from "../move-store";

const GOOD_KEY = "a".repeat(64);
const OTHER_KEY = "b".repeat(64);

describe("move-store key separation and AES-256-GCM bundle encryption (SM-M9)", () => {
  it("fails closed when HIVRA_MOVE_BUNDLE_KEY is missing or equals ENCRYPTION_KEY", () => {
    expect(() => loadMoveBundleKey({})).toThrow(/not configured/i);
    expect(() =>
      loadMoveBundleKey({
        HIVRA_MOVE_BUNDLE_KEY: GOOD_KEY,
        ENCRYPTION_KEY: GOOD_KEY,
      }),
    ).toThrow(/must not equal ENCRYPTION_KEY/i);
  });

  it("encrypts and decrypts bundles cleanly with dedicated key", () => {
    const env = { HIVRA_MOVE_BUNDLE_KEY: GOOD_KEY, ENCRYPTION_KEY: OTHER_KEY };
    const { encrypted, sha256 } = encryptMoveBundle("session-payload-json", env);
    expect(encrypted.startsWith("v1.")).toBe(true);
    expect(sha256).toHaveLength(64);
    expect(decryptMoveBundle(encrypted, env)).toBe("session-payload-json");
  });

  it("marks hasBundle=false once bundle is purged or expired", () => {
    const purged = mapSessionMoveRow({
      org_id: "00000000-0000-4000-8000-000000000010",
      move_id: "00000000-0000-4000-8000-000000000050",
      user_id: "user_1",
      initiated_by_principal_id: null,
      direction: "local_to_cloud",
      mode: "transfer",
      runtime: "claude-code",
      target_computer_id: "comp-1",
      workspace_strategy: "git_patch_bundle",
      session_strategy: "native_resume",
      manifest: {},
      state: "active",
      encrypted_bundle: null,
      bundle_sha256: "abc",
      bundle_expires_at: "2099-01-01T00:00:00Z",
      bundle_purged_at: "2026-12-04T19:01:00Z",
      resume_command: "hivra attach comp-1",
      error_message: null,
      created_at: "2026-12-04T19:00:00Z",
      updated_at: "2026-12-04T19:01:00Z",
    });
    expect(purged.hasBundle).toBe(false);
  });
});
