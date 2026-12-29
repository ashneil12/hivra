jest.mock("node:dns", () => ({
  lookup: jest.fn(),
}));

import { lookup } from "node:dns";
import { resolveEnvProxyConfig } from "@/lib/outbound-proxy";
import {
  directSslipSafeFetch,
  directSslipSafeLookup,
  privateNetworkSafeLookup,
  ssrfSafeFetch,
  ssrfSafeLookup,
} from "@/lib/ssrf-safe-fetch";
import { reservedAddressReason } from "@/lib/url-safety";

const mockLookup = lookup as unknown as jest.Mock;

type LookupResult = {
  err: NodeJS.ErrnoException | null;
  address?: string | Array<{ address: string; family: number }>;
  family?: number;
};

function resolveTo(addresses: Array<{ address: string; family: number }>) {
  mockLookup.mockImplementation((_host: string, _opts: unknown, cb: (...a: unknown[]) => void) => {
    cb(null, addresses);
  });
}

function run(host: string, options: Record<string, unknown> = {}): Promise<LookupResult> {
  return new Promise((resolve) => {
    ssrfSafeLookup(host, options, (err, address, family) => resolve({ err, address, family }));
  });
}
function runDirect(host: string, options: Record<string, unknown> = {}): Promise<LookupResult> {
  return new Promise((resolve) => directSslipSafeLookup(host, options,
    (err, address, family) => resolve({ err, address, family })));
}

describe("directSslipSafeLookup", () => {
  it("pins the exact public IPv4 encoded by the immutable hostname without DNS", async () => {
    const result = await runDirect("93-184-216-34.sslip.io");
    expect(result).toEqual({ err: null, address: "93.184.216.34", family: 4 });
    expect(mockLookup).not.toHaveBeenCalled();
  });
  it.each(["127-0-0-1.sslip.io", "169-254-169-254.sslip.io", "999-1-1-1.sslip.io",
    "93-0184-216-34.sslip.io", "93-184-216-34.other.example"])("rejects unsafe or noncanonical direct host %s", async host => {
    expect((await runDirect(host)).err).toBeTruthy();
  });
  it("returns the same pinned address in all-results mode", async () => {
    expect(await runDirect("93-184-216-34.sslip.io", { all: true })).toEqual({ err: null, address: [{ address: "93.184.216.34", family: 4 }], family: undefined });
  });
});

describe("reservedAddressReason", () => {
  it.each([
    "10.240.0.1",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.1",
    "127.0.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "::1",
    "::ffff:10.240.0.1",
    "::ffff:7f00:1",
    "0:0:0:0:0:ffff:7f00:1",
    "0:0:0:0:0:ffff:a00:1",
    "192.0.0.8",
    "198.18.0.1",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b::7f00:1",
    "ff02::1",
  ])("flags %s as reserved", (ip) => {
    expect(reservedAddressReason(ip)).not.toBeNull();
  });

  it.each([
    "93.184.216.34",
    "11.0.0.1",
    "172.15.0.1",
    "172.32.0.1",
    "100.63.0.1",
    "100.128.0.1",
    [198, 20, 0, 1].join("."),
    "64:ff9b::5db8:d822",
    "2001:db8::1",
  ])("treats %s as public", (ip) => {
    expect(reservedAddressReason(ip)).toBeNull();
  });
});

describe("ssrfSafeLookup", () => {
  beforeEach(() => mockLookup.mockReset());

  it("passes through a public address (single result)", async () => {
    resolveTo([{ address: "93.184.216.34", family: 4 }]);
    const result = await run("example.com", {});
    expect(result.err).toBeNull();
    expect(result.address).toBe("93.184.216.34");
    expect(result.family).toBe(4);
  });

  it("returns the full list when options.all is set", async () => {
    resolveTo([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1::1", family: 6 },
    ]);
    const result = await run("example.com", { all: true });
    expect(result.err).toBeNull();
    expect(Array.isArray(result.address)).toBe(true);
  });

  it("blocks when the host resolves to a private IPv4 (DNS rebinding)", async () => {
    resolveTo([{ address: "10.240.0.5", family: 4 }]);
    const result = await run("rebind.attacker.example", {});
    expect(result.err).toBeTruthy();
    expect(result.err?.message).toContain("ssrf_blocked");
  });

  it("fails closed when ANY resolved address is private", async () => {
    resolveTo([
      { address: "203.0.113.4", family: 4 },
      { address: "192.168.1.1", family: 4 },
    ]);
    const result = await run("mixed.attacker.example", { all: true });
    expect(result.err).toBeTruthy();
    expect(result.err?.message).toContain("ssrf_blocked");
  });

  it("blocks IPv6 ULA resolutions", async () => {
    resolveTo([{ address: "fd00::1", family: 6 }]);
    const result = await run("v6.attacker.example", {});
    expect(result.err).toBeTruthy();
  });

  it("blocks a fully expanded IPv4-mapped loopback DNS answer", async () => {
    resolveTo([{ address: "0:0:0:0:0:ffff:7f00:1", family: 6 }]);
    const result = await run("mapped.attacker.example", {});
    expect(result.err).toBeTruthy();
    expect(result.err?.message).toContain("ssrf_blocked");
  });

  it("propagates a genuine DNS error", async () => {
    mockLookup.mockImplementation((_h: string, _o: unknown, cb: (...a: unknown[]) => void) => {
      cb(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }));
    });
    const result = await run("nonexistent.invalid", {});
    expect(result.err).toBeTruthy();
    expect(result.err?.code).toBe("ENOTFOUND");
  });

  it("fails when resolution returns no addresses", async () => {
    resolveTo([]);
    const result = await run("empty.example", {});
    expect(result.err).toBeTruthy();
  });
});

describe("privateNetworkSafeLookup", () => {
  beforeEach(() => mockLookup.mockReset());

  it("allows RFC1918/CGNAT/ULA/loopback addresses while still blocking metadata, unspecified, and link-local", async () => {
    const runPrivate = (host: string): Promise<LookupResult> =>
      new Promise((resolve) => {
        privateNetworkSafeLookup(host, {}, (err, address, family) => resolve({ err, address, family }));
      });

    resolveTo([{ address: "10.240.0.5", family: 4 }]);
    expect(await runPrivate("lan-gbrain.internal")).toEqual({ err: null, address: "10.240.0.5", family: 4 });

    resolveTo([{ address: "100.64.1.2", family: 4 }]);
    expect(await runPrivate("tailscale.internal")).toEqual({ err: null, address: "100.64.1.2", family: 4 });

    resolveTo([{ address: "127.0.0.1", family: 4 }]);
    expect(await runPrivate("local-gbrain.internal")).toEqual({ err: null, address: "127.0.0.1", family: 4 });

    for (const blockedIp of ["169.254.169.254", "100.100.100.200", "fd00:ec2::254", "0.0.0.0", "fe80::1"]) {
      resolveTo([{ address: blockedIp, family: blockedIp.includes(":") ? 6 : 4 }]);
      const res = await runPrivate("rebind.internal");
      expect(res.err?.message).toContain("ssrf_blocked");
    }
  });
});

describe("redirect handling", () => {
  afterEach(() => jest.restoreAllMocks());

  // A followed redirect would send the request to a host that never went
  // through checkOutboundUrlSafety, so the helpers do not follow one unless the
  // caller says so.
  it("does not follow redirects by default", async () => {
    const fetchSpy = jest.spyOn(globalThis, "fetch").mockResolvedValue({ status: 204 } as Response);

    await ssrfSafeFetch("https://example.com/probe");
    await directSslipSafeFetch("https://93-184-216-34.sslip.io/probe");

    expect(fetchSpy.mock.calls[0][1]).toMatchObject({ redirect: "manual" });
    expect(fetchSpy.mock.calls[1][1]).toMatchObject({ redirect: "manual" });
  });

  it("Wave 12: blocks redirect:follow SSRF override while allowing redirect:error", async () => {
    const fetchSpy = jest.spyOn(globalThis, "fetch").mockResolvedValue({ status: 204 } as Response);

    await expect(ssrfSafeFetch("https://example.com/probe", { redirect: "follow" })).rejects.toThrow(/ssrf_blocked/);
    await ssrfSafeFetch("https://example.com/probe", { redirect: "error" });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][1]).toMatchObject({ redirect: "error" });
  });

  it("blocks literal private/loopback/metadata IPs and localhost variants before calling fetch", async () => {
    const fetchSpy = jest.spyOn(globalThis, "fetch").mockResolvedValue({ status: 200 } as Response);
    for (const target of [
      "http://127.0.0.1/admin",
      "http://169.254.169.254/latest/meta-data/",
      "http://localhost./api",
      "http://sub.localhost/api",
    ]) {
      await expect(ssrfSafeFetch(target)).rejects.toThrow(/ssrf_blocked/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("env proxy delegation (NODE_USE_ENV_PROXY=1)", () => {
  const envKeys = ["NODE_USE_ENV_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"] as const;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    for (const k of envKeys) delete process.env[k];
  });

  afterEach(() => {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    jest.restoreAllMocks();
  });

  it("matches undici EnvHttpProxyAgent env precedence and empty-string shadowing", () => {
    expect(resolveEnvProxyConfig({ NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://provider-gate:8181" })).toEqual({
      httpProxy: undefined,
      httpsProxy: "http://provider-gate:8181",
      cacheKey: "\0http://provider-gate:8181",
    });
    expect(resolveEnvProxyConfig({ NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://provider-gate:8181", https_proxy: "" })).toBeNull();
    expect(resolveEnvProxyConfig({ NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://upper:8181", https_proxy: "http://lower:8181" })?.httpsProxy).toBe("http://lower:8181");
    expect(resolveEnvProxyConfig({ NODE_USE_ENV_PROXY: " 1 ", HTTPS_PROXY: "http://provider-gate:8181" })).toBeNull();
    expect(resolveEnvProxyConfig({ NODE_USE_ENV_PROXY: "0", HTTPS_PROXY: "http://provider-gate:8181" })).toBeNull();
  });

  it("uses EnvHttpProxyAgent when NODE_USE_ENV_PROXY=1 + HTTPS_PROXY, re-keys on proxy change, and preserves SSRF URL/redirect/sslip invariants", async () => {
    process.env.NODE_USE_ENV_PROXY = "1";
    process.env.HTTPS_PROXY = "http://provider-gate:8181";
    const fetchSpy = jest.spyOn(globalThis, "fetch").mockResolvedValue({ status: 200 } as Response);

    await ssrfSafeFetch("https://gbrain.example.com/status");
    const call1 = fetchSpy.mock.calls[0][1] as { dispatcher?: { constructor?: { name?: string } }; redirect?: string };
    expect(call1.dispatcher?.constructor?.name).toBe("EnvHttpProxyAgent");
    expect(call1.redirect).toBe("manual");

    process.env.HTTPS_PROXY = "http://provider-gate-2:8181";
    await ssrfSafeFetch("https://box-example.example.com/health");
    const call2 = fetchSpy.mock.calls[1][1] as { dispatcher?: { constructor?: { name?: string } } };
    expect(call2.dispatcher?.constructor?.name).toBe("EnvHttpProxyAgent");
    expect(call2.dispatcher).not.toBe(call1.dispatcher);

    await directSslipSafeFetch("https://93-184-216-34.sslip.io/health");
    const call3 = fetchSpy.mock.calls[2][1] as { dispatcher?: { constructor?: { name?: string } } };
    expect(call3.dispatcher?.constructor?.name).toBe("Agent");

    await ssrfSafeFetch("http://10.240.0.1/health", {}, { allowPrivateNetwork: true });
    await ssrfSafeFetch("http://192.168.1.1:11434/api/tags", {}, { allowPrivateNetwork: true });
    await ssrfSafeFetch("https://[2001:db8::1]/dns-query", {}, { allowPrivateNetwork: true });
    expect((fetchSpy.mock.calls[3][1] as { dispatcher?: { constructor?: { name?: string } } }).dispatcher?.constructor?.name).toBe("Agent");
    expect((fetchSpy.mock.calls[4][1] as { dispatcher?: { constructor?: { name?: string } } }).dispatcher?.constructor?.name).toBe("Agent");
    expect((fetchSpy.mock.calls[5][1] as { dispatcher?: { constructor?: { name?: string } } }).dispatcher?.constructor?.name).toBe("EnvHttpProxyAgent");

    await expect(ssrfSafeFetch("http://169.254.169.254/latest/meta-data/")).rejects.toThrow(/ssrf_blocked/);
    await expect(
      ssrfSafeFetch("http://169.254.169.254/latest/meta-data/", {}, { allowPrivateNetwork: true }),
    ).rejects.toThrow(/ssrf_blocked/);
    await expect(
      ssrfSafeFetch("http://[fd00:ec2::254]/latest/meta-data/", {}, { allowPrivateNetwork: true }),
    ).rejects.toThrow(/ssrf_blocked/);
    await expect(
      ssrfSafeFetch("http://100.100.100.200/latest/meta-data/", {}, { allowPrivateNetwork: true }),
    ).rejects.toThrow(/ssrf_blocked/);
    await expect(
      ssrfSafeFetch("http://0.0.0.0:8080/admin", {}, { allowPrivateNetwork: true }),
    ).rejects.toThrow(/ssrf_blocked/);
    await expect(
      ssrfSafeFetch("http://127.0.0.1:8080/admin"),
    ).rejects.toThrow(/ssrf_blocked/);
    await expect(
      directSslipSafeFetch("https://user:pass@93-184-216-34.sslip.io/probe"),
    ).rejects.toThrow(/embedded_credentials/);
    await expect(ssrfSafeFetch("https://user:pass@gbrain.example.com/?secret=leak")).rejects.toThrow(/ssrf_blocked/);
    let redactedMsg = "";
    try {
      await ssrfSafeFetch("https://user:secretpass@169.254.169.254/meta?token=leaked_tok");
    } catch (err) {
      redactedMsg = err instanceof Error ? err.message : String(err);
    }
    expect(redactedMsg).toContain("ssrf_blocked");
    expect(redactedMsg).not.toContain("secretpass");
    expect(redactedMsg).not.toContain("leaked_tok");
    await expect(ssrfSafeFetch("https://gbrain.example.com/", { redirect: "follow" })).rejects.toThrow(/ssrf_blocked/);
    expect(fetchSpy).toHaveBeenCalledTimes(6);
  });

  it("ignores caller-supplied dispatcher even when NODE_USE_ENV_PROXY=1", async () => {
    process.env.NODE_USE_ENV_PROXY = "1";
    process.env.HTTPS_PROXY = "http://provider-gate:8181";
    const fetchSpy = jest.spyOn(globalThis, "fetch").mockResolvedValue({ status: 200 } as Response);
    const rogue = { fake: true };

    await ssrfSafeFetch("https://gbrain.example.com/", { dispatcher: rogue } as unknown as RequestInit);
    const init = fetchSpy.mock.calls[0][1] as { dispatcher?: unknown };
    expect(init.dispatcher).not.toBe(rogue);
    expect((init.dispatcher as { constructor?: { name?: string } })?.constructor?.name).toBe("EnvHttpProxyAgent");
  });
});
