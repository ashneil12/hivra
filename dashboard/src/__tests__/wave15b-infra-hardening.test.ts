import { FleetSecretUpsertSchema } from "@/lib/infrastructure/fleet-os";
import { buildOmarchyGuardianRenewal } from "@/lib/remote-computers/omarchy-native-renewal";
import { fetchLinks, addLink } from "@/lib/agent-links/client";
import { ProxmoxApiClient } from "@/lib/infrastructure/proxmox-api-client";

describe("wave15b infra, remote-computers & hetzner hardening regressions", () => {
  it("FleetSecretUpsertSchema blocks reserved loader/runtime env var overrides like LD_PRELOAD and NODE_OPTIONS", () => {
    for (const dangerous of ["LD_PRELOAD", "ld_library_path", "NODE_OPTIONS", "BASH_ENV", "PATH", "PYTHONSTARTUP", "__proto__"]) {
      const parsed = FleetSecretUpsertSchema.safeParse({
        environment: "default",
        keyName: dangerous,
        value: "/tmp/evil.so",
      });
      expect(parsed.success).toBe(false);
    }

    const safe = FleetSecretUpsertSchema.safeParse({
      environment: "default",
      keyName: "DATABASE_URL",
      value: "postgres://user:pass@localhost:5432/db",
    });
    expect(safe.success).toBe(true);
  });

  it("buildOmarchyGuardianRenewal returns null instead of throwing RangeError on non-finite or float grant timestamps", () => {
    const baseGrant = {
      protocol: "hivra-omarchy-guardian-grant-v2" as const,
      binding: {
        computerId: "11111111-1111-4111-8111-111111111111",
        operationId: "22222222-2222-4222-8222-222222222222",
        vmid: 101,
        ownerUid: 1000,
        guestPrivateIpv4: "198.51.100.10",
        waylandDisplay: "wayland-1",
      },
      ownerId: "user_1",
      capabilityGeneration: 1,
      observedRevision: "rev-1",
      sessionId: "33333333-3333-4333-8333-333333333333",
      leaseId: "44444444-4444-4444-8444-444444444444",
      guestBootId: "55555555-5555-4555-8555-555555555555",
      deadlineBoottimeNs: 1234.5,
      continuousDeadlineBoottimeNs: 9999999999,
      expiresAtUnixMs: Number.NaN,
      continuousExpiresAtUnixMs: Date.now() + 3_600_000,
      runtimeMaxUsec: 1000,
      unitSha256: "a".repeat(64),
    };

    expect(
      buildOmarchyGuardianRenewal({
        grant: baseGrant as unknown as Parameters<typeof buildOmarchyGuardianRenewal>[0]["grant"],
        renewalId: "66666666-6666-4666-8666-666666666666",
        renewalCount: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    ).toBeNull();
  });

  it("agent-links client cancels response bodies on 404 and ok mutation responses", async () => {
    const cancel404 = jest.fn().mockResolvedValue(undefined);
    const fetcher404 = jest.fn().mockResolvedValue({
      ok: false,
      status: 404,
      body: { cancel: cancel404 },
    } as unknown as Response);

    const load = await fetchLinks("agent_1", fetcher404 as unknown as typeof fetch);
    expect(load).toEqual({ state: "not_offered" });
    expect(cancel404).toHaveBeenCalledTimes(1);

    const cancelOk = jest.fn().mockResolvedValue(undefined);
    const fetcherOk = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: { cancel: cancelOk },
    } as unknown as Response);

    const res = await addLink({ agentId: "a1", computerId: "c1", from: "agent" }, fetcherOk as unknown as typeof fetch);
    expect(res).toEqual({ ok: true });
    expect(cancelOk).toHaveBeenCalledTimes(1);
  });

  it("ProxmoxApiClient handles non-finite snapshot timestamps and rejects non-positive/NaN guest exec PIDs", async () => {
    const mockFetch = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: [{ vmid: 105, node: "node-alpha", type: "qemu" }] }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          data: [
            { name: "bad-snap", snaptime: Number.MAX_VALUE },
            { name: "ok-snap", snaptime: 1700000000 },
          ],
        }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: [{ vmid: 105, node: "node-alpha", type: "qemu" }] }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: { pid: -5 } }),
      } as unknown as Response);

    const client = new ProxmoxApiClient({
      baseUrl: "https://pve.example.com:8006/api2/json",
      apiToken: "root@pam!test=secret-val",
      fetchImpl: mockFetch as unknown as typeof fetch,
      sleepImpl: async () => undefined,
    });

    const snaps = await client.listSnapshots("105");
    expect(snaps[0].createdAt).toBeNull();
    expect(snaps[1].createdAt).toBe(new Date(1700000000 * 1000).toISOString());

    await expect(client.execGuestCommand("105", ["uname"])).rejects.toThrow(/process PID/i);
  });
});
