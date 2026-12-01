jest.mock("@/lib/billing/holder-perks", () => ({ resolveHolderPerks: jest.fn() }));

const mockUpsert = jest.fn();
const mockRow = { current: null as { enabled: boolean; enrolled_at: string } | null };

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table === "hivra_lab_enrollments") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: mockRow.current, error: null }),
            }),
          }),
          upsert: (...args: unknown[]) => mockUpsert(...args),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  },
}));

import { resolveHolderPerks } from "@/lib/billing/holder-perks";
import { HIVRA_LAB_PREVIEWS, resolveHivraLabStatus, setHivraLabOptIn } from "../hivra-lab";

describe("hivra-lab", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRow.current = null;
    mockUpsert.mockResolvedValue({ error: null });
  });

  it("denies opt-in when account has neither a paid plan nor a verified holder tier", async () => {
    (resolveHolderPerks as jest.Mock).mockResolvedValue({ hivraLabEligible: false });
    const status = await resolveHivraLabStatus("user_none");
    expect(status.eligible).toBe(false);
    expect(status.enabled).toBe(false);
    expect(status.previews).toEqual(HIVRA_LAB_PREVIEWS);

    const optIn = await setHivraLabOptIn("user_none", true);
    expect(optIn.eligible).toBe(false);
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("allows eligible verified holders and paid plans to opt in and persists row", async () => {
    (resolveHolderPerks as jest.Mock).mockResolvedValue({ hivraLabEligible: true });
    const result = await setHivraLabOptIn("user_holder", true);
    expect(result.eligible).toBe(true);
    expect(result.enabled).toBe(true);
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: "user_holder", enabled: true }),
      { onConflict: "user_id" },
    );

    mockRow.current = { enabled: true, enrolled_at: "2026-12-01T19:00:00Z" };
    const loaded = await resolveHivraLabStatus("user_holder");
    expect(loaded.enabled).toBe(true);
    expect(loaded.previews.every((p) => p.status === "Private preview")).toBe(true);
  });
});
