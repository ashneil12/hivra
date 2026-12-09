import { tokenDustFloor } from "@/lib/billing/base-transfer-scan";
import { parseBuzzRuntimeReceipt } from "@/lib/hivra/buzz-runtime";
import { resolveGhcrTag } from "@/lib/hermes-releases/registry";
import { scanActionablePackageCves } from "@/lib/security/cve-scanner";
import { startComputerRestore } from "@/lib/hivra/computer-backups/sweep";
import { summarizeMergedEpisodeWithLlm } from "@/lib/agent-network/brain-summarizer";

describe("Wave 24a DB, BigInt, JSON & redirect hardening", () => {
  test("tokenDustFloor handles NaN, Infinity, and oversized decimals without RangeError", () => {
    expect(tokenDustFloor(Number.NaN)).toBe(1n);
    expect(tokenDustFloor(Number.POSITIVE_INFINITY)).toBe(1n);
    expect(tokenDustFloor(6)).toBe(100n);
    expect(tokenDustFloor(1000)).toBe(10n ** 77n);
  });

  test("parseBuzzRuntimeReceipt throws clean Error on malformed JSON", () => {
    expect(() => parseBuzzRuntimeReceipt("HIVRA_BUZZ_RUNTIME_V1 {bad-json")).toThrow(
      "Buzz runtime receipt contains invalid JSON",
    );
  });

  test("resolveGhcrTag passes redirect: error and handles non-JSON token responses", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const badFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response("<html>bad gateway</html>", { status: 200 });
    };
    await expect(
      resolveGhcrTag("ghcr.io/ashneil12/hermes-agent", "v1.0.0", badFetch),
    ).rejects.toThrow("GHCR returned no pull token");
    expect(calls[0]?.init?.redirect).toBe("error");
  });

  test("scanActionablePackageCves tolerates null JSON from OSV querybatch", async () => {
    const prev = globalThis.fetch;
    globalThis.fetch = jest.fn().mockResolvedValue(
      new Response("null", { status: 200, headers: { "content-type": "application/json" } }),
    ) as unknown as typeof fetch;
    try {
      const results = await scanActionablePackageCves(
        [{ name: "lodash", installedVersion: "4.17.20", candidateVersion: "4.17.21" }],
        { ecosystem: "npm" },
      );
      expect(results).toEqual([]);
    } finally {
      globalThis.fetch = prev;
    }
  });

  test("startComputerRestore returns db_error instead of backup_not_found on Supabase error", async () => {
    const db = {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: { message: "connection reset" } }),
            }),
          }),
        }),
      }),
    };
    const res = await startComputerRestore(
      { agentId: "agent-1", backupId: "bak-1" },
      {
        db: db as unknown as NonNullable<Parameters<typeof startComputerRestore>[1]>["db"],
        env: { HIVRA_COMPUTER_BACKUP_KEY: Buffer.alloc(32, 0x11).toString("hex") },
      },
    );
    expect(res).toEqual({ ok: false, reason: "db_error" });
  });

  test("summarizeMergedEpisodeWithLlm passes redirect: error and cancels body on HTTP failure", async () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    const calls: Array<RequestInit | undefined> = [];
    const fakeFetch: typeof fetch = async (_input, init) => {
      calls.push(init);
      return {
        ok: false,
        status: 502,
        body: { cancel },
      } as unknown as Response;
    };
    await expect(
      summarizeMergedEpisodeWithLlm(
        {
          provider: "openai_compatible",
          apiKey: "sk-test",
          model: "gpt-4o-mini",
          baseUrl: "https://api.openai.com/v1",
        },
        { child1Summary: "a", child2Summary: "b", level: 1 },
        { fetchImpl: fakeFetch },
      ),
    ).rejects.toThrow("Summarizer HTTP 502");
    expect(calls[0]?.redirect).toBe("error");
    expect(cancel).toHaveBeenCalled();
  });
});
