/** @jest-environment node */
/**
 * Pure-fiat geo-firewall test for `/hivra.txt`.
 * Mirrors `/llms.txt/__tests__/route.geo.test.ts`: `/hivra.txt` must NEVER
 * emit token or crypto copy regardless of `cf-ipcountry`, `x-vercel-ip-country`,
 * or `HIVRA_NEW_TOKEN_SURFACES`.
 */
import { NextRequest } from "next/server";

jest.mock("@/lib/hivra/paid-kvm-sleep-availability", () => ({
  paidKvmSleepAvailable: jest.fn(async () => false),
}));

import { GET } from "../route";

const TOKEN_WORDS = /\$HIVRA|\$HermesOS|tokenomics|\btokens?\b|\bBankr\b/i;

const originalTokenSurfaces = process.env.HIVRA_NEW_TOKEN_SURFACES;

afterEach(() => {
  if (originalTokenSurfaces === undefined) delete process.env.HIVRA_NEW_TOKEN_SURFACES;
  else process.env.HIVRA_NEW_TOKEN_SURFACES = originalTokenSurfaces;
});

describe("/hivra.txt pure-fiat geo firewall", () => {
  it("contains zero token/crypto references across all countries and flag states", async () => {
    for (const flag of ["false", "true"]) {
      process.env.HIVRA_NEW_TOKEN_SURFACES = flag;
      for (const country of ["GB", "US", "FR", undefined]) {
        const headers: Record<string, string> = {
          host: "hivra.cloud",
          "x-forwarded-for": `203.0.113.${country ? country.charCodeAt(0) : 99}`,
        };
        if (country) {
          headers["cf-ipcountry"] = country;
          headers["x-vercel-ip-country"] = country;
        }
        const req = new NextRequest("https://hivra.cloud/hivra.txt", { headers });
        const res = await GET(req);
        expect(res.status).toBe(200);
        const body = await res.text();
        expect(body).not.toMatch(TOKEN_WORDS);
        expect(body).not.toContain("/TOKENOMICS.md");
        expect(body).not.toContain("/token");
      }
    }
  });
});
