import {
  consumePlatformKeyDailyQuota,
  platformKeyQuotaDeniedResponse,
} from "../platform-key-quota";
import { supabaseAdmin } from "@/lib/supabase";

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: { from: jest.fn() },
}));

describe("platform-key-quota", () => {
  const mockedFrom = (supabaseAdmin as NonNullable<typeof supabaseAdmin>).from as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("inserts an archived ops_events counter row on first daily platform-key use", async () => {
    const insert = jest.fn().mockResolvedValue({ error: null });
    const selectQuery = {
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      maybeSingle: jest.fn().mockResolvedValue({ data: null, error: null }),
    };
    mockedFrom.mockImplementation(() => ({
      ...selectQuery,
      insert,
    }));

    const result = await consumePlatformKeyDailyQuota({
      scope: "openai_transcriptions",
      route: "/api/openai/transcriptions",
      userId: "user_1",
      dailyLimit: 20,
    });

    expect(result).toEqual({ allowed: true, used: 1, limit: 20 });
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "platform-key-quota",
        severity: "info",
        user_id: "user_1",
        occurrence_count: 1,
        archived_at: expect.any(String),
      }),
    );
  });

  it("increments occurrence_count via compare-and-swap when under daily limit", async () => {
    const selectQuery = {
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      maybeSingle: jest.fn().mockResolvedValue({
        data: { id: "row_1", occurrence_count: 4 },
        error: null,
      }),
    };
    const updateQuery = {
      eq: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      maybeSingle: jest.fn().mockResolvedValue({ data: { id: "row_1" }, error: null }),
    };
    const update = jest.fn().mockReturnValue(updateQuery);
    mockedFrom.mockImplementation(() => ({
      ...selectQuery,
      update,
    }));

    const result = await consumePlatformKeyDailyQuota({
      scope: "avatar_crop_suggestion",
      route: "/api/avatar-crop-suggestion",
      userId: "user_2",
      dailyLimit: 10,
    });

    expect(result).toEqual({ allowed: true, used: 5, limit: 10 });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        occurrence_count: 5,
        archived_at: expect.any(String),
      }),
    );
    expect(updateQuery.eq).toHaveBeenCalledWith("id", "row_1");
    expect(updateQuery.eq).toHaveBeenCalledWith("occurrence_count", 4);
  });

  it("denies with quota_exceeded when daily cap is reached", async () => {
    const selectQuery = {
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      maybeSingle: jest.fn().mockResolvedValue({
        data: { id: "row_1", occurrence_count: 10 },
        error: null,
      }),
    };
    mockedFrom.mockReturnValue(selectQuery);

    const result = await consumePlatformKeyDailyQuota({
      scope: "avatar_crop_suggestion",
      route: "/api/avatar-crop-suggestion",
      userId: "user_3",
      dailyLimit: 10,
    });

    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.reason).toBe("quota_exceeded");
      const res = platformKeyQuotaDeniedResponse(result, "Daily limit reached");
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    }
  });

  it("fails closed with 503 when the quota store errors", async () => {
    const selectQuery = {
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      maybeSingle: jest.fn().mockResolvedValue({
        data: null,
        error: { message: "connection timeout" },
      }),
    };
    mockedFrom.mockReturnValue(selectQuery);

    const result = await consumePlatformKeyDailyQuota({
      scope: "openai_transcriptions",
      route: "/api/openai/transcriptions",
      userId: "user_4",
      dailyLimit: 20,
    });

    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.reason).toBe("quota_store_unavailable");
      const res = platformKeyQuotaDeniedResponse(result, "Daily limit reached");
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("60");
    }
  });
});
