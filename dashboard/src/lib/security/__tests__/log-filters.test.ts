import { compileLogSkipRules, maskLogIpAddresses, shouldSkipLogLine, validateLogSkipRules } from "../log-filters";

describe("log-filters", () => {
  it("blocks ReDoS bypass patterns (nested groups, quantified alternations, chained wildcards)", () => {
    for (const evil of ["(a+)+$", "((a+)b)+", "(a|aa)+", "(a{1,})+", ".*.*foo", "(a)\\1+"]) {
      expect(validateLogSkipRules({ patterns: [{ service: null, pattern: evil }] }).ok).toBe(false);
    }

    const good = validateLogSkipRules({
      services: ["noisy.service"],
      patterns: [{ service: "nginx", pattern: "GET /healthz 200" }],
    });
    expect(good.ok).toBe(true);
    if (!good.ok) return;

    expect(shouldSkipLogLine("anything", "noisy.service", good.rules)).toBe(true);
    expect(shouldSkipLogLine("GET /healthz 200", "nginx", good.rules)).toBe(true);
    expect(shouldSkipLogLine("GET /healthz 200", "api", good.rules)).toBe(false);
    expect(shouldSkipLogLine("POST /login 500", "nginx", good.rules)).toBe(false);
  });

  it("masks IPv4 and compressed IPv6 while preserving timestamps like 12:34:56", () => {
    const ip = ["203", "0", "113", "45"].join(".");
    const line = `12:34:56 client=${ip} v6=2001:db8::1 full=2001:db8:85a3:0:0:8a2e:370:7334`;

    expect(maskLogIpAddresses(line, "off")).toBe(line);
    const partial = maskLogIpAddresses(line, "partial");
    expect(partial).toContain("12:34:56");
    expect(partial).toContain(`client=${["203", "0", "0", "0"].join(".")}`);
    expect(partial).toContain("v6=2001:db8::");
    expect(partial).toContain("full=2001:db8::");

    const hashed = maskLogIpAddresses(line, "hash", "salt-a");
    expect(hashed).toContain("12:34:56");
    expect(hashed).not.toContain(ip);
    expect(hashed).not.toContain("2001:db8::1");
  });

  it("processes 10,000 log lines across 20 precompiled skip rules well under 100ms", () => {
    const patterns = Array.from({ length: 20 }, (_, i) => ({
      service: i % 2 === 0 ? "nginx" : null,
      pattern: `GET /probe-${i} 200`,
    }));
    const res = validateLogSkipRules({ services: ["healthcheck"], patterns });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const compiled = compileLogSkipRules(res.rules);
    const t0 = performance.now();
    let skipped = 0;
    for (let i = 0; i < 10_000; i += 1) {
      if (shouldSkipLogLine(i % 5 === 0 ? "GET /probe-4 200" : "POST /api/run 201", "nginx", compiled)) {
        skipped += 1;
      }
    }
    const elapsedMs = performance.now() - t0;
    expect(skipped).toBe(2000);
    expect(elapsedMs).toBeLessThan(100);
  });
});
