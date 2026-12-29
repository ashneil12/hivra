/** @jest-environment node */
// What kit an agent should have, with the local bridge in the picture.
jest.mock("server-only", () => ({}));
jest.mock("@/lib/hivra/agent-execution-context", () => ({ resolveHivraAgentExecutionContext: jest.fn() }));
jest.mock("@/lib/hivra/pinned-guest-seed", () => ({ buildPinnedGuestHostScript: jest.fn(), resolvePinnedGuestTarget: jest.fn() }));
jest.mock("@/lib/hivra/provider-guest-seed", () => ({ runProviderAgentGuestScript: jest.fn() }));
jest.mock("@/lib/services/proxmox-instance-service", () => ({ runProxmoxHostScript: jest.fn() }));
jest.mock("@/lib/logger", () => ({ log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/local-bridge/flag", () => ({ isLocalBridgeEnabled: jest.fn() }));
jest.mock("@/lib/local-bridge/store", () => ({ loadComputers: jest.fn() }));
jest.mock("../store", () => ({
  db: jest.fn(), loadKeyRecord: jest.fn(), loadLinks: jest.fn(), loadOwnedRow: jest.fn(), loadOwnedRows: jest.fn(), markKitDirty: jest.fn(),
  sha256Hex: (value: string) => createHash("sha256").update(value).digest("hex"),
}));

import { createHash } from "node:crypto";
import { isLocalBridgeEnabled } from "@/lib/local-bridge/flag";
import { loadComputers } from "@/lib/local-bridge/store";
import { desiredKit, resyncOwnerKitsForBridge, syncAgentLinkKit } from "../kit-delivery";
import { db, loadKeyRecord, loadLinks, loadOwnedRow, loadOwnedRows, markKitDirty } from "../store";
import { runProviderAgentGuestScript } from "@/lib/hivra/provider-guest-seed";

const AGENT = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", user_id: "u", name: "Claude", type: "hermes", status: "running" } as never;
const MAC = { id: "33333333-3333-4333-8333-333333333333", label: "Owner Mac", revoked_at: null };
const ENDPOINT = "https://canary.example.test/api/agent-link";

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(isLocalBridgeEnabled).mockReturnValue(true);
  jest.mocked(loadLinks).mockResolvedValue([]);
  jest.mocked(loadOwnedRows).mockResolvedValue([AGENT]);
  jest.mocked(loadComputers).mockResolvedValue([MAC] as never);
});

describe("desiredKit with the local bridge", () => {
  it("installs for an owner with only a bridge computer, and names it", async () => {
    const kit = await desiredKit("u", AGENT, ENDPOINT);
    expect(kit.mode).toBe("install");
    expect(kit.bridgeComputers).toEqual([{ id: MAC.id, name: "Owner Mac" }]);
    expect(kit.note).toContain("hivra-computers bridge run");
    expect(kit.skill).toContain("name: hivra-computers");
  });

  it("removes the kit when the last bridge computer is revoked", async () => {
    jest.mocked(loadComputers).mockResolvedValue([{ ...MAC, revoked_at: "2026-11-01T00:00:00Z" }] as never);
    expect((await desiredKit("u", AGENT, ENDPOINT)).mode).toBe("remove");
  });

  it("removes the kit when the flag is off, without reading the bridge", async () => {
    jest.mocked(isLocalBridgeEnabled).mockReturnValue(false);
    expect((await desiredKit("u", AGENT, ENDPOINT)).mode).toBe("remove");
    expect(loadComputers).not.toHaveBeenCalled();
  });

  it("changes the digest when the bridge list changes", async () => {
    const one = (await desiredKit("u", AGENT, ENDPOINT)).digest;
    expect((await desiredKit("u", AGENT, ENDPOINT)).digest).toBe(one);
    jest.mocked(loadComputers).mockResolvedValue([MAC, { ...MAC, id: "44444444-4444-4444-8444-444444444444", label: "Second" }] as never);
    const two = (await desiredKit("u", AGENT, ENDPOINT)).digest;
    expect(two).not.toBe(one);
    jest.mocked(loadComputers).mockResolvedValue([{ ...MAC, label: "Renamed" }] as never);
    expect((await desiredKit("u", AGENT, ENDPOINT)).digest).not.toBe(one);
  });

  it("keeps the linked-computer text when there are links too", async () => {
    jest.mocked(loadLinks).mockResolvedValue([{ computer_id: "c1" }] as never);
    jest.mocked(loadOwnedRows).mockResolvedValue([AGENT, { id: "c1", name: "Studio", type: "linux-desktop", computer_profile: "ubuntu-desktop" }] as never);
    const kit = await desiredKit("u", AGENT, ENDPOINT);
    expect(kit.note).toContain("Studio");
    expect(kit.note).toContain("hivra-computers run <computer>");
    expect(kit.note).toContain("hivra-computers bridge run");
  });
});

describe("resyncOwnerKitsForBridge", () => {
  it("marks the owner's agents out of date, skipping computers", async () => {
    jest.mocked(loadOwnedRows).mockResolvedValue([AGENT, { id: "c1", name: "Studio", type: "linux-desktop", computer_profile: "ubuntu-desktop", status: "running" }] as never);
    jest.mocked(loadOwnedRow).mockResolvedValue(null);
    jest.mocked(loadKeyRecord).mockResolvedValue(null);
    await resyncOwnerKitsForBridge("u", ENDPOINT);
    expect(markKitDirty).toHaveBeenCalledWith("u", [(AGENT as { id: string }).id]);
  });
});

describe("syncAgentLinkKit two-branch claim CAS (no .or() on returning update)", () => {
  const PROVIDER_AGENT = {
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    user_id: "u",
    name: "Claude",
    type: "hermes",
    status: "running",
    ip: "203.0.113.10",
    computer_substrate: "provider-vm",
  } as never;

  function mockClaimDb(claimResponses: Array<{ data: unknown[] | null; error: { message: string } | null }>) {
    const claimCalls: Array<Array<[string, string, unknown]>> = [];
    const queue = [...claimResponses];
    jest.mocked(db).mockReturnValue({
      from: jest.fn(() => ({
        upsert: jest.fn().mockResolvedValue({ data: null, error: null }),
        update: jest.fn((patch: Record<string, unknown>) => {
          const filters: Array<[string, string, unknown]> = [];
          const isClaim = "delivery_claimed_at" in patch && patch.delivery_claimed_at !== null;
          const chain: Record<string, unknown> = {
            eq(col: string, val: unknown) { filters.push(["eq", col, val]); return chain; },
            is(col: string, val: unknown) { filters.push(["is", col, val]); return chain; },
            lt(col: string, val: unknown) { filters.push(["lt", col, val]); return chain; },
            or(expr: string) { filters.push(["or", "", expr]); return chain; },
            select() {
              if (isClaim) {
                claimCalls.push([...filters]);
                return Promise.resolve(queue.shift() ?? { data: [], error: null });
              }
              return Promise.resolve({ data: [], error: null });
            },
            then(resolve: (value: unknown) => void) {
              resolve({ data: null, error: null });
            },
          };
          return chain;
        }),
      })),
    } as never);
    return { claimCalls };
  }

  beforeEach(() => {
    jest.mocked(loadOwnedRow).mockResolvedValue(PROVIDER_AGENT);
    jest.mocked(loadOwnedRows).mockResolvedValue([PROVIDER_AGENT]);
    jest.mocked(loadKeyRecord).mockResolvedValue(null);
    jest.mocked(runProviderAgentGuestScript).mockResolvedValue({ ok: true, stdout: "HIVRA_KIT_OK\n", stderr: "" } as never);
  });

  it("wins on branch 1 (.is('delivery_claimed_at', null)) and short-circuits without running branch 2 or .or()", async () => {
    const { claimCalls } = mockClaimDb([{ data: [{ agent_id: (PROVIDER_AGENT as { id: string }).id }], error: null }]);
    const result = await syncAgentLinkKit("u", (PROVIDER_AGENT as { id: string }).id, ENDPOINT);
    expect(result.state).toBe("failed");
    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]).toEqual([
      ["eq", "agent_id", (PROVIDER_AGENT as { id: string }).id],
      ["eq", "user_id", "u"],
      ["is", "delivery_claimed_at", null],
    ]);
  });

  it("falls back to branch 2 (.lt('delivery_claimed_at', stale)) when branch 1 returns 0 rows", async () => {
    const { claimCalls } = mockClaimDb([
      { data: [], error: null },
      { data: [{ agent_id: (PROVIDER_AGENT as { id: string }).id }], error: null },
    ]);
    await syncAgentLinkKit("u", (PROVIDER_AGENT as { id: string }).id, ENDPOINT);
    expect(claimCalls).toHaveLength(2);
    expect(claimCalls[0]).toContainEqual(["is", "delivery_claimed_at", null]);
    expect(claimCalls[1]).toContainEqual(["lt", "delivery_claimed_at", expect.any(String)]);
    expect(claimCalls.every((c) => !c.some(([op]) => op === "or"))).toBe(true);
  });

  it("returns pending when both claim branches return 0 rows and throws immediately on branch 1 error", async () => {
    const { claimCalls } = mockClaimDb([
      { data: [], error: null },
      { data: [], error: null },
    ]);
    const pending = await syncAgentLinkKit("u", (PROVIDER_AGENT as { id: string }).id, ENDPOINT);
    expect(pending.state).toBe("pending");
    expect(claimCalls).toHaveLength(2);

    const { claimCalls: errCalls } = mockClaimDb([{ data: null, error: { message: "boom" } }]);
    await expect(syncAgentLinkKit("u", (PROVIDER_AGENT as { id: string }).id, ENDPOINT)).rejects.toThrow("database_unavailable");
    expect(errCalls).toHaveLength(1);
  });
});
