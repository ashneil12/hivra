const mockFrom = jest.fn();
const mockListLanHostNodes = jest.fn();
const mockQueueLanHostCommand = jest.fn();
const mockListLanHostCommands = jest.fn();
const mockExecuteGvisor = jest.fn();

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

jest.mock("@/lib/infrastructure/lan-hosts", () => {
  const actual = jest.requireActual("@/lib/infrastructure/lan-hosts");
  return {
    ...actual,
    listLanHostNodes: (...args: unknown[]) => mockListLanHostNodes(...args),
    queueLanHostCommand: (...args: unknown[]) => mockQueueLanHostCommand(...args),
    listLanHostCommands: (...args: unknown[]) => mockListLanHostCommands(...args),
  };
});

jest.mock("@/lib/hivra/gvisor-computer-service", () => ({
  executeGvisorComputerCommand: (...args: unknown[]) => mockExecuteGvisor(...args),
}));

import { encryptSecret } from "@/lib/crypto";
import { DEFAULT_LAN_HOST_SETTINGS, type LanHostNodeSummary } from "@/lib/infrastructure/lan-hosts";
import {
  createFleetProject,
  dispatchFleetWorkload,
  FleetChatCompletionRequestSchema,
  FleetHttpError,
  formatSecretPreview,
  isSafeHttpProxyPath,
  isValidRemotePeerTarget,
  resolveSecretsForHostExecution,
  routeFleetChatCompletion,
  selectBestFleetHost,
} from "../fleet-os";

function makeChain(result: { data: unknown; error: unknown }) {
  const chain: Record<string, jest.Mock> = {};
  const self = () => chain;
  for (const m of ["select", "insert", "update", "upsert", "delete", "eq", "neq", "in", "not", "is", "order", "limit"]) {
    chain[m] = jest.fn(self);
  }
  chain.then = jest.fn((resolve: (v: unknown) => void) => Promise.resolve(result).then(resolve));
  chain.single = jest.fn(() => Promise.resolve(result));
  chain.maybeSingle = jest.fn(() => Promise.resolve(result));
  return chain;
}

function makeHost(overrides: Partial<LanHostNodeSummary> = {}): LanHostNodeSummary {
  return {
    id: "00000000-0000-4000-8000-000000000301",
    nodeId: "node-1",
    name: "linux-machine",
    hostname: "linux.local",
    platform: "linux",
    arch: "x64",
    lanAddresses: ["192.168.1.20"],
    daemonPort: 45821,
    sshPort: 22,
    sshHostFingerprintSha256: null,
    capabilities: { cpuCores: 16, memoryGb: 64 },
    settings: { ...DEFAULT_LAN_HOST_SETTINGS, machineRole: "main-hub" },
    status: "online",
    lastSeenAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("Fleet OS service", () => {
  const origKey = process.env.ENCRYPTION_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ENCRYPTION_KEY = "a".repeat(64);
  });

  afterAll(() => {
    process.env.ENCRYPTION_KEY = origKey;
  });

  it("selectBestFleetHost ranks preferred role, GPU, and RAM while skipping offline or paused hosts", () => {
    const offlineLaptop = makeHost({ id: "00000000-0000-4000-8000-000000000302", name: "linux-framework", status: "offline" });
    const pausedHost = makeHost({
      id: "00000000-0000-4000-8000-000000000303",
      name: "paused-box",
      settings: { ...DEFAULT_LAN_HOST_SETTINGS, allowAgents: false },
    });
    const gpuHub = makeHost({
      id: "00000000-0000-4000-8000-000000000304",
      name: "gpu-hub",
      capabilities: { cpuCores: 16, memoryGb: 64, gpu: { vendor: "nvidia", name: "RTX 4090", vramGb: 24 } },
      settings: { ...DEFAULT_LAN_HOST_SETTINGS, machineRole: "main-hub" },
    });
    const picked = selectBestFleetHost([offlineLaptop, pausedHost, gpuHub], { preferredRole: "main-hub", requireGpu: true });
    expect(picked?.id).toBe(gpuHub.id);
    expect(selectBestFleetHost([offlineLaptop, pausedHost], {})).toBeNull();
  });

  it("resolveSecretsForHostExecution enforces allowed_host_ids and project overrides", async () => {
    const hostA = "00000000-0000-4000-8000-000000000310";
    const hostB = "00000000-0000-4000-8000-000000000311";
    mockFrom
      .mockReturnValueOnce(
        makeChain({
          data: [
            { id: "s1", key_name: "SHARED_KEY", encrypted_value: encryptSecret("global-v1"), project_slug: "", allowed_host_ids: null },
            { id: "s2", key_name: "SHARED_KEY", encrypted_value: encryptSecret("pluto-v2"), project_slug: "pluto", allowed_host_ids: [hostA] },
            { id: "s3", key_name: "HOST_B_ONLY", encrypted_value: encryptSecret("only-b"), project_slug: "", allowed_host_ids: [hostB] },
          ],
          error: null,
        }),
      )
      .mockReturnValueOnce(makeChain({ data: null, error: null }));

    const envMap = await resolveSecretsForHostExecution("user_1", { environment: "default", projectSlug: "pluto", hostId: hostA });
    expect(envMap).toEqual({ SHARED_KEY: "pluto-v2" });
    expect(envMap.HOST_B_ONLY).toBeUndefined();

    // Empty allowed_host_ids array must fail closed (zero hosts allowed), unlike null (unrestricted).
    mockFrom.mockReturnValueOnce(
      makeChain({
        data: [
          { id: "s4", key_name: "NO_HOSTS_SECRET", encrypted_value: encryptSecret("blocked"), project_slug: "", allowed_host_ids: [] },
        ],
        error: null,
      }),
    );
    const blocked = await resolveSecretsForHostExecution("user_1", { environment: "default", hostId: hostA });
    expect(blocked).toEqual({});
  });

  it("routeFleetChatCompletion sets cooldown on 429 and automatically fails over to account #2", async () => {
    mockFrom
      .mockReturnValueOnce(
        makeChain({
          data: [
            {
              id: "acc-1",
              label: "OpenAI Primary",
              provider: "openai",
              encrypted_api_key: encryptSecret("sk-primary-1111"),
              models: ["gpt-5"],
              priority: 10,
              enabled: true,
              cooldown_until: null,
              total_requests: 5,
            },
            {
              id: "acc-2",
              label: "Anthropic Backup",
              provider: "anthropic",
              encrypted_api_key: encryptSecret("sk-ant-backup-2222"),
              models: ["*"],
              priority: 20,
              enabled: true,
              cooldown_until: null,
              total_requests: 1,
            },
          ],
          error: null,
        }),
      )
      .mockReturnValue(makeChain({ data: null, error: null }));

    const calls: string[] = [];
    const fetchImpl = (async (url: RequestInfo | URL) => {
      const target = String(url);
      calls.push(target);
      if (new URL(target).hostname === "api.openai.com") {
        return new Response("rate limited", { status: 429 });
      }
      return new Response(
        JSON.stringify({ id: "msg_1", model: "gpt-5", content: [{ text: "FAILOVER_OK" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const routed = await routeFleetChatCompletion(
      "user_1",
      { model: "gpt-5", messages: [{ role: "user", content: "ping" }] },
      { fetchImpl },
    );
    expect(calls).toHaveLength(2);
    expect(routed.failoverAttempts).toBe(2);
    expect(routed.routedVia.label).toBe("Anthropic Backup");
    expect(JSON.stringify(routed.completion)).toContain("FAILOVER_OK");
  });

  it("dispatchFleetWorkload automatically overflows onto a running cloud gVisor box when laptops are offline", async () => {
    mockListLanHostNodes.mockResolvedValueOnce([
      makeHost({ name: "linux-framework", status: "offline" }),
    ]);
    mockFrom.mockReturnValueOnce(
      makeChain({
        data: [{ id: "00000000-0000-4000-8000-000000000401", name: "advin-kc-1", status: "running" }],
        error: null,
      }),
    );
    mockExecuteGvisor.mockResolvedValueOnce({ exitCode: 0, stdout: "CLOUD_OVERFLOW_OK" });

    const res = await dispatchFleetWorkload("user_1", {
      command: "pytest -q",
      requireGpu: false,
      allowCloudOverflow: true,
    });
    expect(res.targetType).toBe("cloud-overflow");
    if (res.targetType === "cloud-overflow") {
      expect(res.computerName).toBe("advin-kc-1");
    }
    expect(mockExecuteGvisor).toHaveBeenCalledWith(
      "user_1",
      "00000000-0000-4000-8000-000000000401",
      ["/bin/sh", "-lc", "pytest -q"],
    );

    mockListLanHostNodes.mockResolvedValueOnce([]);
    await expect(
      dispatchFleetWorkload("user_1", {
        command: "pytest -q",
        requireGpu: false,
        allowCloudOverflow: true,
        secretsEnv: "prod",
      }),
    ).rejects.toThrow(/secretsEnv/i);
  });

  it("masks short/medium secrets without leaking plaintext and validates remote peer targets & proxy paths", () => {
    expect(formatSecretPreview("short")).toBe("••••");
    expect(formatSecretPreview("123456789012345")).toBe("••••");
    expect(formatSecretPreview("sk-live-secret-value-9876")).toBe("••••9876");

    expect(isValidRemotePeerTarget("~/.ssh")).toBe(false);
    expect(isValidRemotePeerTarget("/etc/passwd")).toBe(false);
    expect(isValidRemotePeerTarget("C:\\Users\\dev")).toBe(false);
    expect(isValidRemotePeerTarget("dev@mac-machine:~/Projects/app")).toBe(true);
    expect(isValidRemotePeerTarget("ssh://dev@mac-machine/srv/projects/app")).toBe(true);
    expect(isValidRemotePeerTarget("docker://devbox/workspace")).toBe(true);

    expect(isSafeHttpProxyPath("/health?ok=1")).toBe(true);
    expect(isSafeHttpProxyPath("/bad path")).toBe(false);
    expect(isSafeHttpProxyPath("/bad\r\n")).toBe(false);
  });

  it("blocks cross-tenant host IDOR when creating Fleet OS resources", async () => {
    mockFrom.mockReturnValueOnce(makeChain({ data: [], error: null }));
    await expect(
      createFleetProject("user_1", {
        name: "IDOR Test",
        slug: "idor-test",
        alphaHostId: "00000000-0000-4000-8000-000000000999",
        alphaPath: "~/app",
        peerTargets: [],
        ignorePatterns: [],
        syncMode: "two-way-safe",
      }),
    ).rejects.toThrow(FleetHttpError);
  });

  it("accepts OpenAI SDK extra fields, rejects stream:true, and does not cool down healthy accounts on caller 400", async () => {
    const parsed = FleetChatCompletionRequestSchema.parse({
      model: "gpt-5",
      messages: [{ role: "user", content: "hi" }],
      top_p: 0.9,
      user: "agent-1",
    });
    expect(parsed.model).toBe("gpt-5");

    await expect(
      routeFleetChatCompletion("user_1", {
        model: "gpt-5",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    ).rejects.toThrow(/Streaming completions/i);

    const updateChain = makeChain({ data: null, error: null });
    mockFrom
      .mockReturnValueOnce(
        makeChain({
          data: [
            {
              id: "acc-openai",
              label: "OpenAI",
              provider: "openai",
              encrypted_api_key: encryptSecret("sk-valid-key-1234567890"),
              models: ["gpt-5"],
              priority: 10,
              enabled: true,
              cooldown_until: null,
              total_requests: 0,
            },
            {
              id: "acc-backup",
              label: "Backup",
              provider: "openrouter",
              encrypted_api_key: encryptSecret("sk-or-backup-1234567890"),
              models: ["*"],
              priority: 20,
              enabled: true,
              cooldown_until: null,
              total_requests: 0,
            },
          ],
          error: null,
        }),
      )
      .mockReturnValue(updateChain);

    const fetchImpl = jest.fn(async () => new Response("bad request", { status: 400 })) as unknown as typeof fetch;
    await expect(
      routeFleetChatCompletion("user_1", { model: "gpt-5", messages: [{ role: "user", content: "hi" }] }, { fetchImpl }),
    ).rejects.toThrow(/HTTP 400/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(updateChain.update).not.toHaveBeenCalled();
  });

  it("enforces cross-domain scopes and rejects secretsEnv on cloud overflow in dispatchFleetWorkload", async () => {
    await expect(
      dispatchFleetWorkload(
        "user_1",
        { command: "echo hi", requireGpu: false, allowCloudOverflow: true, secretsEnv: "prod" },
        { allowLanHost: true, allowCloudOverflow: true, allowSecrets: false },
      ),
    ).rejects.toThrow(/secrets:write/i);

    mockListLanHostNodes.mockResolvedValueOnce([]);
    await expect(
      dispatchFleetWorkload(
        "user_1",
        { command: "echo hi", requireGpu: false, allowCloudOverflow: true, secretsEnv: "prod" },
        { allowLanHost: true, allowCloudOverflow: true, allowSecrets: true },
      ),
    ).rejects.toThrow(/only supported on paired LAN hosts/i);

    mockListLanHostNodes.mockResolvedValueOnce([]);
    await expect(
      dispatchFleetWorkload(
        "user_1",
        { command: "echo hi", requireGpu: false, allowCloudOverflow: true },
        { allowLanHost: true, allowCloudOverflow: false, allowSecrets: false },
      ),
    ).rejects.toThrow(/computers:exec/i);
  });

  it("validates XOR hostId vs computerId on preview schemas and proxies cloud computer previews while laptop is offline", async () => {
    const {
      FleetPreviewCreateSchema,
      FleetPreviewUpdateSchema,
      proxyFleetPreviewRequest,
    } = await import("../fleet-os");
    const hostUuid = "00000000-0000-4000-8000-000000000310";
    const compUuid = "00000000-0000-4000-8000-000000000401";
    expect(() =>
      FleetPreviewCreateSchema.parse({ label: "Both", slug: "both-test", targetPort: 3000, hostId: hostUuid, computerId: compUuid }),
    ).toThrow(/not both/i);
    expect(() =>
      FleetPreviewCreateSchema.parse({ label: "Neither", slug: "neither-test", targetPort: 3000 }),
    ).toThrow(/hostId or computerId/i);
    expect(FleetPreviewCreateSchema.parse({ label: "Cloud", slug: "cloud-app", targetPort: 3000, computerId: compUuid }).computerId).toBe(compUuid);
    expect(() => FleetPreviewUpdateSchema.parse({ hostId: hostUuid, computerId: compUuid })).toThrow(/both/i);

    mockFrom
      .mockReturnValueOnce(
        makeChain({
          data: {
            id: "00000000-0000-4000-8000-000000000501",
            user_id: "user_1",
            host_id: null,
            computer_id: compUuid,
            target_port: 3000,
            enabled: true,
          },
          error: null,
        }),
      )
      .mockReturnValueOnce(
        makeChain({
          data: {
            id: compUuid,
            user_id: "user_1",
            status: "running",
            computer_substrate: "gvisor",
            gvisor_sandbox_id: "sbx-401",
          },
          error: null,
        }),
      )
      .mockReturnValueOnce(makeChain({ data: null, error: null }));

    mockExecuteGvisor.mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        statusCode: 200,
        contentType: "text/html; charset=utf-8",
        bodyBase64: Buffer.from("<h1>Cloud Live</h1>", "utf8").toString("base64"),
        truncated: false,
      }),
      stderr: "",
    });

    const proxied = await proxyFleetPreviewRequest("user_1", "00000000-0000-4000-8000-000000000501", {
      method: "GET",
      path: "/",
    });
    expect(proxied?.statusCode).toBe(200);
    expect(proxied?.contentType).toContain("text/html");
    expect(proxied?.body.toString("utf8")).toBe("<h1>Cloud Live</h1>");

    const parsedCloudPatch = FleetPreviewUpdateSchema.parse({
      computerId: compUuid,
      label: "Updated Cloud",
      targetPort: 4000,
      enabled: true,
    });
    expect(parsedCloudPatch.computerId).toBe(compUuid);
    expect(parsedCloudPatch.targetPort).toBe(4000);
  });

  it("rejects leading-dash ignorePatterns in FleetProjectCreateSchema", async () => {
    const { FleetProjectCreateSchema } = await import("@/lib/infrastructure/fleet-os");
    expect(
      FleetProjectCreateSchema.safeParse({
        name: "Demo",
        slug: "demo-app",
        alphaHostId: "00000000-0000-4000-8000-000000000001",
        alphaPath: "/srv/demo",
        ignorePatterns: ["--ignore-vcs"],
      }).success,
    ).toBe(false);
  });
});
