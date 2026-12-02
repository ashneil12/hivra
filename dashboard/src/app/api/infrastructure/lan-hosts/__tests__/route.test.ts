import { NextRequest } from "next/server";

import { GET, POST } from "../route";
import { DELETE, PATCH } from "../[id]/route";
import { GET as commandsGET, POST as commandsPOST } from "../[id]/commands/route";
import { POST as pollPOST } from "../poll/route";
import { POST as resultPOST } from "../commands/[commandId]/result/route";
import { POST as heartbeatPOST } from "../heartbeat/route";
import { POST as discoverPOST } from "../discover/route";
import { POST as pairPOST } from "../pair/route";
import { POST as claimTokenPOST } from "../claim-token/route";
import { POST as claimPOST } from "../claim/route";

const mockAuth = jest.fn();
const mockListLanHostNodes = jest.fn();
const mockRegisterLanHostNode = jest.fn();
const mockDeleteLanHostNode = jest.fn();
const mockRecordLanHostHeartbeat = jest.fn();
const mockProbeLanHostsFromControlPlane = jest.fn();
const mockPairLanHostFromControlPlane = jest.fn();
const mockCreateLanHostClaimToken = jest.fn();
const mockClaimLanHostWithToken = jest.fn();
const mockUpdateLanHostSettings = jest.fn();
const mockListLanHostCommands = jest.fn();
const mockQueueLanHostCommand = jest.fn();
const mockPollLanHostCommand = jest.fn();
const mockCompleteLanHostCommand = jest.fn();

jest.mock("@clerk/nextjs/server", () => ({
  auth: () => mockAuth(),
}));

jest.mock("@/lib/self-host/config", () => ({
  isLocalAuthMode: () => true,
}));

jest.mock("@/lib/infrastructure/lan-hosts", () => {
  const actual = jest.requireActual("@/lib/infrastructure/lan-hosts");
  return {
    ...actual,
    listLanHostNodes: (...args: unknown[]) => mockListLanHostNodes(...args),
    registerLanHostNode: (...args: unknown[]) => mockRegisterLanHostNode(...args),
    deleteLanHostNode: (...args: unknown[]) => mockDeleteLanHostNode(...args),
    recordLanHostHeartbeat: (...args: unknown[]) => mockRecordLanHostHeartbeat(...args),
    probeLanHostsFromControlPlane: (...args: unknown[]) =>
      mockProbeLanHostsFromControlPlane(...args),
    pairLanHostFromControlPlane: (...args: unknown[]) =>
      mockPairLanHostFromControlPlane(...args),
    createLanHostClaimToken: (...args: unknown[]) =>
      mockCreateLanHostClaimToken(...args),
    claimLanHostWithToken: (...args: unknown[]) =>
      mockClaimLanHostWithToken(...args),
    updateLanHostSettings: (...args: unknown[]) =>
      mockUpdateLanHostSettings(...args),
    listLanHostCommands: (...args: unknown[]) =>
      mockListLanHostCommands(...args),
    queueLanHostCommand: (...args: unknown[]) =>
      mockQueueLanHostCommand(...args),
    pollLanHostCommand: (...args: unknown[]) =>
      mockPollLanHostCommand(...args),
    completeLanHostCommand: (...args: unknown[]) =>
      mockCompleteLanHostCommand(...args),
  };
});

describe("LAN hosts API routes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("GET /api/infrastructure/lan-hosts rejects unauthenticated requests", async () => {
    mockAuth.mockResolvedValue({ userId: null });
    const res = await GET();
    expect(res.status).toBe(401);
  });

  it("GET /api/infrastructure/lan-hosts returns paired hosts for authenticated user", async () => {
    mockAuth.mockResolvedValue({ userId: "user_1" });
    mockListLanHostNodes.mockResolvedValue([
      {
        id: "00000000-0000-4000-8000-000000000001",
        nodeId: "node-1",
        name: "Spare Laptop",
        hostname: "spare",
        platform: "windows",
        arch: "x64",
        lanAddresses: ["192.168.1.42"],
        daemonPort: 41235,
        sshPort: 22,
        capabilities: { lidClosedAwake: true },
        status: "online",
        lastSeenAt: "2026-12-02T00:00:00.000Z",
        pairedAt: "2026-12-02T00:00:00.000Z",
      },
    ]);

    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.hosts).toHaveLength(1);
    expect(body.data.localDiscoverySupported).toBe(true);
  });

  it("POST /api/infrastructure/lan-hosts accepts CLI bearer auth without Origin header", async () => {
    mockAuth.mockResolvedValue({ userId: "user_1" });
    mockRegisterLanHostNode.mockResolvedValue({
      host: { id: "00000000-0000-4000-8000-000000000001", nodeId: "node-1" },
      heartbeatToken: "hvn_test_token",
    });

    const req = new NextRequest("http://127.0.0.1:3000/api/infrastructure/lan-hosts", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sh_session_token",
      },
      body: JSON.stringify({
        nodeId: "node-1",
        name: "Spare Laptop",
        hostname: "spare",
        platform: "windows",
        arch: "x64",
        lanAddresses: ["192.168.1.42"],
        daemonPort: 41235,
        sshPort: 22,
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.heartbeatToken).toBe("hvn_test_token");
  });

  it("DELETE /api/infrastructure/lan-hosts/[id] revokes a host", async () => {
    mockAuth.mockResolvedValue({ userId: "user_1" });
    mockDeleteLanHostNode.mockResolvedValue(true);

    const req = new NextRequest(
      "http://127.0.0.1:3000/api/infrastructure/lan-hosts/00000000-0000-4000-8000-000000000001",
      {
        method: "DELETE",
        headers: {
          host: "127.0.0.1:3000",
          origin: "http://127.0.0.1:3000",
          "sec-fetch-site": "same-origin",
        },
      },
    );
    const res = await DELETE(req, {
      params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }),
    });
    expect(res.status).toBe(200);
  });

  it("POST /api/infrastructure/lan-hosts/heartbeat requires a node bearer token", async () => {
    const req = new NextRequest(
      "http://127.0.0.1:3000/api/infrastructure/lan-hosts/heartbeat",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nodeId: "node-1" }),
      },
    );
    const res = await heartbeatPOST(req);
    expect(res.status).toBe(401);
  });

  it("POST /api/infrastructure/lan-hosts/heartbeat updates an active host", async () => {
    mockRecordLanHostHeartbeat.mockResolvedValue({
      ok: true,
      id: "00000000-0000-4000-8000-000000000001",
    });

    const req = new NextRequest(
      "http://127.0.0.1:3000/api/infrastructure/lan-hosts/heartbeat",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer hvn_valid_token",
        },
        body: JSON.stringify({ nodeId: "node-1", lanAddresses: ["192.168.1.42"] }),
      },
    );
    const res = await heartbeatPOST(req);
    expect(res.status).toBe(200);
  });

  it("POST /api/infrastructure/lan-hosts/discover returns discovered hosts", async () => {
    mockAuth.mockResolvedValue({ userId: "user_1" });
    mockProbeLanHostsFromControlPlane.mockResolvedValue({
      supported: true,
      hosts: [
        {
          nodeId: "node-lan-1",
          name: "Spare Windows",
          hostname: "spare-win",
          platform: "windows",
          arch: "x64",
          address: "192.168.1.42",
          daemonPort: 41235,
          sshPort: 22,
          pairingHint: "AB***34",
          capabilities: { lidClosedAwake: true },
        },
      ],
    });

    const req = new NextRequest(
      "http://127.0.0.1:3000/api/infrastructure/lan-hosts/discover",
      {
        method: "POST",
        headers: {
          host: "127.0.0.1:3000",
          origin: "http://127.0.0.1:3000",
          "sec-fetch-site": "same-origin",
        },
      },
    );
    const res = await discoverPOST(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.hosts).toHaveLength(1);
  });

  it("POST /api/infrastructure/lan-hosts/pair pairs a discovered LAN host", async () => {
    mockAuth.mockResolvedValue({ userId: "user_1" });
    mockPairLanHostFromControlPlane.mockResolvedValue({
      host: {
        id: "00000000-0000-4000-8000-000000000009",
        nodeId: "node-lan-1",
        name: "Spare Windows",
      },
    });

    const req = new NextRequest(
      "http://127.0.0.1:3000/api/infrastructure/lan-hosts/pair",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "127.0.0.1:3000",
          origin: "http://127.0.0.1:3000",
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({
          address: "192.168.1.42",
          port: 41235,
          pairingCode: "ABCD-1234",
        }),
      },
    );
    const res = await pairPOST(req);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.host.nodeId).toBe("node-lan-1");
  });

  it("POST /api/infrastructure/lan-hosts/claim-token mints a 5-min join command", async () => {
    mockAuth.mockResolvedValue({ userId: "user_1" });
    mockCreateLanHostClaimToken.mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000011",
      claimToken: "hvc_test_claim_token",
      expiresAt: "2026-12-02T03:05:00.000Z",
      hostName: null,
    });

    const req = new NextRequest(
      "http://127.0.0.1:3000/api/infrastructure/lan-hosts/claim-token",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "127.0.0.1:3000",
          origin: "http://127.0.0.1:3000",
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({}),
      },
    );
    const res = await claimTokenPOST(req);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.claimToken).toBe("hvc_test_claim_token");
    expect(body.data.joinCommand).toContain("--claim-token hvc_test_claim_token");
  });

  it("POST /api/infrastructure/lan-hosts/claim rejects browser origins and redeems valid hvc_ tokens", async () => {
    const browserReq = new NextRequest(
      "http://127.0.0.1:3000/api/infrastructure/lan-hosts/claim",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example",
          authorization: "Bearer hvc_valid",
        },
        body: JSON.stringify({}),
      },
    );
    const browserRes = await claimPOST(browserReq);
    expect(browserRes.status).toBe(403);

    mockClaimLanHostWithToken.mockResolvedValue({
      host: { id: "00000000-0000-4000-8000-000000000012", nodeId: "node-cloud-1" },
      heartbeatToken: "hvn_issued_over_https",
    });

    const hostReq = new NextRequest(
      "http://127.0.0.1:3000/api/infrastructure/lan-hosts/claim",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer hvc_valid_token",
        },
        body: JSON.stringify({
          nodeId: "node-cloud-1",
          name: "Spare Windows",
          hostname: "spare-win",
          platform: "windows",
          arch: "x64",
          lanAddresses: ["192.168.1.42"],
          daemonPort: 41235,
          sshPort: 22,
        }),
      },
    );
    const hostRes = await claimPOST(hostReq);
    expect(hostRes.status).toBe(201);
    const hostBody = await hostRes.json();
    expect(hostBody.data.heartbeatToken).toBe("hvn_issued_over_https");
  });

  it("PATCH /api/infrastructure/lan-hosts/[id] updates host Customize settings", async () => {
    mockAuth.mockResolvedValue({ userId: "user_1" });
    mockUpdateLanHostSettings.mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000001",
      settings: { allowRemoteCommands: false },
    });

    const req = new NextRequest(
      "http://127.0.0.1:3000/api/infrastructure/lan-hosts/00000000-0000-4000-8000-000000000001",
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          host: "127.0.0.1:3000",
          origin: "http://127.0.0.1:3000",
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({ allowRemoteCommands: false }),
      },
    );
    const res = await PATCH(req, {
      params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }),
    });
    expect(res.status).toBe(200);
  });

  it("GET and POST /api/infrastructure/lan-hosts/[id]/commands list and queue commands", async () => {
    mockAuth.mockResolvedValue({ userId: "user_1" });
    mockListLanHostCommands.mockResolvedValue([
      { id: "00000000-0000-4000-8000-000000000040", kind: "shell", command: "uname -a", status: "completed" },
    ]);
    mockQueueLanHostCommand.mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000041",
      kind: "shell",
      command: "docker ps",
      status: "queued",
    });

    const getReq = new NextRequest(
      "http://127.0.0.1:3000/api/infrastructure/lan-hosts/00000000-0000-4000-8000-000000000001/commands",
    );
    const getRes = await commandsGET(getReq, {
      params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }),
    });
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.data.commands).toHaveLength(1);

    const postReq = new NextRequest(
      "http://127.0.0.1:3000/api/infrastructure/lan-hosts/00000000-0000-4000-8000-000000000001/commands",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer sh_cli_token",
        },
        body: JSON.stringify({ kind: "shell", command: "docker ps" }),
      },
    );
    const postRes = await commandsPOST(postReq, {
      params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }),
    });
    expect(postRes.status).toBe(201);
  });

  it("POST /poll and /commands/[commandId]/result reject browser origins and accept host hvn_ tokens", async () => {
    const browserPoll = new NextRequest("http://127.0.0.1:3000/api/infrastructure/lan-hosts/poll", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
        authorization: "Bearer hvn_valid",
      },
      body: JSON.stringify({ nodeId: "node-1" }),
    });
    expect((await pollPOST(browserPoll)).status).toBe(403);

    mockPollLanHostCommand.mockResolvedValue({
      ok: true,
      hostId: "00000000-0000-4000-8000-000000000001",
      settings: { allowRemoteCommands: true },
      command: { id: "00000000-0000-4000-8000-000000000041", kind: "shell", command: "uname -a" },
    });

    const hostPoll = new NextRequest("http://127.0.0.1:3000/api/infrastructure/lan-hosts/poll", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer hvn_valid_token",
      },
      body: JSON.stringify({ nodeId: "node-1" }),
    });
    expect((await pollPOST(hostPoll)).status).toBe(200);

    mockCompleteLanHostCommand.mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000041",
      status: "completed",
      stdout: "Linux\n",
    });

    const resultReq = new NextRequest(
      "http://127.0.0.1:3000/api/infrastructure/lan-hosts/commands/00000000-0000-4000-8000-000000000041/result",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer hvn_valid_token",
        },
        body: JSON.stringify({ status: "completed", exitCode: 0, stdout: "Linux\n", stderr: "" }),
      },
    );
    expect(
      (
        await resultPOST(resultReq, {
          params: Promise.resolve({ commandId: "00000000-0000-4000-8000-000000000041" }),
        })
      ).status,
    ).toBe(200);
  });
});
