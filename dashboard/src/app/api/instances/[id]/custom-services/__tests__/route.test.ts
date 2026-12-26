/** @jest-environment node */

import { NextRequest } from "next/server";

jest.mock("@clerk/nextjs/server", () => ({
  auth: jest.fn(),
}));
jest.mock("@/lib/billing/pro-tier", () => ({
  isProTierUser: jest.fn(),
}));
jest.mock("@/lib/hetzner/ssh", () => ({
  sshExec: jest.fn(),
}));
jest.mock("@/lib/services/instance-orchestrator", () => ({
  resolveInstanceIpv4: jest.fn(),
  applyLiveUpdate: jest.fn(),
}));

const mockSingle = jest.fn();
const mockUpdateEq2 = jest.fn();
const mockUpdateEq1 = jest.fn(() => ({ eq: mockUpdateEq2 }));
const mockUpdate = jest.fn(() => ({ eq: mockUpdateEq1 }));
const mockSelect = jest.fn(() => ({
  eq: jest.fn(() => ({
    eq: jest.fn(() => ({
      neq: jest.fn(() => ({ single: mockSingle })),
    })),
  })),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: jest.fn(() => ({
      select: mockSelect,
      update: mockUpdate,
    })),
  },
}));

import { auth } from "@clerk/nextjs/server";
import { isProTierUser } from "@/lib/billing/pro-tier";
import { encryptApiKey } from "@/lib/crypto";
import { createStoredCustomService } from "@/lib/custom-services";
import { sshExec } from "@/lib/hetzner/ssh";
import { applyLiveUpdate, resolveInstanceIpv4 } from "@/lib/services/instance-orchestrator";
import {
  createCustomServiceForUser,
  updateCustomServiceForUser,
} from "@/lib/services/custom-services-service";
import { GET, POST } from "../route";
import { DELETE, PATCH } from "../[serviceId]/route";

const TEST_KEY = "b".repeat(64);

function makeInstance(overrides: Record<string, unknown> = {}) {
  return {
    id: "inst-123",
    user_id: "user-1",
    name: "My Hermes",
    status: "running",
    backend: "gateway",
    provider: "openrouter",
    subdomain: "myhermes",
    gateway_url: "https://myhermes.hermesos.cloud",
    host_id: null,
    hetzner_server_id: null,
    ipv4_address: "10.241.0.44",
    api_key_encrypted: encryptApiKey("llm-key"),
    api_server_key_encrypted: encryptApiKey("master-dashboard-key"),
    honcho_api_key_encrypted: null,
    cpu_limit: 2,
    ram_limit: 4096,
    proxmox_vmid: 101,
    proxmox_node: "fixture-node",
    config: {},
    ...overrides,
  };
}

describe("/api/instances/[id]/custom-services", () => {
  const prevKey = process.env.ENCRYPTION_KEY;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = TEST_KEY;
  });

  afterAll(() => {
    if (prevKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = prevKey;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    (auth as unknown as jest.Mock).mockResolvedValue({ userId: "user-1" });
    (isProTierUser as jest.Mock).mockResolvedValue({ ok: true, tier: "operator" });
    (resolveInstanceIpv4 as jest.Mock).mockResolvedValue("10.241.0.44");
    mockUpdateEq2.mockResolvedValue({ error: null });
    (sshExec as jest.Mock).mockResolvedValue({
      ok: true,
      stdout: "SUPERVISOR_MOUNT=present\nCUSTOM_SERVICES_SYNC_OK\n",
      stderr: "",
    });
    (applyLiveUpdate as jest.Mock).mockResolvedValue({ applied: true });
  });

  it("blocks non-Pro users from creating custom services with 403", async () => {
    (isProTierUser as jest.Mock).mockResolvedValue({
      ok: false,
      tier: "credit_base",
      reason: "tier_below_pro",
    });
    const req = new NextRequest("https://hivra.cloud/api/instances/inst-123/custom-services", {
      method: "POST",
      body: JSON.stringify({ name: "Task Sync", slug: "task-sync", port: 8100 }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: "inst-123" }) });
    expect(res.status).toBe(403);
    expect(sshExec).not.toHaveBeenCalled();
  });

  it("creates a custom service, mints a one-time scoped token, and applies live without compose restart when mount is present", async () => {
    mockSingle.mockResolvedValue({ data: makeInstance(), error: null });
    const req = new NextRequest("https://hivra.cloud/api/instances/inst-123/custom-services", {
      method: "POST",
      body: JSON.stringify({
        name: "Task Sync",
        slug: "task-sync",
        port: 8100,
        startCommand: "uv run uvicorn app:app --host 0.0.0.0 --port 8100",
        workingDir: "/workspace/task-sync",
      }),
    });

    const res = await POST(req, { params: Promise.resolve({ id: "inst-123" }) });
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.success).toBe(true);
    expect(body.data.authToken).toMatch(/^hsvc_[a-f0-9]{64}$/);
    expect(body.data.endpointUrl).toBe("https://myhermes.hermesos.cloud/services/task-sync");
    expect(body.data.supervisorUpgraded).toBe(false);
    expect(applyLiveUpdate).not.toHaveBeenCalled();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });

  it("does not mutate DB when live SSH sync fails", async () => {
    mockSingle.mockResolvedValue({ data: makeInstance(), error: null });
    (sshExec as jest.Mock).mockResolvedValue({ ok: false, stdout: "", stderr: "caddy error" });

    const req = new NextRequest("https://hivra.cloud/api/instances/inst-123/custom-services", {
      method: "POST",
      body: JSON.stringify({ name: "Task Sync", slug: "task-sync", port: 8100 }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: "inst-123" }) });
    expect(res.status).toBe(502);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("auto-upgrades legacy Pro VMs via applyLiveUpdate when SUPERVISOR_MOUNT=absent and startCommand is set", async () => {
    mockSingle.mockResolvedValue({ data: makeInstance(), error: null });
    (sshExec as jest.Mock).mockResolvedValue({
      ok: true,
      stdout: "SUPERVISOR_MOUNT=absent\nCUSTOM_SERVICES_SYNC_OK\n",
      stderr: "",
    });

    const req = new NextRequest("https://hivra.cloud/api/instances/inst-123/custom-services", {
      method: "POST",
      body: JSON.stringify({
        name: "Task Sync",
        slug: "task-sync",
        port: 8100,
        startCommand: "node server.js",
      }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: "inst-123" }) });
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.data.supervisorUpgraded).toBe(true);
    expect(applyLiveUpdate).toHaveBeenCalledTimes(1);
  });

  it("rolls back DB and Caddyfile if auto-upgrade fails", async () => {
    mockSingle.mockResolvedValue({ data: makeInstance(), error: null });
    (sshExec as jest.Mock).mockResolvedValue({
      ok: true,
      stdout: "SUPERVISOR_MOUNT=absent\nCUSTOM_SERVICES_SYNC_OK\n",
      stderr: "",
    });
    (applyLiveUpdate as jest.Mock).mockResolvedValue({ applied: false, error: "update failed" });

    const req = new NextRequest("https://hivra.cloud/api/instances/inst-123/custom-services", {
      method: "POST",
      body: JSON.stringify({
        name: "Task Sync",
        slug: "task-sync",
        port: 8100,
        startCommand: "node server.js",
      }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: "inst-123" }) });
    expect(res.status).toBe(502);
    // First update wrote new config, second update rolled back to prevConfig
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(sshExec).toHaveBeenCalledTimes(2);
  });

  it("never returns plaintext or encrypted tokens on GET, rotates token on PATCH, and deletes on DELETE", async () => {
    const { stored, token } = createStoredCustomService({
      name: "Task Sync",
      slug: "task-sync",
      port: 8100,
      workingDir: "/workspace",
      enabled: true,
    });
    mockSingle.mockResolvedValue({
      data: makeInstance({ config: { customServices: [stored] } }),
      error: null,
    });

    const getRes = await GET(
      new NextRequest("https://hivra.cloud/api/instances/inst-123/custom-services"),
      { params: Promise.resolve({ id: "inst-123" }) },
    );
    const getBody = await getRes.json();
    expect(getRes.status).toBe(200);
    expect(getBody.data.services).toHaveLength(1);
    expect(JSON.stringify(getBody)).not.toContain(token);
    expect(JSON.stringify(getBody)).not.toContain(stored.authTokenEncrypted);

    const patchRes = await PATCH(
      new NextRequest(`https://hivra.cloud/api/instances/inst-123/custom-services/${stored.id}`, {
        method: "PATCH",
        body: JSON.stringify({ rotateToken: true }),
      }),
      { params: Promise.resolve({ id: "inst-123", serviceId: stored.id }) },
    );
    const patchBody = await patchRes.json();
    expect(patchRes.status).toBe(200);
    expect(patchBody.data.authToken).toMatch(/^hsvc_[a-f0-9]{64}$/);
    expect(patchBody.data.authToken).not.toBe(token);

    const restartRes = await PATCH(
      new NextRequest(`https://hivra.cloud/api/instances/inst-123/custom-services/${stored.id}`, {
        method: "PATCH",
        body: JSON.stringify({ restart: true }),
      }),
      { params: Promise.resolve({ id: "inst-123", serviceId: stored.id }) },
    );
    const restartBody = await restartRes.json();
    expect(restartRes.status).toBe(200);
    expect(restartBody.data.restarted).toBe(true);
    expect(restartBody.data.service.restartNonce).toBeTruthy();

    const delRes = await DELETE(
      new NextRequest(`https://hivra.cloud/api/instances/inst-123/custom-services/${stored.id}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: "inst-123", serviceId: stored.id }) },
    );
    expect(delRes.status).toBe(200);
  });

  it("scaffolds starter file non-destructively when scaffoldStarter is provided on POST", async () => {
    mockSingle.mockResolvedValue({ data: makeInstance(), error: null });
    (sshExec as jest.Mock).mockResolvedValue({
      ok: true,
      stdout: "STARTER_SCAFFOLDED=created\nSUPERVISOR_MOUNT=present\nCUSTOM_SERVICES_SYNC_OK\n",
      stderr: "",
    });
    const req = new NextRequest("https://hivra.cloud/api/instances/inst-123/custom-services", {
      method: "POST",
      body: JSON.stringify({
        name: "Task Sync",
        slug: "task-sync",
        port: 8100,
        startCommand: "python3 server.py",
        workingDir: "/workspace/services/task-sync",
        scaffoldStarter: "python-sqlite",
      }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: "inst-123" }) });
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(body.data.starterScaffolded).toBe("created");
    const syncCmd = (sshExec as jest.Mock).mock.calls[0][1] as string;
    expect(syncCmd).toContain("docker exec -u 1024:1024");
    expect(syncCmd).toContain("server.py");
    expect(syncCmd).toContain("[ ! -e ");
    expect(body.data.healthUrl).toBe("https://myhermes.hermesos.cloud/services/task-sync/health");
  });

  it("rejects unknown fields and non-numeric port arrays on strict schema, and rolls back VM on CAS 409 conflict", async () => {
    const badRes = await POST(
      new NextRequest("https://hivra.cloud/api/instances/inst-123/custom-services", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Tasks",
          slug: "tasks",
          port: [8100],
          extraUnexpectedField: true,
        }),
      }),
      { params: Promise.resolve({ id: "inst-123" }) },
    );
    expect(badRes.status).toBe(400);

    mockSingle.mockResolvedValueOnce({
      data: makeInstance({ updated_at: "2026-12-04T00:00:00.000Z" }),
      error: null,
    });
    mockUpdateEq2.mockReturnValueOnce({
      eq: jest.fn(() => ({
        select: jest.fn(() => ({
          maybeSingle: jest.fn().mockResolvedValue({ data: null, error: null }),
        })),
      })),
    });
    const casRes = await POST(
      new NextRequest("https://hivra.cloud/api/instances/inst-123/custom-services", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Tasks",
          slug: "tasks",
          port: 8100,
        }),
      }),
      { params: Promise.resolve({ id: "inst-123" }) },
    );
    expect(casRes.status).toBe(409);
    expect(sshExec).toHaveBeenCalledTimes(2);
  });

  it("enforces canExecuteCommands defense-in-depth in custom-services-service for startCommand, dormant enable, workingDir, and slug retargeting", async () => {
    const { stored: dormantSvc } = createStoredCustomService({
      name: "Worker",
      slug: "worker",
      port: 8100,
      startCommand: "python3 worker.py",
      workingDir: "/workspace",
      enabled: false,
    });
    const { stored: activeSvc } = createStoredCustomService({
      name: "Runner",
      slug: "runner",
      port: 8101,
      startCommand: "python3 runner.py",
      workingDir: "/workspace",
      enabled: true,
    });

    // 1. createCustomServiceForUser denies startCommand when canExecuteCommands === false
    mockSingle.mockResolvedValueOnce({ data: makeInstance(), error: null });
    const createDenied = await createCustomServiceForUser(
      "user_123",
      "inst-123",
      { name: "Shell", slug: "shell", port: 8102, startCommand: "id", enabled: true },
      { canExecuteCommands: false },
    );
    expect(createDenied).toMatchObject({ ok: false, status: 403, code: "insufficient_scope" });
    expect(sshExec).not.toHaveBeenCalled();

    // 2. updateCustomServiceForUser denies enabling a dormant service with a startCommand
    mockSingle.mockResolvedValueOnce({
      data: makeInstance({ config: { customServices: [dormantSvc] } }),
      error: null,
    });
    const enableDenied = await updateCustomServiceForUser(
      "user_123",
      "inst-123",
      dormantSvc.id,
      { enabled: true },
      { canExecuteCommands: false },
    );
    expect(enableDenied).toMatchObject({ ok: false, status: 403, code: "insufficient_scope" });
    expect(sshExec).not.toHaveBeenCalled();

    // 3. updateCustomServiceForUser denies retargeting workingDir on a service with a startCommand
    mockSingle.mockResolvedValueOnce({
      data: makeInstance({ config: { customServices: [activeSvc] } }),
      error: null,
    });
    const dirDenied = await updateCustomServiceForUser(
      "user_123",
      "inst-123",
      activeSvc.id,
      { workingDir: "/workspace/evil" },
      { canExecuteCommands: false },
    );
    expect(dirDenied).toMatchObject({ ok: false, status: 403, code: "insufficient_scope" });
    expect(sshExec).not.toHaveBeenCalled();

    // 4. updateCustomServiceForUser denies retargeting slug (HIVRA_SERVICE_DATA_DIR) on a service with a startCommand
    mockSingle.mockResolvedValueOnce({
      data: makeInstance({ config: { customServices: [activeSvc] } }),
      error: null,
    });
    const slugDenied = await updateCustomServiceForUser(
      "user_123",
      "inst-123",
      activeSvc.id,
      { slug: "runner-retargeted" },
      { canExecuteCommands: false },
    );
    expect(slugDenied).toMatchObject({ ok: false, status: 403, code: "insufficient_scope" });
    expect(sshExec).not.toHaveBeenCalled();

    // 5. Interactive Clerk session (canExecuteCommands omitted) still works
    mockSingle.mockResolvedValueOnce({ data: makeInstance(), error: null });
    const sessionAllowed = await createCustomServiceForUser("user_123", "inst-123", {
      name: "Shell",
      slug: "shell",
      port: 8102,
      startCommand: "python3 server.py",
      enabled: true,
    });
    expect(sessionAllowed.ok).toBe(true);
  });
});
