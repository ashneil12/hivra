import {
  expandOAuthScopesToCliScopes,
  isValidOAuthRedirectUri,
  normalizeOAuthScopes,
} from "../oauth";

describe("MCP OAuth 2.1 helpers", () => {
  it("validates https and loopback redirect URIs and rejects unsafe schemes", () => {
    expect(isValidOAuthRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(isValidOAuthRedirectUri("http://127.0.0.1:8765/callback")).toBe(true);
    expect(isValidOAuthRedirectUri("http://localhost:3333/cb")).toBe(true);
    expect(isValidOAuthRedirectUri("http://evil.example.com/cb")).toBe(false);
    expect(isValidOAuthRedirectUri("javascript:alert(1)")).toBe(false);
    expect(isValidOAuthRedirectUri("https://app.example.com/cb#frag")).toBe(false);
    expect(isValidOAuthRedirectUri("https://user@evil.example/cb")).toBe(false);
    expect(isValidOAuthRedirectUri("https://user:pass@evil.example/cb")).toBe(false);
  });

  it("normalizes and expands OAuth scopes onto CLI hub scopes", () => {
    expect(normalizeOAuthScopes("")).toEqual(["hub:read"]);
    expect(normalizeOAuthScopes("hub:exec")).toEqual(["hub:read", "hub:write", "hub:exec"]);

    const readCli = expandOAuthScopesToCliScopes(["hub:read"]);
    expect(readCli).toContain("hosts:read");
    expect(readCli).not.toContain("computers:exec");

    const execCli = expandOAuthScopesToCliScopes(["hub:read", "hub:write", "hub:exec"]);
    expect(execCli).toContain("computers:exec");
    expect(execCli).toContain("secrets:write");
  });
});
