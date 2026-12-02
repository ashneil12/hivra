import { NextRequest } from "next/server";

const mockAuth = jest.fn();
const mockResolveHubUserId = jest.fn();
const mockCreateCliDeviceSession = jest.fn();
const mockApproveCliDeviceSession = jest.fn();
const mockPollCliDeviceSession = jest.fn();
const mockCreateCliExchangeCode = jest.fn();
const mockRedeemCliExchangeCode = jest.fn();
const mockListLanHostNodes = jest.fn();
const mockExecuteGvisor = jest.fn();
const mockFrom = jest.fn();

jest.mock("@clerk/nextjs/server", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

jest.mock("@/lib/infrastructure/cli-auth", () => {
  const actual = jest.requireActual("@/lib/infrastructure/cli-auth");
  return {
    ...actual,
    resolveHubUserId: (...args: unknown[]) => mockResolveHubUserId(...args),
    createCliDeviceSession: (...args: unknown[]) => mockCreateCliDeviceSession(...args),
    approveCliDeviceSession: (...args: unknown[]) => mockApproveCliDeviceSession(...args),
    pollCliDeviceSession: (...args: unknown[]) => mockPollCliDeviceSession(...args),
    createCliExchangeCode: (...args: unknown[]) => mockCreateCliExchangeCode(...args),
    redeemCliExchangeCode: (...args: unknown[]) => mockRedeemCliExchangeCode(...args),
  };
});

jest.mock("@/lib/infrastructure/lan-hosts", () => ({
  listLanHostNodes: (...args: unknown[]) => mockListLanHostNodes(...args),
}));

jest.mock("@/lib/hivra/gvisor-computer-service", () => {
  class MockGvisorComputerError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  }
  return {
    GvisorComputerError: MockGvisorComputerError,
    executeGvisorComputerCommand: (...args: unknown[]) => mockExecuteGvisor(...args),
  };
});

import { POST as postStart } from "../auth/start/route";
import { POST as postApprove } from "../auth/approve/route";
import { POST as postPoll } from "../auth/poll/route";
import { POST as postExchangeCode } from "../auth/exchange-code/route";
import { POST as postExchange } from "../auth/exchange/route";
import { GET as getComputers } from "../computers/route";
import { POST as postComputerExec } from "../computers/[id]/exec/route";
import { GvisorComputerError } from "@/lib/hivra/gvisor-computer-service";

describe("/api/cli/* routes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("rejects browser Origin on non-browser /api/cli/auth/start and issues PKCE session for CLI", async () => {
    const browserReq = new NextRequest("https://hivra.cloud/api/cli/auth/start", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://hivra.cloud" },
      body: JSON.stringify({ codeChallenge: "a".repeat(43) }),
    });
    expect((await postStart(browserReq)).status).toBe(403);

    mockCreateCliDeviceSession.mockResolvedValueOnce({
      deviceCode: "hvd_test_device_0123456789abcdef",
      userCode: "ABCD-2345",
      expiresAt: "2026-12-02T23:00:00.000Z",
      intervalSeconds: 2,
      label: "T3 Code",
    });
    const cliReq = new NextRequest("https://hivra.cloud/api/cli/auth/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ codeChallenge: "a".repeat(43), label: "T3 Code" }),
    });
    const res = await postStart(cliReq);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.userCode).toBe("ABCD-2345");
    expect(body.data.verificationUrl).toBe("https://hivra.cloud/dashboard/cli-auth?code=ABCD-2345");
  });

  it("approves device code for signed-in same-origin browser and polls to mint token", async () => {
    mockAuth.mockResolvedValueOnce({ userId: "user_1" });
    mockApproveCliDeviceSession.mockResolvedValueOnce({ ok: true, label: "T3 Code", userCode: "ABCD-2345" });

    const approveReq = new NextRequest("https://hivra.cloud/api/cli/auth/approve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://hivra.cloud",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({ userCode: "ABCD-2345" }),
    });
    const approveRes = await postApprove(approveReq);
    expect(approveRes.status).toBe(200);

    mockPollCliDeviceSession.mockResolvedValueOnce({
      status: "approved",
      token: "hvu_issued_token_12345",
      label: "T3 Code",
      scopes: ["computers:exec"],
    });
    const pollReq = new NextRequest("https://hivra.cloud/api/cli/auth/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceCode: "hvd_test_device_0123456789abcdef", codeVerifier: "b".repeat(43) }),
    });
    const pollRes = await postPoll(pollReq);
    expect(pollRes.status).toBe(200);
    expect((await pollRes.json()).data.token).toBe("hvu_issued_token_12345");
  });

  it("mints 1-click exchange code with hivra://agents/connect deep link and redeems via non-browser exchange", async () => {
    mockResolveHubUserId.mockResolvedValueOnce({ userId: "user_1", authMethod: "session" });
    mockCreateCliExchangeCode.mockResolvedValueOnce({
      code: "hvx_exchange_code_0123456789abcdef",
      expiresAt: "2026-12-02T23:05:00.000Z",
      label: "Coding Agents",
    });

    const createReq = new NextRequest("https://hivra.cloud/api/cli/auth/exchange-code", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://hivra.cloud",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({ label: "Coding Agents" }),
    });
    const createRes = await postExchangeCode(createReq);
    expect(createRes.status).toBe(200);
    const createdBody = await createRes.json();
    expect(createdBody.data.deepLinkUrl).toContain("hivra://agents/connect?hub=");
    expect(createdBody.data.code).toBe("hvx_exchange_code_0123456789abcdef");

    mockRedeemCliExchangeCode.mockResolvedValueOnce({
      ok: true,
      token: "hvu_from_exchange_12345",
      label: "Hivra Mac App",
      scopes: ["computers:exec"],
    });
    const redeemReq = new NextRequest("https://hivra.cloud/api/cli/auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "hvx_exchange_code_0123456789abcdef", label: "Hivra Mac App" }),
    });
    const redeemRes = await postExchange(redeemReq);
    expect(redeemRes.status).toBe(200);
    expect((await redeemRes.json()).data.token).toBe("hvu_from_exchange_12345");
  });

  it("lists both cloud computers and lanHosts on GET /api/cli/computers", async () => {
    mockResolveHubUserId.mockResolvedValueOnce({ userId: "user_1", authMethod: "cli_token" });
    const chain: Record<string, jest.Mock> = {};
    for (const m of ["select", "eq", "neq", "order"]) chain[m] = jest.fn(() => chain);
    chain.limit = jest.fn().mockResolvedValue({
      data: [
        {
          id: "00000000-0000-4000-8000-000000000061",
          name: "Cloud Box",
          status: "running",
          type: "gvisor",
          computer_substrate: "gvisor",
          deployment_mode: "managed",
          gvisor_sandbox_id: "sbx-1",
          cpu: 2,
          ram: 4,
          created_at: "2026-12-02T00:00:00.000Z",
        },
      ],
      error: null,
    });
    mockFrom.mockReturnValueOnce(chain);
    mockListLanHostNodes.mockResolvedValueOnce([
      { id: "00000000-0000-4000-8000-000000000062", name: "Spare Laptop", status: "online" },
    ]);

    const res = await getComputers(new NextRequest("https://hivra.cloud/api/cli/computers"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.computers).toHaveLength(1);
    expect(body.data.computers[0].execSupported).toBe(true);
    expect(body.data.lanHosts).toHaveLength(1);
  });

  it("executes argv or shell command on POST /api/cli/computers/[id]/exec and maps errors", async () => {
    mockResolveHubUserId.mockResolvedValueOnce(null);
    const unauth = await postComputerExec(
      new NextRequest("https://hivra.cloud/api/cli/computers/00000000-0000-4000-8000-000000000061/exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ command: "uname -a" }),
      }),
      { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000061" }) },
    );
    expect(unauth.status).toBe(401);

    mockResolveHubUserId.mockResolvedValueOnce({ userId: "user_1", authMethod: "cli_token" });
    mockExecuteGvisor.mockResolvedValueOnce({ exitCode: 0, stdout: "Linux\n", stderr: "" });
    const cmdReq = new NextRequest("https://hivra.cloud/api/cli/computers/00000000-0000-4000-8000-000000000061/exec", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer hvu_test_secret",
      },
      body: JSON.stringify({ command: "uname -s" }),
    });
    const okRes = await postComputerExec(cmdReq, {
      params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000061" }),
    });
    expect(okRes.status).toBe(200);
    expect(mockExecuteGvisor).toHaveBeenCalledWith(
      "user_1",
      "00000000-0000-4000-8000-000000000061",
      ["/bin/sh", "-lc", "uname -s"],
    );

    mockResolveHubUserId.mockResolvedValueOnce({ userId: "user_1", authMethod: "cli_token" });
    mockExecuteGvisor.mockRejectedValueOnce(new GvisorComputerError("not_found", "Computer not found."));
    const notFoundReq = new NextRequest("https://hivra.cloud/api/cli/computers/00000000-0000-4000-8000-000000000099/exec", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hivra-token": "hvu_test_secret",
      },
      body: JSON.stringify({ argv: ["ls", "-la"] }),
    });
    const nfRes = await postComputerExec(notFoundReq, {
      params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000099" }),
    });
    expect(nfRes.status).toBe(404);
  });
});
