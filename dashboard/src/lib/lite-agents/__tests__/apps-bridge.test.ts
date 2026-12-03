import {
  executeLiteComposioTool,
  getLiteUserAppsStatus,
  normalizeToolSlug,
  normalizeToolkitSlug,
  requestLiteComposioConnectLink,
  searchLiteComposioTools,
} from "../apps-bridge";

function sseToolResult(payload: unknown): Response {
  const envelope = {
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
  };
  return new Response(`data: ${JSON.stringify(envelope)}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("lite-agents BYO Composio apps bridge", () => {
  it("validates toolkit slugs and tool slugs strictly", () => {
    expect(normalizeToolkitSlug("PostHog")).toBe("posthog");
    expect(normalizeToolkitSlug("google_calendar")).toBe("google_calendar");
    expect(normalizeToolkitSlug("../evil")).toBeNull();
    expect(normalizeToolSlug("gmail_send_email")).toBe("GMAIL_SEND_EMAIL");
    expect(normalizeToolSlug("bad tool!")).toBeNull();
  });

  it("reports hasKey: false cleanly when user has not connected their own Composio key", async () => {
    const status = await getLiteUserAppsStatus("user_alice", ["posthog"], {
      isEnabled: () => true,
      getKey: async () => null,
      listConnected: async () => [],
    });
    expect(status).toEqual({ ok: true, enabled: true, hasKey: false, connectedApps: [] });

    const search = await searchLiteComposioTools("user_alice", "send email", ["gmail"], {
      isEnabled: () => true,
      getKey: async () => null,
    });
    expect(search).toEqual({
      ok: false,
      status: 401,
      error: "composio_key_required",
      needsComposioKey: true,
    });

    const connect = await requestLiteComposioConnectLink("user_alice", "posthog", {
      isEnabled: () => true,
      getKey: async () => null,
    });
    expect(connect).toEqual({
      ok: false,
      status: 401,
      error: "composio_key_required",
      needsComposioKey: true,
    });
  });

  it("searches tools, executes an action, and initiates OAuth connect using the user's BYO key", async () => {
    const fetchFn = jest
      .fn()
      .mockResolvedValueOnce(
        sseToolResult({
          tools: [
            {
              tool_slug: "POSTHOG_LIST_INSIGHTS",
              toolkit: "posthog",
              description: "List PostHog insights",
              input_schema: { type: "object" },
            },
          ],
          toolkit_connection_statuses: { posthog: "active", gmail: "initiated" },
        }),
      )
      .mockResolvedValueOnce(sseToolResult({ results: [{ id: 1, name: "Signup Funnel" }] }));

    const search = await searchLiteComposioTools("user_alice", "check posthog funnel", ["posthog"], {
      isEnabled: () => true,
      getKey: async () => "ck_test_user_key",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(search.ok).toBe(true);
    if (search.ok) {
      expect(search.tools[0].slug).toBe("POSTHOG_LIST_INSIGHTS");
      expect(search.connectedToolkits).toEqual(["posthog"]);
    }

    const exec = await executeLiteComposioTool(
      "user_alice",
      "POSTHOG_LIST_INSIGHTS",
      { limit: 5 },
      {
        isEnabled: () => true,
        getKey: async () => "ck_test_user_key",
        fetchFn: fetchFn as unknown as typeof fetch,
      },
    );
    expect(exec.ok).toBe(true);
    if (exec.ok) {
      expect(exec.toolSlug).toBe("POSTHOG_LIST_INSIGHTS");
      expect(exec.output).toContain("Signup Funnel");
      expect(exec.truncated).toBe(false);
    }

    const link = await requestLiteComposioConnectLink("user_alice", "posthog", {
      isEnabled: () => true,
      getKey: async () => "ck_test_user_key",
      initiateConnect: async () => ({
        ok: true,
        redirectUrl: "https://connect.composio.dev/link/lk_test123",
      }),
    });
    expect(link).toEqual({
      ok: true,
      toolkitSlug: "posthog",
      redirectUrl: "https://connect.composio.dev/link/lk_test123",
    });
  });

  it("handles rejected BYO keys (401) and truncates oversized tool output", async () => {
    const rejected = await executeLiteComposioTool("user_alice", "GMAIL_LIST_MESSAGES", {}, {
      isEnabled: () => true,
      getKey: async () => "ck_revoked",
      fetchFn: jest.fn().mockResolvedValueOnce(new Response("unauthorized", { status: 401 })) as unknown as typeof fetch,
    });
    expect(rejected).toEqual({ ok: false, status: 401, error: "composio_key_rejected" });

    const huge = await executeLiteComposioTool("user_alice", "GMAIL_LIST_MESSAGES", {}, {
      isEnabled: () => true,
      getKey: async () => "ck_valid",
      fetchFn: jest.fn().mockResolvedValueOnce(sseToolResult({ blob: "a".repeat(15000) })) as unknown as typeof fetch,
    });
    expect(huge.ok).toBe(true);
    if (huge.ok) {
      expect(huge.truncated).toBe(true);
      expect(huge.output.length).toBeLessThan(10_100);
    }
  });
});
