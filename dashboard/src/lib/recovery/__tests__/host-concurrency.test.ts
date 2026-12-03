import { runByHostWithConcurrency } from "@/lib/recovery/host-concurrency";

describe("runByHostWithConcurrency", () => {
  it("runs distinct hosts in parallel while respecting perHostConcurrency cap", async () => {
    const items = [
      { id: "a1", host: "h1" },
      { id: "a2", host: "h1" },
      { id: "a3", host: "h1" },
      { id: "b1", host: "h2" },
      { id: "b2", host: "h2" },
      { id: "c1", host: "h3" },
    ];

    const activeByHost = new Map<string, number>();
    const peakByHost = new Map<string, number>();
    let peakGlobal = 0;
    let activeGlobal = 0;
    const processed: string[] = [];

    await runByHostWithConcurrency(
      items,
      (item) => item.host,
      async (item) => {
        activeGlobal += 1;
        peakGlobal = Math.max(peakGlobal, activeGlobal);
        const cur = (activeByHost.get(item.host) ?? 0) + 1;
        activeByHost.set(item.host, cur);
        peakByHost.set(item.host, Math.max(peakByHost.get(item.host) ?? 0, cur));
        await new Promise((r) => setTimeout(r, 15));
        processed.push(item.id);
        activeByHost.set(item.host, (activeByHost.get(item.host) ?? 1) - 1);
        activeGlobal -= 1;
      },
      { perHostConcurrency: 2 },
    );

    expect(processed.sort()).toEqual(["a1", "a2", "a3", "b1", "b2", "c1"]);
    expect(peakByHost.get("h1")).toBeLessThanOrEqual(2);
    expect(peakByHost.get("h2")).toBeLessThanOrEqual(2);
    expect(peakGlobal).toBeGreaterThanOrEqual(3);
  });

  it("stops scheduling new work once shouldStop returns true", async () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ id: i, host: "h1" }));
    const seen: number[] = [];
    await runByHostWithConcurrency(
      items,
      (x) => x.host,
      async (x) => {
        seen.push(x.id);
      },
      { perHostConcurrency: 1, shouldStop: () => seen.length >= 3 },
    );
    expect(seen).toEqual([0, 1, 2]);
  });
});
