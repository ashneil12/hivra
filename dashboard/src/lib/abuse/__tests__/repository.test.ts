let mockFromImpl: jest.Mock;

jest.mock("@/lib/supabase", () => ({
  get supabaseAdmin() {
    return { from: (...args: unknown[]) => mockFromImpl(...args) };
  },
}));
jest.mock("@/lib/logger", () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { findOtherUserWithSatisfiedFingerprint, markCardOnFile } from "../repository";

describe("abuse repository fail-closed and collision invariants", () => {
  beforeEach(() => {
    mockFromImpl = jest.fn();
  });

  it("fails closed (throws) when findOtherUserWithSatisfiedFingerprint encounters a DB error", async () => {
    mockFromImpl.mockReturnValue({
      select: () => ({
        eq: () => ({
          not: () => ({
            neq: () => ({
              limit: () => ({
                maybeSingle: async () => ({ data: null, error: { code: "57014", message: "statement timeout" } }),
              }),
            }),
          }),
        }),
      }),
    });

    await expect(findOtherUserWithSatisfiedFingerprint("fp_123", "user_b")).rejects.toThrow("statement timeout");
  });

  it("returns { collision: true } when markCardOnFile hits unique constraint 23505", async () => {
    mockFromImpl.mockReturnValue({
      upsert: async () => ({ error: { code: "23505", message: "duplicate key value" } }),
    });

    const result = await markCardOnFile({
      userId: "user_b",
      setupIntentId: "seti_2",
      paymentMethodId: "pm_2",
      cardFingerprint: "fp_123",
      cardFunding: "credit",
    });
    expect(result).toEqual({ collision: true });
  });
});
