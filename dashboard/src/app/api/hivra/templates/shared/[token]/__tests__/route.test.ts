import { GET } from "../route";
import { resetRateLimitStoreForTest } from "@/lib/rate-limit";

// The shared-template GET is a PUBLIC read: the unguessable 48-hex share_token
// is the access capability, so a logged-out recipient of a share link must be
// able to view the template. These tests pin that behaviour (no Clerk session
// required), that only stripped non-private shared-template data comes back,
// that responses are never cached (Cache-Control: no-store), and that bursts
// are rate-limited per client IP.

const mockGetPublicTemplateByShareToken = jest.fn();

jest.mock("@/lib/hivra/agent-templates", () => ({
  getPublicTemplateByShareToken: (...args: unknown[]) => mockGetPublicTemplateByShareToken(...args),
}));

const VALID_TOKEN = "a".repeat(48); // shape of a real 48-hex share token

function makeRequest(ip?: string) {
  const headers: Record<string, string> = { Host: "hivra.cloud" }; // no Authorization / Clerk cookie: logged-out viewer
  if (ip) headers["x-forwarded-for"] = ip;
  return new Request(`https://hivra.cloud/api/hivra/templates/shared/${VALID_TOKEN}`, {
    method: "GET",
    headers,
  });
}

function makeParams(token: string) {
  return { params: Promise.resolve({ token }) };
}

describe("GET /api/hivra/templates/shared/[token]", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetRateLimitStoreForTest();
  });

  it("returns the shared template to an UNAUTHENTICATED viewer with Cache-Control: no-store", async () => {
    // The public helper has already stripped `context` (null) and made llm_config
    // key-free; it carries no owner_user_id / PII.
    const sharedTemplate = {
      id: "11111111-1111-4111-8111-111111111111",
      slug: "forked-builder-abcd",
      type: "codex",
      name: "Forked Builder",
      goal: "build things",
      context: null,
      personality: "direct",
      emoji: "🔨",
      llm_config: { provider: "venice" },
      skills: ["web-search"],
      visibility: "public",
    };
    mockGetPublicTemplateByShareToken.mockResolvedValue(sharedTemplate);

    const response = await GET(makeRequest("203.0.113.10") as never, makeParams(VALID_TOKEN));

    // Public read succeeds with NO session — never a 401.
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.data.template).toEqual(sharedTemplate);

    // Looked up strictly BY the share token (capability), nothing else.
    expect(mockGetPublicTemplateByShareToken).toHaveBeenCalledWith(VALID_TOKEN);

    // Defense check: no private/owner data is present in the response payload.
    expect(body.data.template.context).toBeNull();
    expect(body.data.template).not.toHaveProperty("owner_user_id");
    expect(body.data.template).not.toHaveProperty("share_token");
    expect(JSON.stringify(body)).not.toContain("llm_api_key");
  });

  it("404s an unknown/revoked/private token with Cache-Control: no-store", async () => {
    mockGetPublicTemplateByShareToken.mockResolvedValue(null);

    const response = await GET(makeRequest("203.0.113.11") as never, makeParams(VALID_TOKEN));

    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/not found/i);
  });

  it("returns 500 with Cache-Control: no-store when the lookup throws", async () => {
    mockGetPublicTemplateByShareToken.mockRejectedValue(new Error("transient db failure"));

    const response = await GET(makeRequest("203.0.113.12") as never, makeParams(VALID_TOKEN));

    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("enforces per-IP rate limiting (429 + Retry-After + Cache-Control: no-store) without blocking other IPs", async () => {
    mockGetPublicTemplateByShareToken.mockResolvedValue(null);

    for (let i = 0; i < 60; i += 1) {
      const res = await GET(makeRequest("198.51.100.7") as never, makeParams(VALID_TOKEN));
      expect(res.status).toBe(404);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(mockGetPublicTemplateByShareToken).toHaveBeenCalledTimes(60);

    const limited = await GET(makeRequest("198.51.100.7") as never, makeParams(VALID_TOKEN));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Cache-Control")).toBe("no-store");
    const retryAfter = Number(limited.headers.get("Retry-After"));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(mockGetPublicTemplateByShareToken).toHaveBeenCalledTimes(60);

    // Independent client IP is not affected by the first IP's bucket.
    const otherIp = await GET(makeRequest("198.51.100.8") as never, makeParams(VALID_TOKEN));
    expect(otherIp.status).toBe(404);
    expect(otherIp.headers.get("Cache-Control")).toBe("no-store");
    expect(mockGetPublicTemplateByShareToken).toHaveBeenCalledTimes(61);
  });
});
