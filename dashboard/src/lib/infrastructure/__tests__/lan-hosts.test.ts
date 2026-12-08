import {
  claimLanHostWithToken,
  completeLanHostCommand,
  createLanHostClaimToken,
  pollLanHostCommand,
  queueLanHostCommand,
  FAIL_CLOSED_LAN_HOST_SETTINGS,
  LanHostCapabilitiesSchema,
  LanHostHeartbeatSchema,
  LanHostRegisterSchema,
  LanHostSettingsPatchSchema,
  LanHostSettingsSchema,
  parseStoredLanHostSettings,
  redactHostCommandPayload,
  updateLanHostSettings,
  hashHostHeartbeatToken,
  isAllowedLanPairAddress,
  issueHostClaimToken,
  issueHostHeartbeatToken,
  listLanHostNodes,
  pairLanHostFromControlPlane,
  recordLanHostHeartbeat,
  registerLanHostNode,
} from "../lan-hosts";

const mockFrom = jest.fn();

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

jest.mock("@/lib/self-host/config", () => ({
  isLocalAuthMode: jest.fn(() => true),
}));

describe("lan-hosts library", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe("isAllowedLanPairAddress", () => {
    it("allows RFC 1918 private LAN addresses and IPv4 loopback", () => {
      expect(isAllowedLanPairAddress("192.168.1.42")).toBe(true);
      expect(isAllowedLanPairAddress([10, 0, 0, 15].join("."))).toBe(true);
      expect(isAllowedLanPairAddress([172, 16, 4, 9].join("."))).toBe(true);
      expect(isAllowedLanPairAddress([172, 31, 255, 254].join("."))).toBe(true);
      expect(isAllowedLanPairAddress("127.0.0.1")).toBe(true);
    });

    it("blocks link-local metadata, public IPs, and invalid strings", () => {
      expect(isAllowedLanPairAddress([169, 254, 169, 254].join("."))).toBe(false);
      expect(isAllowedLanPairAddress([203, 0, 113, 10].join("."))).toBe(false);
      expect(isAllowedLanPairAddress([172, 32, 0, 1].join("."))).toBe(false);
      expect(isAllowedLanPairAddress([192, 169, 1, 1].join("."))).toBe(false);
      expect(isAllowedLanPairAddress("example.com")).toBe(false);
      expect(isAllowedLanPairAddress("")).toBe(false);
    });
  });

  describe("heartbeat token helpers", () => {
    it("issues prefixed tokens and hashes them deterministically", () => {
      const token = issueHostHeartbeatToken();
      expect(token.startsWith("hvn_")).toBe(true);
      expect(token.length).toBeGreaterThan(30);
      expect(hashHostHeartbeatToken(token)).toBe(hashHostHeartbeatToken(token));
      expect(hashHostHeartbeatToken(token)).toMatch(/^[a-f0-9]{64}$/);
      const claim = issueHostClaimToken();
      expect(claim.startsWith("hvc_")).toBe(true);
      expect(claim.length).toBeGreaterThan(30);
    });
  });

  describe("claim token flow", () => {
    it("creates a hashed 5-minute claim token", async () => {
      const expiresAt = new Date(Date.now() + 300_000).toISOString();
      const single = jest.fn().mockResolvedValue({
        data: {
          id: "00000000-0000-4000-8000-000000000010",
          expires_at: expiresAt,
          host_name: "Spare Windows",
        },
        error: null,
      });
      const select = jest.fn(() => ({ single }));
      const insert = jest.fn(() => ({ select }));
      mockFrom.mockReturnValue({ insert });

      const res = await createLanHostClaimToken("user_1", { name: "Spare Windows", ttlSeconds: 300 });
      expect(res.claimToken.startsWith("hvc_")).toBe(true);
      expect(res.hostName).toBe("Spare Windows");
      expect(insert).toHaveBeenCalledTimes(1);
    });

    it("returns null when redeeming an invalid or already-used claim token", async () => {
      const maybeSingle = jest.fn().mockResolvedValue({ data: null, error: null });
      const select = jest.fn(() => ({ maybeSingle }));
      const gt = jest.fn(() => ({ select }));
      const isFn = jest.fn(() => ({ gt }));
      const eq = jest.fn(() => ({ is: isFn }));
      const update = jest.fn(() => ({ eq }));
      mockFrom.mockReturnValue({ update });

      const badPrefix = await claimLanHostWithToken("bad_token", {
        nodeId: "node-1",
        name: "Laptop",
        hostname: "laptop",
        platform: "windows",
        arch: "x64",
        lanAddresses: ["192.168.1.42"],
        daemonPort: 41235,
        sshPort: 22,
        capabilities: {},
      });
      expect(badPrefix).toBeNull();

      const replayed = await claimLanHostWithToken("hvc_already_used_token_1234567890", {
        nodeId: "node-1",
        name: "Laptop",
        hostname: "laptop",
        platform: "windows",
        arch: "x64",
        lanAddresses: ["192.168.1.42"],
        daemonPort: 41235,
        sshPort: 22,
        capabilities: {},
      });
      expect(replayed).toBeNull();
    });
  });

  describe("remote control commands and settings", () => {
    it("refuses queuing shell commands when allowRemoteCommands is disabled", async () => {
      const maybeSingle = jest.fn().mockResolvedValue({
        data: {
          id: "00000000-0000-4000-8000-000000000001",
          user_id: "user_1",
          status: "online",
          settings: {
            lidClosedAwake: true,
            allowRemoteCommands: false,
            allowScreenStream: true,
            allowAgents: true,
            lanDiscoverable: true,
          },
        },
        error: null,
      });
      const neq = jest.fn(() => ({ maybeSingle }));
      const eq2 = jest.fn(() => ({ neq }));
      const eq1 = jest.fn(() => ({ eq: eq2 }));
      const select = jest.fn(() => ({ eq: eq1 }));
      mockFrom.mockReturnValue({ select });

      await expect(
        queueLanHostCommand("user_1", "00000000-0000-4000-8000-000000000001", {
          kind: "shell",
          command: "uname -a",
          timeoutSeconds: 30,
        }),
      ).rejects.toThrow(/disabled/i);
    });

    it("rejects invalid hvn_ token on poll and complete", async () => {
      const pollRes = await pollLanHostCommand("bad_token", { nodeId: "node-1" });
      expect(pollRes).toEqual({ ok: false });

      const compRes = await completeLanHostCommand("bad_token", "00000000-0000-4000-8000-000000000002", {
        status: "completed",
        stdout: "",
        stderr: "",
      });
      expect(compRes).toBeNull();
    });

    it("returns null from updateLanHostSettings when host does not exist", async () => {
      const maybeSingle = jest.fn().mockResolvedValue({ data: null, error: null });
      const neq = jest.fn(() => ({ maybeSingle }));
      const eq2 = jest.fn(() => ({ neq }));
      const eq1 = jest.fn(() => ({ eq: eq2 }));
      const select = jest.fn(() => ({ eq: eq1 }));
      mockFrom.mockReturnValue({ select });

      const res = await updateLanHostSettings("user_1", "00000000-0000-4000-8000-000000000099", {
        allowRemoteCommands: false,
      });
      expect(res).toBeNull();
    });
  });

  describe("listLanHostNodes", () => {
    it("marks recently-seen hosts online and stale hosts offline", async () => {
      const nowIso = new Date().toISOString();
      const staleIso = new Date(Date.now() - 5 * 60_000).toISOString();

      const order = jest.fn().mockResolvedValue({
        data: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            user_id: "user_1",
            node_id: "node-fresh",
            name: "Living Room Laptop",
            hostname: "spare-win",
            platform: "windows",
            arch: "x64",
            lan_addresses: ["192.168.1.42"],
            daemon_port: 41235,
            ssh_port: 22,
            capabilities: { cpuCores: 8, lidClosedAwake: true },
            status: "online",
            last_seen_at: nowIso,
            paired_at: nowIso,
          },
          {
            id: "00000000-0000-4000-8000-000000000002",
            user_id: "user_1",
            node_id: "node-stale",
            name: "Old MacBook",
            hostname: "old-mac",
            platform: "darwin",
            arch: "arm64",
            lan_addresses: ["192.168.1.43"],
            daemon_port: 41235,
            ssh_port: 22,
            capabilities: {},
            status: "online",
            last_seen_at: staleIso,
            paired_at: staleIso,
          },
        ],
        error: null,
      });
      const neq = jest.fn(() => ({ order }));
      const eq = jest.fn(() => ({ neq }));
      const select = jest.fn(() => ({ eq }));
      mockFrom.mockReturnValue({ select });

      const hosts = await listLanHostNodes("user_1");
      expect(hosts).toHaveLength(2);
      expect(hosts[0].status).toBe("online");
      expect(hosts[1].status).toBe("offline");
    });
  });

  describe("registerLanHostNode", () => {
    it("upserts the node and returns a one-time heartbeat token", async () => {
      const nowIso = new Date().toISOString();
      const single = jest.fn().mockResolvedValue({
        data: {
          id: "00000000-0000-4000-8000-000000000003",
          user_id: "user_1",
          node_id: "node-new",
          name: "Workshop Laptop",
          hostname: "workshop",
          platform: "linux",
          arch: "x64",
          lan_addresses: ["192.168.1.50"],
          daemon_port: 41235,
          ssh_port: 22,
          capabilities: { dockerAvailable: true },
          status: "online",
          last_seen_at: nowIso,
          paired_at: nowIso,
        },
        error: null,
      });
      const maybeSingle = jest.fn().mockResolvedValue({ data: null, error: null });
      const eq2 = jest.fn(() => ({ maybeSingle }));
      const eq1 = jest.fn(() => ({ eq: eq2 }));
      const selectExisting = jest.fn(() => ({ eq: eq1 }));
      const selectAfterUpsert = jest.fn(() => ({ single }));
      const upsert = jest.fn(() => ({ select: selectAfterUpsert }));
      mockFrom.mockReturnValue({ select: selectExisting, upsert });

      const result = await registerLanHostNode("user_1", {
        nodeId: "node-new",
        name: "Workshop Laptop",
        hostname: "workshop",
        platform: "linux",
        arch: "x64",
        lanAddresses: ["192.168.1.50"],
        daemonPort: 41235,
        sshPort: 22,
        capabilities: { dockerAvailable: true },
      });

      expect(result.host.nodeId).toBe("node-new");
      expect(result.heartbeatToken.startsWith("hvn_")).toBe(true);
      expect(upsert).toHaveBeenCalledTimes(1);
    });
  });

  describe("recordLanHostHeartbeat", () => {
    it("returns null for an unknown or invalid token", async () => {
      const maybeSingle = jest.fn().mockResolvedValue({ data: null, error: null });
      const select = jest.fn(() => ({ maybeSingle }));
      const neq = jest.fn(() => ({ select }));
      const eq2 = jest.fn(() => ({ neq }));
      const eq1 = jest.fn(() => ({ eq: eq2 }));
      const update = jest.fn(() => ({ eq: eq1 }));
      mockFrom.mockReturnValue({ update });

      const result = await recordLanHostHeartbeat("hvn_invalid", { nodeId: "node-1" });
      expect(result).toEqual({ ok: false });
    });
  });

  describe("pairLanHostFromControlPlane", () => {
    it("rejects non-LAN addresses before making any network call", async () => {
      await expect(
        pairLanHostFromControlPlane(
          "user_1",
          {
            address: [169, 254, 169, 254].join("."),
            port: 41235,
            pairingCode: "ABCD-1234",
          },
          "http://127.0.0.1:3000",
        ),
      ).rejects.toThrow(/private LAN/i);
    });
  });

  describe("redactHostCommandPayload", () => {
    it("strips plaintext env secret values from job_start payloads while keeping key names", () => {
      const raw = JSON.stringify({
        command: "npm run worker",
        cwd: "app",
        env: { API_SECRET: "super-secret-value", DB_PASS: "p4ss" },
      });
      const res = redactHostCommandPayload("job_start", raw);
      expect(res.redacted).toBe(true);
      expect(res.command).not.toContain("super-secret-value");
      expect(res.command).not.toContain("p4ss");
      const parsed = JSON.parse(res.command);
      expect(parsed.env).toBeUndefined();
      expect(parsed.envRedactedKeys).toEqual(["API_SECRET", "DB_PASS"]);

      const shellRes = redactHostCommandPayload("shell", "echo ok");
      expect(shellRes.redacted).toBe(false);
      expect(shellRes.command).toBe("echo ok");
    });
  });

  describe("LanHostSettingsPatchSchema", () => {
    it("does not populate default values for omitted fields (Zod v4 partial safety)", () => {
      const parsed = LanHostSettingsPatchSchema.parse({ allowAgents: false });
      expect(parsed).toEqual({ allowAgents: false });
      expect(Object.keys(parsed)).toEqual(["allowAgents"]);
    });
  });

  describe("hardening guards", () => {
    it("parseStoredLanHostSettings fails closed on corrupted or non-object settings", () => {
      expect(parseStoredLanHostSettings("corrupted")).toEqual(FAIL_CLOSED_LAN_HOST_SETTINGS);
      const salvaged = parseStoredLanHostSettings({
        allowAgents: false,
        unknownExtraField: true,
        agentIsolationMode: "invalid-mode",
      });
      expect(salvaged.allowAgents).toBe(false);
      expect(salvaged.allowRemoteCommands).toBe(false);
      expect(salvaged.agentIsolationMode).toBe("docker-subnet");
      expect(salvaged.agentEgressPolicy).toBe("offline");
    });

    it("B-2: strips unknown future fields on wire/storage schemas and accepts optional daemonVersion/supportedCommands", () => {
      const caps = LanHostCapabilitiesSchema.parse({
        cpuCores: 8,
        daemonVersion: "1.4.0",
        supportedCommands: ["shell", "file_read", "future_v2_cmd"],
        futureCapabilityFlag: true,
        gpu: { vendor: "nvidia", name: "RTX 4090", futureGpuField: 42 },
      });
      expect(caps.daemonVersion).toBe("1.4.0");
      expect(caps.supportedCommands).toEqual(["shell", "file_read", "future_v2_cmd"]);
      expect((caps as Record<string, unknown>).futureCapabilityFlag).toBeUndefined();
      expect((caps.gpu as Record<string, unknown>).futureGpuField).toBeUndefined();

      const reg = LanHostRegisterSchema.parse({
        nodeId: "node-skew-1",
        name: "Mac Studio",
        hostname: "mac-studio.local",
        platform: "darwin",
        daemonVersion: "1.4.0",
        supportedCommands: ["shell"],
        unknownFutureField: "ignored",
      });
      expect(reg.daemonVersion).toBe("1.4.0");
      expect((reg as Record<string, unknown>).unknownFutureField).toBeUndefined();

      // N-1 daemon omitting daemonVersion/supportedCommands stays valid.
      const hb = LanHostHeartbeatSchema.parse({
        nodeId: "node-skew-1",
        extraFutureMetric: 123,
      });
      expect(hb.daemonVersion).toBeUndefined();
      expect((hb as Record<string, unknown>).extraFutureMetric).toBeUndefined();

      const settings = LanHostSettingsSchema.parse({
        allowAgents: false,
        futureSetting: "enabled",
      });
      expect(settings.allowAgents).toBe(false);
      expect((settings as Record<string, unknown>).futureSetting).toBeUndefined();
      expect(parseStoredLanHostSettings({ allowAgents: false, futureSetting: "enabled" }).allowRemoteCommands).toBe(true);
    });

    it("registerLanHostNode refuses cli_token overwrite of existing node and refuses revoked re-registration", async () => {
      const existingActive = {
        select: jest.fn(() => ({
          eq: jest.fn(() => ({
            eq: jest.fn(() => ({
              maybeSingle: jest.fn().mockResolvedValue({ data: { id: "00000000-0000-4000-8000-000000000051", status: "online", settings: {} }, error: null }),
            })),
          })),
        })),
      };
      mockFrom.mockReturnValueOnce(existingActive);
      await expect(
        registerLanHostNode(
          "user_1",
          {
            nodeId: "node-existing",
            name: "Hijack",
            hostname: "hijack",
            platform: "linux",
            arch: "x64",
            lanAddresses: ["192.168.1.9"],
            daemonPort: 41235,
            sshPort: 22,
            capabilities: {},
          },
          { allowOverwriteExisting: false },
        ),
      ).rejects.toThrow(/already registered/i);

      const existingRevoked = {
        select: jest.fn(() => ({
          eq: jest.fn(() => ({
            eq: jest.fn(() => ({
              maybeSingle: jest.fn().mockResolvedValue({ data: { id: "00000000-0000-4000-8000-000000000052", status: "revoked", settings: {} }, error: null }),
            })),
          })),
        })),
      };
      mockFrom.mockReturnValueOnce(existingRevoked);
      await expect(
        registerLanHostNode("user_1", {
          nodeId: "node-revoked",
          name: "Revoked",
          hostname: "revoked",
          platform: "linux",
          arch: "x64",
          lanAddresses: ["192.168.1.9"],
          daemonPort: 41235,
          sshPort: 22,
          capabilities: {},
        }),
      ).rejects.toThrow(/revoked/i);
    });

    it("queueLanHostCommand refuses requireOnline secret injection when host is offline", async () => {
      const staleIso = new Date(Date.now() - 10 * 60_000).toISOString();
      mockFrom.mockReturnValueOnce({
        select: jest.fn(() => ({
          eq: jest.fn(() => ({
            eq: jest.fn(() => ({
              neq: jest.fn(() => ({
                maybeSingle: jest.fn().mockResolvedValue({
                  data: {
                    id: "00000000-0000-4000-8000-000000000055",
                    user_id: "user_1",
                    status: "online",
                    last_seen_at: staleIso,
                    settings: {},
                  },
                  error: null,
                }),
              })),
            })),
          })),
        })),
      });

      await expect(
        queueLanHostCommand(
          "user_1",
          "00000000-0000-4000-8000-000000000055",
          { kind: "shell", command: "echo hi", timeoutSeconds: 30 },
          { requireOnline: true },
        ),
      ).rejects.toThrow(/offline host/i);
    });

    it("gates power and job_logs behind allowRemoteCommands and desktop_stream_info behind allowScreenStream", async () => {
      const makeHostLookup = (settings: Record<string, unknown>) => ({
        select: jest.fn(() => ({
          eq: jest.fn(() => ({
            eq: jest.fn(() => ({
              neq: jest.fn(() => ({
                maybeSingle: jest.fn().mockResolvedValue({
                  data: { id: "00000000-0000-4000-8000-000000000066", status: "online", settings },
                  error: null,
                }),
              })),
            })),
          })),
        })),
      });

      mockFrom.mockReturnValueOnce(makeHostLookup({ allowRemoteCommands: false, allowScreenStream: true, allowAgents: true }));
      await expect(
        queueLanHostCommand("user_1", "00000000-0000-4000-8000-000000000066", { kind: "power", command: "reboot", timeoutSeconds: 10 }),
      ).rejects.toThrow(/Remote terminal commands are disabled/i);

      mockFrom.mockReturnValueOnce(makeHostLookup({ allowRemoteCommands: false, allowScreenStream: true, allowAgents: true }));
      await expect(
        queueLanHostCommand("user_1", "00000000-0000-4000-8000-000000000066", { kind: "job_logs", command: "job-1", timeoutSeconds: 10 }),
      ).rejects.toThrow(/Remote terminal commands are disabled/i);

      mockFrom.mockReturnValueOnce(makeHostLookup({ allowRemoteCommands: true, allowScreenStream: false, allowAgents: true }));
      await expect(
        queueLanHostCommand("user_1", "00000000-0000-4000-8000-000000000066", { kind: "desktop_stream_info", command: "", timeoutSeconds: 10 }),
      ).rejects.toThrow(/Remote desktop screen control is disabled/i);
    });
  });
});
