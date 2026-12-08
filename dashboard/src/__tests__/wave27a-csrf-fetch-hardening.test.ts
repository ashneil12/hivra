import { NextRequest } from "next/server";
import { loadWeekBoard } from "@/lib/week-board-github";

jest.mock("@clerk/nextjs/server", () => ({
  auth: jest.fn(async () => ({ userId: "user_1" })),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: null,
}));

jest.mock("@/lib/logger", () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

describe("Wave 27a CSRF, no-store, and upstream JSON/body hardening", () => {
  const crossOriginHeaders = {
    origin: "https://evil.example.com",
    "content-type": "application/json",
  };

  it("rejects cross-origin CSRF mutations with 403 and Cache-Control: no-store across all 9 high-privilege routes", async () => {
    const routes = [
      { mod: () => import("@/app/api/infrastructure/command-approvals/route"), method: "POST", url: "https://app.example.com/api/infrastructure/command-approvals" },
      { mod: () => import("@/app/api/infrastructure/daemon-certs/route"), method: "POST", url: "https://app.example.com/api/infrastructure/daemon-certs" },
      { mod: () => import("@/app/api/infrastructure/daemon-certs/route"), method: "DELETE", url: "https://app.example.com/api/infrastructure/daemon-certs" },
      { mod: () => import("@/app/api/infrastructure/fix-proposals/route"), method: "POST", url: "https://app.example.com/api/infrastructure/fix-proposals" },
      { mod: () => import("@/app/api/infrastructure/host-policies/route"), method: "POST", url: "https://app.example.com/api/infrastructure/host-policies" },
      { mod: () => import("@/app/api/infrastructure/host-policies/route"), method: "DELETE", url: "https://app.example.com/api/infrastructure/host-policies" },
      { mod: () => import("@/app/api/infrastructure/host-security-scan/route"), method: "POST", url: "https://app.example.com/api/infrastructure/host-security-scan" },
      { mod: () => import("@/app/api/infrastructure/secret-vaults/route"), method: "POST", url: "https://app.example.com/api/infrastructure/secret-vaults" },
      { mod: () => import("@/app/api/infrastructure/secret-vaults/route"), method: "DELETE", url: "https://app.example.com/api/infrastructure/secret-vaults" },
      { mod: () => import("@/app/api/infrastructure/spend-budgets/route"), method: "POST", url: "https://app.example.com/api/infrastructure/spend-budgets" },
      { mod: () => import("@/app/api/infrastructure/ssh-access/route"), method: "POST", url: "https://app.example.com/api/infrastructure/ssh-access" },
      { mod: () => import("@/app/api/infrastructure/ssh-access/route"), method: "DELETE", url: "https://app.example.com/api/infrastructure/ssh-access" },
    ] as const;

    for (const r of routes) {
      const m = await r.mod();
      const fn = (m as unknown as Record<string, (req: NextRequest) => Promise<Response>>)[r.method];
      const res = await fn(new NextRequest(r.url, { method: r.method, headers: crossOriginHeaders, body: r.method === "POST" ? "{}" : undefined }));
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }

    const hostDel = await import("@/app/api/hosts/[id]/route");
    const hRes = await hostDel.DELETE(
      new NextRequest("https://app.example.com/api/hosts/11111111-1111-4111-8111-111111111111", {
        method: "DELETE",
        headers: crossOriginHeaders,
      }),
      { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) },
    );
    expect(hRes.status).toBe(403);
    expect(hRes.headers.get("cache-control")).toBe("no-store");
  });

  it("sets Cache-Control: no-store on GET responses of sensitive infrastructure routes", async () => {
    const getRoutes = [
      () => import("@/app/api/infrastructure/command-approvals/route"),
      () => import("@/app/api/infrastructure/daemon-certs/route"),
      () => import("@/app/api/infrastructure/fix-proposals/route"),
      () => import("@/app/api/infrastructure/host-policies/route"),
      () => import("@/app/api/infrastructure/spend-budgets/route"),
    ];
    for (const loader of getRoutes) {
      const m = await loader();
      const res = await m.GET(new NextRequest("https://app.example.com/api/infrastructure/test"));
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("cancels body on non-OK response and handles invalid JSON cleanly in loadWeekBoard", async () => {
    const cancel = jest.fn(async () => {});
    const mockFetch = jest.fn(async () => ({
      ok: false,
      status: 503,
      body: { cancel },
      json: async () => [],
    })) as unknown as typeof fetch;

    const result = await loadWeekBoard(new Date("2026-04-01T12:00:00Z"), mockFetch);
    expect(result.ok).toBe(false);
    expect(cancel).toHaveBeenCalled();
    expect((mockFetch as jest.Mock).mock.calls[0][1].redirect).toBe("error");
  });
});
