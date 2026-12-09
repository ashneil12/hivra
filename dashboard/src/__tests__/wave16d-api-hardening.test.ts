/**
 * @jest-environment node
 */
import { NextRequest } from "next/server";

const mockAuth = jest.fn();
jest.mock("@clerk/nextjs/server", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

const mockOpenClaudeSandboxTerminal = jest.fn();
jest.mock("@/lib/hivra/gvisor-computer-service", () => ({
  GvisorComputerError: class GvisorComputerError extends Error {
    code: string;
    constructor(msg: string, code: string) {
      super(msg);
      this.code = code;
    }
  },
  openClaudeSandboxTerminal: (...args: unknown[]) => mockOpenClaudeSandboxTerminal(...args),
}));

jest.mock("@/app/api/infrastructure/connections/request-security", () => ({
  isSameOriginMutationRequest: () => true,
}));

jest.mock("@/lib/authenticated-rate-limit", () => ({
  enforceAuthenticatedRouteRateLimit: () => null,
}));

const mockListComputerExports = jest.fn();
jest.mock("@/lib/hivra/computer-export/service", () => ({
  listComputerExports: (...args: unknown[]) => mockListComputerExports(...args),
  requestComputerExport: jest.fn(),
  ComputerExportError: class ComputerExportError extends Error {
    status = 400;
  },
}));

import { POST as postGvisorTerminal } from "@/app/api/hivra/agents/[id]/gvisor/terminal/route";
import { GET as getComputerExports } from "@/app/api/hivra/computer-export/route";

describe("Wave 16d API security hardening", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuth.mockResolvedValue({ userId: "user-123" });
  });

  test("gvisor/terminal rejects non-https or malformed origin (prevents CSP/form injection)", async () => {
    mockOpenClaudeSandboxTerminal.mockResolvedValueOnce({
      origin: "https://evil.test; script-src 'unsafe-inline'",
      token: "tok-1",
    });
    const req = new NextRequest("https://example.test/api/hivra/agents/ag-1/gvisor/terminal", {
      method: "POST",
    });
    const res = await postGvisorTerminal(req, { params: Promise.resolve({ id: "ag-1" }) });
    expect(res.status).toBe(502);
  });

  test("gvisor/terminal HTML-escapes token attribute to prevent markup injection", async () => {
    mockOpenClaudeSandboxTerminal.mockResolvedValueOnce({
      origin: "https://sandbox.example.test",
      token: 'abc"><script>alert(1)</script>',
    });
    const req = new NextRequest("https://example.test/api/hivra/agents/ag-1/gvisor/terminal", {
      method: "POST",
    });
    const res = await postGvisorTerminal(req, { params: Promise.resolve({ id: "ag-1" }) });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(res.headers.get("content-security-policy")).toContain("form-action https://sandbox.example.test;");
  });

  test("hivra/computer-export sets Cache-Control: no-store on responses", async () => {
    mockListComputerExports.mockResolvedValueOnce([]);
    const req = new NextRequest("https://example.test/api/hivra/computer-export");
    const res = await getComputerExports(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});
