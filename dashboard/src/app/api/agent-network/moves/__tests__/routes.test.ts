import { NextRequest } from "next/server";

jest.mock("@/lib/agent-network/authorize", () => ({
  authorizeNetworkRequest: jest.fn().mockResolvedValue({ allow: true, reason: "ok" }),
}));
jest.mock("@/lib/agent-network/store", () => ({
  AgentNetworkError: jest.requireActual("@/lib/agent-network/store").AgentNetworkError,
  createSupabaseAuthzStore: jest.fn(() => ({})),
}));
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
const recordedQueries: Array<{ table: string; filters: Array<[string, unknown]> }> = [];
const mockFrom = jest.fn((table: string) => {
  const filters: Array<[string, unknown]> = [];
  recordedQueries.push({ table, filters });
  const chain: { eq: (col: string, val: unknown) => typeof chain; maybeSingle: typeof mockMaybeSingle } = {
    eq: (col: string, val: unknown) => {
      filters.push([col, val]);
      return chain;
    },
    maybeSingle: mockMaybeSingle,
  };
  return {
    select: jest.fn(() => chain),
  };
});
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (table: string) => mockFrom(table),
  },
}));

import { GET as listMoves, POST as createMove } from "../route";
import { GET as getMove, PATCH as patchMove } from "../[moveId]/route";
import { resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import {
  createSessionMove,
  encryptMoveBundle,
  getSessionMoveRow,
  listSessionMoves,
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
    recordedQueries.length = 0;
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

  it("blocks non-initiating brain principal from decrypting or patching moves without server-authoritative canonical binding", async () => {
    const { extractBearerBrainToken, verifyBrainAccessToken } = jest.requireMock(
      "@/lib/agent-network/brain-token",
    );
    const INITIATOR_ID = "00000000-0000-4000-8000-000000000021";
    const SPOOFER_ID = "00000000-0000-4000-8000-000000000022";
    const TARGET_COMPUTER_ID = "00000000-0000-4000-8000-000000000099";

    (extractBearerBrainToken as jest.Mock).mockReturnValue("hvra_brain_v1.fake.sig");
    (verifyBrainAccessToken as jest.Mock).mockReturnValue({
      ok: true,
      claims: { orgId: ORG_ID, principalId: SPOOFER_ID },
    });

    const enc = encryptMoveBundle("secret-workspace-patch");
    const moveRow = {
      org_id: ORG_ID,
      move_id: MOVE_ID,
      user_id: "user_1",
      initiated_by_principal_id: INITIATOR_ID,
      direction: "local_to_cloud",
      mode: "transfer",
      runtime: "claude-code",
      target_computer_id: TARGET_COMPUTER_ID,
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
    };

    // Spoofer has a joined principal row, but NO active canonical binding to TARGET_COMPUTER_ID.
    (getSessionMoveRow as jest.Mock).mockResolvedValue(moveRow);
    mockMaybeSingle
      .mockResolvedValueOnce({ data: { agent_identity_id: "00000000-0000-4000-8000-0000000000aa", owner_user_id: "user_2" }, error: null })
      .mockResolvedValueOnce({ data: null, error: null });

    const getRes = await getMove(
      new NextRequest(`https://hivra.cloud/api/agent-network/moves/${MOVE_ID}?includeBundle=1`, {
        headers: { authorization: "Bearer hvra_brain_v1.fake.sig" },
      }),
      { params: Promise.resolve({ moveId: MOVE_ID }) },
    );
    expect(getRes.status).toBe(403);
    // Must NEVER trust self-reported hivra_mesh_presence for authorization.
    expect(mockFrom).not.toHaveBeenCalledWith("hivra_mesh_presence");
    expect(recordedQueries).toEqual([
      {
        table: "hivra_principals",
        filters: [
          ["org_id", ORG_ID],
          ["id", SPOOFER_ID],
          ["state", "joined"],
        ],
      },
      {
        table: "hivra_canonical_primary_bindings",
        filters: [
          ["agent_identity_id", "00000000-0000-4000-8000-0000000000aa"],
          ["user_id", "user_2"],
          ["status", "active"],
        ],
      },
    ]);

    mockMaybeSingle
      .mockResolvedValueOnce({ data: { agent_identity_id: "00000000-0000-4000-8000-0000000000aa", owner_user_id: "user_2" }, error: null })
      .mockResolvedValueOnce({ data: null, error: null });

    const patchRes = await patchMove(
      new NextRequest(`https://hivra.cloud/api/agent-network/moves/${MOVE_ID}`, {
        method: "PATCH",
        headers: { authorization: "Bearer hvra_brain_v1.fake.sig" },
        body: JSON.stringify({ state: "active", purge_bundle: true }),
      }),
      { params: Promise.resolve({ moveId: MOVE_ID }) },
    );
    expect(patchRes.status).toBe(403);
    expect(updateSessionMoveState).not.toHaveBeenCalled();

    // Legitimate target principal WITH server-authoritative active canonical binding (direct canonical computer_id match) succeeds.
    mockMaybeSingle
      .mockResolvedValueOnce({ data: { agent_identity_id: "00000000-0000-4000-8000-0000000000bb", owner_user_id: "user_1" }, error: null })
      .mockResolvedValueOnce({ data: { computer_id: TARGET_COMPUTER_ID }, error: null });

    const allowedRes = await getMove(
      new NextRequest(`https://hivra.cloud/api/agent-network/moves/${MOVE_ID}?includeBundle=1`, {
        headers: { authorization: "Bearer hvra_brain_v1.fake.sig" },
      }),
      { params: Promise.resolve({ moveId: MOVE_ID }) },
    );
    expect(allowedRes.status).toBe(200);
    expect((await allowedRes.json()).bundle).toBe("secret-workspace-patch");

    // Legitimate target principal matching via hivra_canonical_source_mappings.source_id (CLI hivra_agents.id) succeeds.
    const CANONICAL_COMPUTER_ID = "00000000-0000-4000-8000-0000000000cc";
    recordedQueries.length = 0;
    mockMaybeSingle
      .mockResolvedValueOnce({ data: { agent_identity_id: "00000000-0000-4000-8000-0000000000bb", owner_user_id: "user_1" }, error: null })
      .mockResolvedValueOnce({ data: { computer_id: CANONICAL_COMPUTER_ID }, error: null })
      .mockResolvedValueOnce({ data: { source_id: TARGET_COMPUTER_ID }, error: null });

    const mappedRes = await getMove(
      new NextRequest(`https://hivra.cloud/api/agent-network/moves/${MOVE_ID}?includeBundle=1`, {
        headers: { authorization: "Bearer hvra_brain_v1.fake.sig" },
      }),
      { params: Promise.resolve({ moveId: MOVE_ID }) },
    );
    expect(mappedRes.status).toBe(200);
    expect(recordedQueries[2]).toEqual({
      table: "hivra_canonical_source_mappings",
      filters: [
        ["computer_id", CANONICAL_COMPUTER_ID],
        ["user_id", "user_1"],
        ["source_id", TARGET_COMPUTER_ID],
      ],
    });

    // Non-UUID target_computer_id is denied without touching canonical tables.
    recordedQueries.length = 0;
    (getSessionMoveRow as jest.Mock).mockResolvedValueOnce({ ...moveRow, target_computer_id: "non-uuid-label" });
    const nonUuidRes = await getMove(
      new NextRequest(`https://hivra.cloud/api/agent-network/moves/${MOVE_ID}?includeBundle=1`, {
        headers: { authorization: "Bearer hvra_brain_v1.fake.sig" },
      }),
      { params: Promise.resolve({ moveId: MOVE_ID }) },
    );
    expect(nonUuidRes.status).toBe(403);
    expect(recordedQueries).toEqual([]);

    // DB failure during ownership verification fails closed with 500.
    mockMaybeSingle.mockResolvedValueOnce({ data: null, error: { message: "db timeout" } });
    const dbErrRes = await getMove(
      new NextRequest(`https://hivra.cloud/api/agent-network/moves/${MOVE_ID}?includeBundle=1`, {
        headers: { authorization: "Bearer hvra_brain_v1.fake.sig" },
      }),
      { params: Promise.resolve({ moveId: MOVE_ID }) },
    );
    expect(dbErrRes.status).toBe(500);
  });

  it("matches mixed-case principal & computer UUIDs in GET /moves and principalOwnsOrTargetsMove while isolating other principals", async () => {
    const { extractBearerBrainToken, verifyBrainAccessToken } = jest.requireMock(
      "@/lib/agent-network/brain-token",
    ) as { extractBearerBrainToken: jest.Mock; verifyBrainAccessToken: jest.Mock };
    const MIXED_CALLER_P = "00000000-0000-4000-8000-0000000000Ab";
    const OTHER_P = "00000000-0000-4000-8000-0000000000cd";
    const MIXED_TARGET_COMPUTER = "00000000-0000-4000-8000-0000000000Ef";

    extractBearerBrainToken.mockReturnValue("hvra_brain_v1.fake.sig");
    verifyBrainAccessToken.mockReturnValue({
      ok: true,
      claims: { orgId: ORG_ID, principalId: MIXED_CALLER_P, userId: "user_1" },
    });

    (listSessionMoves as jest.Mock).mockResolvedValueOnce([
      { moveId: "mv_own_lower", initiatedByPrincipalId: MIXED_CALLER_P.toLowerCase(), state: "ready" },
      { moveId: "mv_other", initiatedByPrincipalId: OTHER_P, state: "ready" },
      { moveId: "mv_null", initiatedByPrincipalId: null, state: "ready" },
    ]);

    const listRes = await listMoves(
      new NextRequest("https://hivra.cloud/api/agent-network/moves?limit=10", {
        headers: { authorization: "Bearer hvra_brain_v1.fake.sig" },
      }),
    );
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.moves.map((m: { moveId: string }) => m.moveId)).toEqual(["mv_own_lower"]);

    // Mixed-case initiating principal match on GET /moves/[moveId] succeeds without canonical DB queries.
    const enc = encryptMoveBundle("mixed-case-bundle");
    const baseMoveRow = {
      org_id: ORG_ID,
      move_id: MOVE_ID,
      user_id: "user_1",
      direction: "local_to_cloud",
      mode: "transfer",
      runtime: "claude-code",
      target_computer_id: MIXED_TARGET_COMPUTER.toLowerCase(),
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
    };

    recordedQueries.length = 0;
    (getSessionMoveRow as jest.Mock).mockResolvedValueOnce({
      ...baseMoveRow,
      initiated_by_principal_id: MIXED_CALLER_P.toLowerCase(),
    });
    const ownGetRes = await getMove(
      new NextRequest(`https://hivra.cloud/api/agent-network/moves/${MOVE_ID}?includeBundle=1`, {
        headers: { authorization: "Bearer hvra_brain_v1.fake.sig" },
      }),
      { params: Promise.resolve({ moveId: MOVE_ID }) },
    );
    expect(ownGetRes.status).toBe(200);
    expect((await ownGetRes.json()).bundle).toBe("mixed-case-bundle");
    expect(recordedQueries).toEqual([]);

    // Mixed-case canonical computer_id binding match on GET /moves/[moveId] succeeds for non-initiating target principal.
    (getSessionMoveRow as jest.Mock).mockResolvedValueOnce({
      ...baseMoveRow,
      initiated_by_principal_id: OTHER_P,
    });
    mockMaybeSingle
      .mockResolvedValueOnce({ data: { agent_identity_id: "00000000-0000-4000-8000-0000000000bb", owner_user_id: "user_1" }, error: null })
      .mockResolvedValueOnce({ data: { computer_id: MIXED_TARGET_COMPUTER.toUpperCase() }, error: null });

    const targetGetRes = await getMove(
      new NextRequest(`https://hivra.cloud/api/agent-network/moves/${MOVE_ID}?includeBundle=1`, {
        headers: { authorization: "Bearer hvra_brain_v1.fake.sig" },
      }),
      { params: Promise.resolve({ moveId: MOVE_ID }) },
    );
    expect(targetGetRes.status).toBe(200);
    expect((await targetGetRes.json()).bundle).toBe("mixed-case-bundle");
  });
});
