import { NextRequest } from "next/server";

jest.mock("@/lib/agent-network/brain-token", () => ({
  extractBearerBrainToken: jest.fn(() => null),
  verifyBrainAccessToken: jest.fn(),
}));
jest.mock("@/lib/infrastructure/cli-auth", () => ({
  resolveHubUserId: jest.fn(),
  isDirectCliTokenRequest: jest.fn((_req, resolved) => resolved?.authMethod === "cli_token"),
  hasCliScope: jest.fn(() => true),
}));
jest.mock("@/app/api/infrastructure/connections/request-security", () => ({
  isSameOriginMutationRequest: jest.fn(() => true),
}));
jest.mock("@/lib/agent-network/move-store", () => {
  const actual = jest.requireActual("@/lib/agent-network/move-store");
  return {
    ...actual,
    createSessionMove: jest.fn(),
    getSessionMoveRow: jest.fn(),
    updateSessionMoveState: jest.fn(),
    listSessionMoves: jest.fn(),
  };
});

const mockMaybeSingle = jest.fn();
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: jest.fn(() => ({
      select: jest.fn(() => ({
        eq: jest.fn(() => ({
          eq: jest.fn(() => ({ maybeSingle: mockMaybeSingle })),
        })),
      })),
    })),
  },
}));

import { POST as createMove } from "../route";
import { GET as getMove, PATCH as patchMove } from "../[moveId]/route";
import { resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import {
  createSessionMove,
  encryptMoveBundle,
  getSessionMoveRow,
  updateSessionMoveState,
} from "@/lib/agent-network/move-store";

const ORG_ID = "00000000-0000-4000-8000-000000000010";
const MOVE_ID = "00000000-0000-4000-8000-000000000050";

describe("/api/agent-network/moves/* routes", () => {
  const prevKey = process.env.HIVRA_MOVE_BUNDLE_KEY;
  beforeAll(() => {
    process.env.HIVRA_MOVE_BUNDLE_KEY = "c".repeat(64);
  });
  afterAll(() => {
    if (prevKey === undefined) delete process.env.HIVRA_MOVE_BUNDLE_KEY;
    else process.env.HIVRA_MOVE_BUNDLE_KEY = prevKey;
  });
  beforeEach(() => {
    jest.clearAllMocks();
    (resolveHubUserId as jest.Mock).mockResolvedValue({ userId: "user_1", authMethod: "cli_token" });
    mockMaybeSingle.mockResolvedValue({ data: { id: ORG_ID }, error: null });
  });

  it("creates a move and returns decrypted bundle before purge, then 410 after purge (SM-M9)", async () => {
    (createSessionMove as jest.Mock).mockResolvedValue({ moveId: MOVE_ID, state: "preparing", hasBundle: true });
    const postRes = await createMove(
      new NextRequest("https://hivra.cloud/api/agent-network/moves", {
        method: "POST",
        body: JSON.stringify({
          move_id: MOVE_ID,
          target_computer_id: "comp-1",
          mode: "transfer",
          bundle: "raw-bundle-payload",
        }),
      }),
    );
    expect(postRes.status).toBe(201);

    const enc = encryptMoveBundle("raw-bundle-payload");
    (getSessionMoveRow as jest.Mock).mockResolvedValueOnce({
      org_id: ORG_ID,
      move_id: MOVE_ID,
      user_id: "user_1",
      initiated_by_principal_id: null,
      direction: "local_to_cloud",
      mode: "transfer",
      runtime: "claude-code",
      target_computer_id: "comp-1",
      workspace_strategy: "git_patch_bundle",
      session_strategy: "native_resume",
      manifest: {},
      state: "preparing",
      encrypted_bundle: enc.encrypted,
      bundle_sha256: enc.sha256,
      bundle_expires_at: "2099-01-01T00:00:00Z",
      bundle_purged_at: null,
      resume_command: null,
      error_message: null,
      created_at: "2026-12-04T19:00:00Z",
      updated_at: "2026-12-04T19:00:00Z",
    });

    const getRes = await getMove(
      new NextRequest(`https://hivra.cloud/api/agent-network/moves/${MOVE_ID}?includeBundle=1`),
      { params: Promise.resolve({ moveId: MOVE_ID }) },
    );
    expect(getRes.status).toBe(200);
    const getJson = await getRes.json();
    expect(getJson.bundle).toBe("raw-bundle-payload");

    // After purge -> 410 Gone
    (getSessionMoveRow as jest.Mock).mockResolvedValueOnce({
      org_id: ORG_ID,
      move_id: MOVE_ID,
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
      bundle_sha256: enc.sha256,
      bundle_expires_at: "2099-01-01T00:00:00Z",
      bundle_purged_at: "2026-12-04T19:01:00Z",
      resume_command: "hivra attach comp-1",
      error_message: null,
      created_at: "2026-12-04T19:00:00Z",
      updated_at: "2026-12-04T19:01:00Z",
    });

    const purgedRes = await getMove(
      new NextRequest(`https://hivra.cloud/api/agent-network/moves/${MOVE_ID}?includeBundle=1`),
      { params: Promise.resolve({ moveId: MOVE_ID }) },
    );
    expect(purgedRes.status).toBe(410);

    (updateSessionMoveState as jest.Mock).mockResolvedValue({ moveId: MOVE_ID, state: "active", hasBundle: false });
    const patchRes = await patchMove(
      new NextRequest(`https://hivra.cloud/api/agent-network/moves/${MOVE_ID}`, {
        method: "PATCH",
        body: JSON.stringify({ state: "active", purge_bundle: true }),
      }),
      { params: Promise.resolve({ moveId: MOVE_ID }) },
    );
    expect(patchRes.status).toBe(200);
  });

  it("rejects cross-origin cookie session mutations with 403 (CSRF guard)", async () => {
    const { isSameOriginMutationRequest } = jest.requireMock(
      "@/app/api/infrastructure/connections/request-security",
    );
    (resolveHubUserId as jest.Mock).mockResolvedValueOnce({ userId: "user_1", authMethod: "session" });
    (isSameOriginMutationRequest as jest.Mock).mockReturnValueOnce(false);

    const res = await createMove(
      new NextRequest("https://hivra.cloud/api/agent-network/moves", {
        method: "POST",
        body: JSON.stringify({ target_computer_id: "comp-1" }),
      }),
    );
    expect(res.status).toBe(403);
  });
});
