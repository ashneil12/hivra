import { NextRequest } from "next/server";
import { inspectChatReadiness } from "@/lib/hivra/chat-readiness";

jest.mock("@clerk/nextjs/server", () => ({
  auth: jest.fn(async () => ({ userId: "user_1" })),
  currentUser: jest.fn(async () => null),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: null,
}));

jest.mock("@/lib/logger", () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

describe("Wave 27b workspace-cloud CSRF, account/mobile no-store, and chat-readiness hardening", () => {
  const crossOrigin = { origin: "https://evil.example.com", "content-type": "application/json" };

  it("blocks cross-origin CSRF on workspace-cloud mutation routes with 403 + no-store", async () => {
    const applyModel = await import("@/app/api/workspace-cloud/apply-model/route");
    const r1 = await applyModel.POST(new NextRequest("https://app.example.com/api/workspace-cloud/apply-model", { method: "POST", headers: crossOrigin, body: "{}" }));
    expect(r1.status).toBe(403);
    expect(r1.headers.get("cache-control")).toBe("no-store");

    const handoff = await import("@/app/api/workspace-cloud/handoff/route");
    const r2 = await handoff.POST(new NextRequest("https://app.example.com/api/workspace-cloud/handoff", { method: "POST", headers: crossOrigin, body: "{}" }));
    expect(r2.status).toBe(403);
    expect(r2.headers.get("cache-control")).toBe("no-store");

    const instances = await import("@/app/api/workspace-cloud/instances/route");
    const r3 = await instances.POST(new NextRequest("https://app.example.com/api/workspace-cloud/instances", { method: "POST", headers: crossOrigin, body: "{}" }));
    expect(r3.status).toBe(403);
    expect(r3.headers.get("cache-control")).toBe("no-store");

    const instId = await import("@/app/api/workspace-cloud/instances/[id]/route");
    const r4 = await instId.PATCH(
      new NextRequest("https://app.example.com/api/workspace-cloud/instances/11111111-1111-4111-8111-111111111111", { method: "PATCH", headers: crossOrigin, body: "{}" }),
      { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) },
    );
    expect(r4.status).toBe(403);
    expect(r4.headers.get("cache-control")).toBe("no-store");

    const r5 = await instId.DELETE(
      new NextRequest("https://app.example.com/api/workspace-cloud/instances/11111111-1111-4111-8111-111111111111", { method: "DELETE", headers: crossOrigin }),
      { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) },
    );
    expect(r5.status).toBe(403);
    expect(r5.headers.get("cache-control")).toBe("no-store");

    const power = await import("@/app/api/workspace-cloud/instances/[id]/power/route");
    const r6 = await power.POST(
      new NextRequest("https://app.example.com/api/workspace-cloud/instances/11111111-1111-4111-8111-111111111111/power", { method: "POST", headers: crossOrigin, body: "{}" }),
      { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) },
    );
    expect(r6.status).toBe(403);
    expect(r6.headers.get("cache-control")).toBe("no-store");
  });

  it("sets Cache-Control: no-store on workspace-cloud status, account memory/shared-memory/referral, and mobile routes", async () => {
    const statusRoute = await import("@/app/api/workspace-cloud/status/route");
    expect((await statusRoute.GET()).headers.get("cache-control")).toBe("no-store");

    const acctMem = await import("@/app/api/account/memory/route");
    expect((await acctMem.GET()).headers.get("cache-control")).toBe("no-store");

    const referral = await import("@/app/api/account/referral/route");
    expect((await referral.GET()).headers.get("cache-control")).toBe("no-store");

    const sharedMem = await import("@/app/api/account/shared-memory/route");
    expect((await sharedMem.GET()).headers.get("cache-control")).toBe("no-store");

    const mobileAcct = await import("@/app/api/mobile/account/route");
    expect((await mobileAcct.DELETE(new NextRequest("https://app.example.com/api/mobile/account", { method: "DELETE" }))).headers.get("cache-control")).toBe("no-store");
  });

  it("cancels 404 body and aborts sibling nativeLogin request on early return in inspectChatReadiness", async () => {
    const cancel = jest.fn(async () => {});
    let nativeSignal: AbortSignal | undefined;
    const origFetch = global.fetch;
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/llm")) {
        return { ok: false, status: 404, body: { cancel }, json: async () => ({}) } as unknown as Response;
      }
      nativeSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    }) as unknown as typeof fetch;

    try {
      const readiness = await inspectChatReadiness("https://box.example.com", "codex", "tok");
      expect(readiness).toBe("upgrade_required");
      expect(cancel).toHaveBeenCalled();
      expect(nativeSignal?.aborted).toBe(true);
    } finally {
      global.fetch = origFetch;
    }
  });
});
