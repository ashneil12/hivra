import { evaluateEmergencyMitigation } from "../emergency-mitigation";

function makeRequest(method: string, headers: Record<string, string> = {}) {
  return {
    method,
    headers: new Headers(headers),
  };
}

describe("evaluateEmergencyMitigation", () => {
  it("allows normal GET and POST requests when no emergency flags are set", () => {
    expect(evaluateEmergencyMitigation(makeRequest("GET"), "/dashboard", {})).toBeNull();
    expect(evaluateEmergencyMitigation(makeRequest("POST"), "/api/hivra/agents", {})).toBeNull();
  });

  it("blocks spoofed internal Next.js middleware headers with 403", () => {
    expect(
      evaluateEmergencyMitigation(
        makeRequest("GET", { "x-middleware-subrequest": "src/proxy:src/proxy" }),
        "/dashboard",
        {},
      ),
    ).toMatchObject({ status: 403, code: "blocked_internal_header" });

    expect(
      evaluateEmergencyMitigation(
        makeRequest("GET", { "x-middleware-invoke": "1" }),
        "/api/hivra/agents",
        {},
      ),
    ).toMatchObject({ status: 403, code: "blocked_internal_header" });
  });

  it("blocks Next-Action Server Actions by default and allows opt-in override", () => {
    expect(
      evaluateEmergencyMitigation(
        makeRequest("POST", { "Next-Action": "deadbeef" }),
        "/",
        {},
      ),
    ).toMatchObject({ status: 405, code: "server_actions_disabled" });

    expect(
      evaluateEmergencyMitigation(
        makeRequest("POST", { "Next-Action": "deadbeef" }),
        "/dashboard",
        {},
      ),
    ).toMatchObject({ status: 405, code: "server_actions_disabled" });

    expect(
      evaluateEmergencyMitigation(
        makeRequest("POST", { "Next-Action": "deadbeef" }),
        "/sign-in-evil",
        {},
      ),
    ).toMatchObject({ status: 405, code: "server_actions_disabled" });

    expect(
      evaluateEmergencyMitigation(
        makeRequest("POST", { "Next-Action": "deadbeef" }),
        "/",
        { HIVRA_ALLOW_SERVER_ACTIONS: "true" },
      ),
    ).toBeNull();
  });

  it("allows Clerk auth-transition Next-Action Server Actions unless explicitly hard-disabled", () => {
    for (const authPath of [
      "/sign-in",
      "/sign-in/factor-one",
      "/sign-up",
      "/sign-up/verify-email-address",
      "/desktop/sign-in",
      "/sso-callback",
    ]) {
      expect(
        evaluateEmergencyMitigation(
          makeRequest("POST", { "Next-Action": "clerk-invalidate-cache" }),
          authPath,
          {},
        ),
      ).toBeNull();
    }

    expect(
      evaluateEmergencyMitigation(
        makeRequest("POST", { "Next-Action": "clerk-invalidate-cache" }),
        "/sign-in",
        { HIVRA_ALLOW_SERVER_ACTIONS: "false" },
      ),
    ).toMatchObject({ status: 405, code: "server_actions_disabled" });
  });

  it("blocks configured emergency paths including sub-paths and percent-encoded variants without over-matching siblings", () => {
    const env = { HIVRA_EMERGENCY_BLOCKED_PATHS: "/api/foo, /admin/debug/" };

    expect(evaluateEmergencyMitigation(makeRequest("GET"), "/api/foo", env)).toMatchObject({
      status: 503,
      code: "emergency_path_blocked",
      retryAfter: "300",
    });
    expect(evaluateEmergencyMitigation(makeRequest("POST"), "/api/foo/bar", env)).toMatchObject({
      status: 503,
      code: "emergency_path_blocked",
    });
    expect(evaluateEmergencyMitigation(makeRequest("GET"), "/%61pi/foo/bar", env)).toMatchObject({
      status: 503,
      code: "emergency_path_blocked",
    });
    expect(evaluateEmergencyMitigation(makeRequest("GET"), "/API/FOO", env)).toMatchObject({
      status: 503,
      code: "emergency_path_blocked",
    });
    expect(evaluateEmergencyMitigation(makeRequest("GET"), "/api/foobar", env)).toBeNull();
    expect(evaluateEmergencyMitigation(makeRequest("GET"), "/dashboard", env)).toBeNull();
  });

  it("ignores bare root slash in HIVRA_EMERGENCY_BLOCKED_PATHS to prevent accidental site-wide outage", () => {
    const env = { HIVRA_EMERGENCY_BLOCKED_PATHS: "/, , /api/blocked" };
    expect(evaluateEmergencyMitigation(makeRequest("GET"), "/dashboard", env)).toBeNull();
    expect(evaluateEmergencyMitigation(makeRequest("GET"), "/api/blocked", env)).toMatchObject({
      status: 503,
      code: "emergency_path_blocked",
    });
  });

  it("blocks requests matching HIVRA_EMERGENCY_BLOCKED_HEADERS by presence or substring", () => {
    const env = {
      HIVRA_EMERGENCY_BLOCKED_HEADERS: "x-exploit-probe, x-custom-proto=malicious",
    };

    expect(
      evaluateEmergencyMitigation(makeRequest("GET", { "X-Exploit-Probe": "1" }), "/", env),
    ).toMatchObject({ status: 403, code: "emergency_header_blocked" });

    expect(
      evaluateEmergencyMitigation(
        makeRequest("GET", { "x-custom-proto": "v1-MALICIOUS-payload" }),
        "/",
        env,
      ),
    ).toMatchObject({ status: 403, code: "emergency_header_blocked" });

    expect(
      evaluateEmergencyMitigation(
        makeRequest("GET", { "x-custom-proto": "benign" }),
        "/",
        env,
      ),
    ).toBeNull();
  });

  it("enforces HIVRA_EMERGENCY_READ_ONLY on state-changing methods while allowing reads and allowlisted paths", () => {
    const env = {
      HIVRA_EMERGENCY_READ_ONLY: "true",
      HIVRA_EMERGENCY_READ_ONLY_ALLOWLIST: "/api/webhooks/stripe",
    };

    expect(evaluateEmergencyMitigation(makeRequest("GET"), "/api/hivra/agents", env)).toBeNull();
    expect(evaluateEmergencyMitigation(makeRequest("HEAD"), "/api/hivra/agents", env)).toBeNull();
    expect(evaluateEmergencyMitigation(makeRequest("OPTIONS"), "/api/hivra/agents", env)).toBeNull();
    expect(evaluateEmergencyMitigation(makeRequest("POST"), "/api/health", env)).toBeNull();
    expect(
      evaluateEmergencyMitigation(makeRequest("POST"), "/api/webhooks/stripe", env),
    ).toBeNull();

    expect(evaluateEmergencyMitigation(makeRequest("POST"), "/api/hivra/agents", env)).toMatchObject(
      { status: 503, code: "emergency_read_only", retryAfter: "300" },
    );
    expect(
      evaluateEmergencyMitigation(makeRequest("DELETE"), "/api/hivra/agents/123", env),
    ).toMatchObject({ status: 503, code: "emergency_read_only" });
  });
});
