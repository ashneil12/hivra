/** @jest-environment node */

const mockCreateKey = jest.fn();
const mockRevokeKey = jest.fn();
jest.mock("@/lib/venice/proxy-keys", () => ({
  createManagedVeniceProxyKey: (...args: unknown[]) => mockCreateKey(...args),
  revokeManagedVeniceProxyKey: (...args: unknown[]) => mockRevokeKey(...args),
}));

const mockUpdate = jest.fn();
const mockEq = jest.fn();
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: () => ({
      update: (...args: unknown[]) => {
        mockUpdate(...args);
        return { eq: (...eqArgs: unknown[]) => mockEq(...eqArgs) };
      },
    }),
  },
}));
jest.mock("@/lib/crypto", () => ({ encryptApiKey: (k: string) => `enc:${k}` }));
jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());

import { mintAndPersistManagedVeniceForAgent } from "../launch-agent-managed-venice";

describe("A1-1: mintAndPersistManagedVeniceForAgent", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRevokeKey.mockResolvedValue(undefined);
  });

  it("mints proxy key with agentId in label and persists onto hivra_agents row", async () => {
    mockCreateKey.mockResolvedValue({
      id: "key-1",
      plaintextKey: "hven_live_secret",
      keyPrefix: "hven_live_",
      defaultWalletType: "hermesos",
    });
    mockEq.mockResolvedValue({ error: null });

    const res = await mintAndPersistManagedVeniceForAgent({
      agentId: "agent-42",
      userId: "user-1",
      name: "My Agent",
      type: "hermes",
      walletType: "hermesos",
      model: null,
      anthropicWire: false,
      defaultModel: "deepseek-v4-pro",
    });

    expect(res.ok).toBe(true);
    expect(mockCreateKey).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        name: expect.stringContaining("agent-42"),
      }),
    );
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        llm_api_key_encrypted: "enc:hven_live_secret",
        llm_config: expect.objectContaining({ proxyKeyId: "key-1", mode: "managed" }),
      }),
    );
    expect(mockEq).toHaveBeenCalledWith("id", "agent-42");
  });

  it("revokes the minted proxy key when persisting to hivra_agents fails", async () => {
    mockCreateKey.mockResolvedValue({
      id: "key-2",
      plaintextKey: "hven_live_secret2",
      keyPrefix: "hven_live_",
      defaultWalletType: "hermesos",
    });
    mockEq.mockResolvedValue({ error: { message: "db write failed" } });

    const res = await mintAndPersistManagedVeniceForAgent({
      agentId: "agent-43",
      userId: "user-1",
      name: "My Agent",
      type: "hermes",
      walletType: "hermesos",
      model: null,
      anthropicWire: false,
      defaultModel: "deepseek-v4-pro",
    });

    expect(res).toEqual({ ok: false });
    expect(mockRevokeKey).toHaveBeenCalledWith({ userId: "user-1", keyId: "key-2" });
  });
});
