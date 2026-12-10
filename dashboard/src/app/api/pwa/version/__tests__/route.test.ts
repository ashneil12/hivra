import { GET } from "../route";

describe("GET /api/pwa/version", () => {
  const originalBuildId = process.env.NEXT_PUBLIC_APP_BUILD_ID;
  const originalGeneratedAt = process.env.NEXT_PUBLIC_BUILD_GENERATED_AT;

  afterEach(() => {
    if (originalBuildId === undefined) delete process.env.NEXT_PUBLIC_APP_BUILD_ID;
    else process.env.NEXT_PUBLIC_APP_BUILD_ID = originalBuildId;

    if (originalGeneratedAt === undefined) delete process.env.NEXT_PUBLIC_BUILD_GENERATED_AT;
    else process.env.NEXT_PUBLIC_BUILD_GENERATED_AT = originalGeneratedAt;
  });

  it("returns the active app buildId with strict no-store cache headers", async () => {
    process.env.NEXT_PUBLIC_APP_BUILD_ID = "dpl_test_20261205";

    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store, no-cache, must-revalidate");
    expect(response.headers.get("CDN-Cache-Control")).toBe("no-store");
    expect(response.headers.get("Vercel-CDN-Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ buildId: "dpl_test_20261205" });
  });

  it("returns null buildId in dev mode or when unset", async () => {
    process.env.NEXT_PUBLIC_APP_BUILD_ID = "dev";
    delete process.env.NEXT_PUBLIC_BUILD_GENERATED_AT;

    const devResponse = await GET();
    await expect(devResponse.json()).resolves.toEqual({ buildId: null });

    delete process.env.NEXT_PUBLIC_APP_BUILD_ID;
    const emptyResponse = await GET();
    await expect(emptyResponse.json()).resolves.toEqual({ buildId: null });
  });
});
