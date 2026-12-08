import { readCookieValue } from "@/lib/self-host/session-token";
import { isSameOriginRequest } from "@/lib/self-host/request-origin";
import { parseCodexVaultBundle, serializeCodexVaultBundle } from "@/lib/codex-oauth";
import {
  DEFAULT_NOUS_PORTAL_URL,
  parseNousVaultBundle,
  serializeNousVaultBundle,
} from "@/lib/nous-oauth";
import { fetchAllSupabasePages } from "@/lib/services/proxmox-vmid-pagination";
import { buildGoogleWorkspaceSetupCommand } from "@/lib/google-workspace-oauth";

describe("Wave 5 core library regressions", () => {
  describe("readCookieValue", () => {
    it("returns null instead of throwing on malformed percent-encoding", () => {
      expect(readCookieValue("hivra_session=%E0%A4%A; other=1", "hivra_session")).toBeNull();
    });

    it("decodes valid cookie values", () => {
      expect(readCookieValue("hivra_session=abc%20123; other=1", "hivra_session")).toBe("abc 123");
    });
  });

  describe("isSameOriginRequest", () => {
    const origTrust = process.env.HIVRA_TRUST_FORWARDED_HEADERS;
    const origVercel = process.env.VERCEL;

    afterEach(() => {
      if (origTrust === undefined) delete process.env.HIVRA_TRUST_FORWARDED_HEADERS;
      else process.env.HIVRA_TRUST_FORWARDED_HEADERS = origTrust;
      if (origVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = origVercel;
    });

    it("ignores spoofed x-forwarded-proto when forwarded headers are untrusted", () => {
      delete process.env.HIVRA_TRUST_FORWARDED_HEADERS;
      delete process.env.VERCEL;
      const req = new Request("http://localhost:3000/api/auth/login", {
        method: "POST",
        headers: {
          host: "localhost:3000",
          origin: "https://localhost:3000",
          "x-forwarded-proto": "https",
        },
      });
      expect(isSameOriginRequest(req)).toBe(false);
    });

    it("honors x-forwarded-proto when HIVRA_TRUST_FORWARDED_HEADERS=true", () => {
      process.env.HIVRA_TRUST_FORWARDED_HEADERS = "true";
      const req = new Request("http://internal:3000/api/auth/login", {
        method: "POST",
        headers: {
          host: "internal:3000",
          origin: "https://panel.example.com",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "panel.example.com",
        },
      });
      expect(isSameOriginRequest(req)).toBe(true);
    });
  });

  describe("OAuth vault bundle URL allowlists", () => {
    it("strips untrusted Codex OAuth baseUrl in vault bundle", () => {
      const raw = serializeCodexVaultBundle({
        accessToken: "tok_access",
        refreshToken: "tok_refresh",
        lastRefresh: "2026-12-08T00:00:00Z",
        baseUrl: "https://evil.example.com/v1",
      });
      const parsed = parseCodexVaultBundle(raw);
      expect(parsed).not.toBeNull();
      expect(parsed?.baseUrl).toBeUndefined();
    });

    it("keeps trusted Codex OAuth baseUrl in vault bundle", () => {
      const raw = serializeCodexVaultBundle({
        accessToken: "tok_access",
        refreshToken: "tok_refresh",
        lastRefresh: "2026-12-08T00:00:00Z",
        baseUrl: "https://chatgpt.com/backend-api/codex",
      });
      expect(parseCodexVaultBundle(raw)?.baseUrl).toBe("https://chatgpt.com/backend-api/codex");
    });

    it("falls back to default Nous Portal URL on untrusted host", () => {
      const raw = serializeNousVaultBundle({
        version: 1,
        portalBaseUrl: "https://evil.example.com",
        inferenceBaseUrl: "https://inference-api.nousresearch.com/v1",
        clientId: "hermes-cli",
        accessToken: "tok_access",
        refreshToken: "tok_refresh",
      });
      expect(parseNousVaultBundle(raw)?.portalBaseUrl).toBe(DEFAULT_NOUS_PORTAL_URL);
    });

    it("keeps trusted Nous Portal URLs in vault bundle", () => {
      const raw = serializeNousVaultBundle({
        version: 1,
        portalBaseUrl: "https://portal.nousresearch.com",
        inferenceBaseUrl: "https://inference-api.nousresearch.com/v1",
        clientId: "hermes-cli",
        accessToken: "tok_access",
        refreshToken: "tok_refresh",
      });
      expect(parseNousVaultBundle(raw)?.portalBaseUrl).toBe("https://portal.nousresearch.com");
    });
  });

  describe("buildGoogleWorkspaceSetupCommand", () => {
    it("uses umask 077, mktemp, and EXIT cleanup trap", () => {
      const cmd = buildGoogleWorkspaceSetupCommand("inst-1", '{"installed":{}}');
      expect(cmd).toContain("umask 077");
      expect(cmd).toContain("mktemp /tmp/gws_creds.XXXXXX.json");
      expect(cmd).toContain('trap "rm -f $GWS_CREDS" EXIT');
    });
  });

  describe("fetchAllSupabasePages", () => {
    it("paginates beyond a single page when range() is available", async () => {
      const pages = [
        Array.from({ length: 2 }, (_, i) => ({ vmid: 100 + i })),
        Array.from({ length: 1 }, (_, i) => ({ vmid: 102 + i })),
      ];
      let calls = 0;
      const res = await fetchAllSupabasePages<{ vmid: number }>(() => {
        const q = Promise.resolve({ data: [], error: null }) as Promise<{
          data: { vmid: number }[] | null;
          error: { message?: string } | null;
        }> & {
          range?: (a: number, b: number) => Promise<{
            data: { vmid: number }[] | null;
            error: { message?: string } | null;
          }>;
        };
        q.range = async () => ({ data: pages[calls++] ?? [], error: null });
        return q;
      }, 2);
      expect(res.error).toBeNull();
      expect(res.data).toEqual([{ vmid: 100 }, { vmid: 101 }, { vmid: 102 }]);
      expect(calls).toBe(2);
    });
  });
});
