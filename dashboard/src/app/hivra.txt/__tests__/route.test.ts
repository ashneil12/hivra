/** @jest-environment node */
import { NextRequest } from "next/server";

jest.mock("@/lib/hivra/paid-kvm-sleep-availability", () => ({
  paidKvmSleepAvailable: jest.fn(async () => false),
}));

import { paidKvmSleepAvailable } from "@/lib/hivra/paid-kvm-sleep-availability";
import { buildLlmsTxt, PUBLIC_REPOSITORY_URL } from "@/lib/llms-txt";
import { resetRateLimitStoreForTest } from "@/lib/rate-limit";
import { SITE_URL } from "@/lib/seo-urls";
import { GET, HEAD } from "../route";

const mockedPaidSleep = paidKvmSleepAvailable as jest.MockedFunction<typeof paidKvmSleepAvailable>;

let ipSeq = 10;
function nextTestIp(): string {
  ipSeq += 1;
  return `203.0.113.${ipSeq}`;
}

function makeRequest(
  url = `${SITE_URL}/hivra.txt`,
  headers: Record<string, string> = {},
) {
  return new NextRequest(url, {
    headers: {
      host: new URL(url).host,
      "x-forwarded-for": nextTestIp(),
      ...headers,
    },
  });
}

const originalAuthMode = process.env.HIVRA_AUTH_MODE;
const originalPublicAuthMode = process.env.NEXT_PUBLIC_HIVRA_AUTH_MODE;
const originalRootInstaller = process.env.HIVRA_ROOT_INSTALLER_ENABLED;
const originalTrustForwarded = process.env.HIVRA_TRUST_FORWARDED_HEADERS;
const originalVercel = process.env.VERCEL;

beforeEach(() => {
  resetRateLimitStoreForTest();
  delete process.env.HIVRA_AUTH_MODE;
  delete process.env.NEXT_PUBLIC_HIVRA_AUTH_MODE;
  delete process.env.HIVRA_ROOT_INSTALLER_ENABLED;
  delete process.env.HIVRA_TRUST_FORWARDED_HEADERS;
  delete process.env.VERCEL;
});

afterEach(() => {
  jest.clearAllMocks();
  resetRateLimitStoreForTest();
  mockedPaidSleep.mockResolvedValue(false);
  if (originalAuthMode === undefined) delete process.env.HIVRA_AUTH_MODE;
  else process.env.HIVRA_AUTH_MODE = originalAuthMode;
  if (originalPublicAuthMode === undefined) delete process.env.NEXT_PUBLIC_HIVRA_AUTH_MODE;
  else process.env.NEXT_PUBLIC_HIVRA_AUTH_MODE = originalPublicAuthMode;
  if (originalRootInstaller === undefined) delete process.env.HIVRA_ROOT_INSTALLER_ENABLED;
  else process.env.HIVRA_ROOT_INSTALLER_ENABLED = originalRootInstaller;
  if (originalTrustForwarded === undefined) delete process.env.HIVRA_TRUST_FORWARDED_HEADERS;
  else process.env.HIVRA_TRUST_FORWARDED_HEADERS = originalTrustForwarded;
  if (originalVercel === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = originalVercel;
});

describe("/hivra.txt route", () => {
  it("serves canonical SUITE_TIER_QUOTAS and honest Stage A copy with zero banned terms", async () => {
    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("vary")).toBe("Host");
    expect(res.headers.get("cache-control")).toBe(
      "public, max-age=0, s-maxage=60, stale-while-revalidate=300",
    );

    const body = await res.text();
    expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(body, "utf8")));
    expect(body).toContain("Hivra\nhttps://hivra.cloud\nUpdated:");
    expect(body).toContain("npm install -g @hivra/cli && hivra setup");
    expect(body).toContain("https://hivra.cloud/.well-known/mcp/server-card.json");
    expect(body).not.toContain("curl -fsSL https://hivra.cloud | sh");
    expect(body).toContain(PUBLIC_REPOSITORY_URL);
    expect(body).toContain("250 GB Hivra Drive");
    expect(body).toContain("1 TB Hivra Drive");
    expect(body).toContain("3 TB Hivra Drive (team drives)");
    expect(body).toContain("10 vCPU / 30 GB RAM / 250 GB SSD");
    expect(body).toContain("prepaid pay-as-you-go");
    expect(body).toContain("Hivra Design (Coming Soon)");
    expect(body).toContain("GBP 2,500");

    // Vocabulary, honesty, and marketing-copy compliance guards
    expect(body).not.toMatch(/[\u2013\u2014]/);
    expect(body).not.toMatch(/\bApache[- ]2\.0\b|\bMIT\b|\bGPL\b|\bFSL-1\.1\b|\bpublic domain\b/i);
    expect(body).not.toMatch(/\bin one click\b/i);
    expect(body).not.toMatch(/\bCalm Mode\b|Cmd\+\./i);
    expect(body).not.toMatch(/\bgVisor\b|\brunsc\b|\bhermesos\.cloud\b/i);
    expect(body).not.toMatch(/\bauto-burst\b|\bautomatic overflow\b/i);
    expect(body).not.toContain("ashneil12/hivra-cloud");
  });

  it("advertises root curl installer when HIVRA_ROOT_INSTALLER_ENABLED is true or 1", async () => {
    for (const val of ["true", "1"]) {
      process.env.HIVRA_ROOT_INSTALLER_ENABLED = val;
      const body = await (await GET(makeRequest())).text();
      expect(body).toContain("curl -fsSL https://hivra.cloud | sh");
      expect(body).toContain("https://hivra.cloud/install.sh");
    }
  });

  it("returns matching headers and Content-Length for HEAD with empty body", async () => {
    const getRes = await GET(makeRequest());
    const headRes = await HEAD(makeRequest());
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe(getRes.headers.get("content-type"));
    expect(headRes.headers.get("content-length")).toBe(getRes.headers.get("content-length"));
    expect(headRes.headers.get("cache-control")).toBe(getRes.headers.get("cache-control"));
    expect(headRes.headers.get("vary")).toBe(getRes.headers.get("vary"));
    expect(await headRes.text()).toBe("");
  });

  it("ignores untrusted x-forwarded-host when VERCEL and HIVRA_TRUST_FORWARDED_HEADERS are unset", async () => {
    const res = await GET(
      makeRequest(`${SITE_URL}/hivra.txt`, { "x-forwarded-host": "spoof.vercel.app" }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe(
      "public, max-age=0, s-maxage=60, stale-while-revalidate=300",
    );
    expect(res.headers.get("vary")).toBe("Host");
    expect(res.headers.get("x-robots-tag")).toBeNull();
  });

  it("extracts the rightmost x-forwarded-host hop and sets Vary when forwarded headers are trusted", async () => {
    process.env.HIVRA_TRUST_FORWARDED_HEADERS = "true";
    const canaryHopRes = await GET(
      makeRequest("http://127.0.0.1:3000/hivra.txt", {
        "x-forwarded-host": "attacker.example, canary.hermesos.cloud",
      }),
    );
    expect(canaryHopRes.status).toBe(200);
    expect(canaryHopRes.headers.get("cache-control")).toBe("private, no-store");
    expect(canaryHopRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(canaryHopRes.headers.get("vary")).toBe("Host, X-Forwarded-Host");

    const publicRightmostRes = await GET(
      makeRequest(`${SITE_URL}/hivra.txt`, {
        "x-forwarded-host": "spoof.vercel.app, hivra.cloud",
      }),
    );
    expect(publicRightmostRes.status).toBe(200);
    expect(publicRightmostRes.headers.get("cache-control")).toBe(
      "public, max-age=0, s-maxage=60, stale-while-revalidate=300",
    );
    expect(publicRightmostRes.headers.get("x-robots-tag")).toBeNull();
    expect(publicRightmostRes.headers.get("vary")).toBe("Host, X-Forwarded-Host");

    delete process.env.HIVRA_TRUST_FORWARDED_HEADERS;
    process.env.VERCEL = "1";
    const vercelHopRes = await GET(
      makeRequest("http://127.0.0.1:3000/hivra.txt", {
        "x-forwarded-host": "attacker.example, preview.vercel.app",
      }),
    );
    expect(vercelHopRes.status).toBe(200);
    expect(vercelHopRes.headers.get("cache-control")).toBe("private, no-store");
    expect(vercelHopRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(vercelHopRes.headers.get("vary")).toBe("Host, X-Forwarded-Host");
  });

  it("switches to private, no-store on noIndex host or dynamic paidSleep", async () => {
    const previewRes = await GET(makeRequest("https://preview.vercel.app/hivra.txt"));
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get("cache-control")).toBe("private, no-store");
    expect(previewRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    mockedPaidSleep.mockResolvedValueOnce(true);
    const sleepRes = await GET(makeRequest());
    expect(sleepRes.headers.get("cache-control")).toBe("private, no-store");
  });

  it("fails closed to paidSleep=false with private, no-store if paidKvmSleepAvailable rejects", async () => {
    mockedPaidSleep.mockRejectedValueOnce(new Error("supabase outage"));
    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = await res.text();
    expect(body).not.toContain("plus idle sleep");
  });

  it("returns 404 text/plain for GET and HEAD in standalone self-host mode", async () => {
    process.env.HIVRA_AUTH_MODE = "local";
    const getRes = await GET(makeRequest());
    const headRes = await HEAD(makeRequest());
    expect(getRes.status).toBe(404);
    expect(headRes.status).toBe(404);
    expect(getRes.headers.get("cache-control")).toBe("private, no-store");
    expect(headRes.headers.get("content-length")).toBe(getRes.headers.get("content-length"));
    expect(await headRes.text()).toBe("");
  });

  it("enforces 120 req/min/IP rate limiting with 429, Retry-After, and X-Robots-Tag on noIndex hosts", async () => {
    const ip = "198.51.100.77";
    for (let i = 0; i < 120; i += 1) {
      const ok = await GET(makeRequest("https://preview.vercel.app/hivra.txt", { "x-forwarded-for": ip }));
      expect(ok.status).toBe(200);
    }
    const blocked = await GET(makeRequest("https://preview.vercel.app/hivra.txt", { "x-forwarded-for": ip }));
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("cache-control")).toBe("private, no-store");
    expect(blocked.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    const blockedHead = await HEAD(makeRequest("https://preview.vercel.app/hivra.txt", { "x-forwarded-for": ip }));
    expect(blockedHead.status).toBe(429);
    expect(blockedHead.headers.get("content-length")).toBe(blocked.headers.get("content-length"));
    expect(await blockedHead.text()).toBe("");
  });

  it("is cross-linked from /llms.txt", () => {
    const llms = buildLlmsTxt({ siteUrl: SITE_URL });
    expect(llms).toContain(`(${SITE_URL}/hivra.txt)`);
  });
});
