import { POST } from "../route";
import { resetAgentLastActivityThrottleForTests } from "@/lib/hivra/agent-last-activity";

const mockAuth = jest.fn();
const mockSupabaseFrom = jest.fn();
const mockSupabaseRpc = jest.fn();

jest.mock("@clerk/nextjs/server", () => ({
  auth: () => mockAuth(),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockSupabaseFrom(...args),
    rpc: (...args: unknown[]) => mockSupabaseRpc(...args),
  },
}));


const AGENT_ID = "11111111-1111-4111-8111-111111111111";

function makeRequest(id: string = AGENT_ID) {
  return new Request(`https://hivra.cloud/api/hivra/agents/${id}/first-usage`, {
    method: "POST",
    headers: { Host: "hivra.cloud" },
  });
}

describe("POST /api/hivra/agents/[id]/first-usage", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetAgentLastActivityThrottleForTests();
    mockAuth.mockResolvedValue({ userId: "user-1" });
    mockSupabaseRpc.mockResolvedValue({ data: true, error: null });
  });

  it("stamps first_usage_at write-once for the authenticated user's agent", async () => {
    const selectMock = jest.fn(async () => ({ data: [{ id: AGENT_ID }], error: null }));
    const isMock = jest.fn(() => ({ select: selectMock }));
    const eq2Mock = jest.fn(() => ({ is: isMock }));
    const eq1Mock = jest.fn(() => ({ eq: eq2Mock }));
    const updateMock = jest.fn(() => ({ eq: eq1Mock }));
    mockSupabaseFrom.mockReturnValue({ update: updateMock });

    const response = await POST(makeRequest() as never, {
      params: Promise.resolve({ id: AGENT_ID }),
    });

    expect(response.status).toBe(200);
    expect(mockSupabaseFrom).toHaveBeenCalledWith("hivra_agents");
    expect(updateMock).toHaveBeenCalledWith({ first_usage_at: expect.any(String) });
    expect(eq1Mock).toHaveBeenCalledWith("id", AGENT_ID);
    expect(eq2Mock).toHaveBeenCalledWith("user_id", "user-1");
    expect(isMock).toHaveBeenCalledWith("first_usage_at", null);
    expect(mockSupabaseRpc).toHaveBeenCalledWith("touch_hivra_agent_last_activity", expect.objectContaining({
      p_agent_id: AGENT_ID,
      p_user_id: "user-1",
      p_throttle_seconds: 900,
    }));
  });

  it("is idempotent when first_usage_at was already stamped", async () => {
    const selectMock = jest.fn(async () => ({ data: [], error: null }));
    const isMock = jest.fn(() => ({ select: selectMock }));
    const eq2Mock = jest.fn(() => ({ is: isMock }));
    const eq1Mock = jest.fn(() => ({ eq: eq2Mock }));
    const updateMock = jest.fn(() => ({ eq: eq1Mock }));
    mockSupabaseFrom.mockReturnValue({ update: updateMock });

    const response = await POST(makeRequest() as never, {
      params: Promise.resolve({ id: AGENT_ID }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, data: { stamped: false } });
    expect(mockSupabaseRpc).not.toHaveBeenCalled();
  });

  it("returns 404 for a malformed agent id without writing", async () => {
    const updateMock = jest.fn();
    mockSupabaseFrom.mockReturnValue({ update: updateMock });

    const response = await POST(makeRequest("agent-1") as never, {
      params: Promise.resolve({ id: "agent-1" }),
    });

    expect(response.status).toBe(404);
    expect(updateMock).not.toHaveBeenCalled();
  });
});
