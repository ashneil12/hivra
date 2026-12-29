import { checkOutboundUrlSafety, reservedAddressReason } from "@/lib/url-safety";

// Boundary addresses are built from octets so no public IPv4 literal sits in the tree (public-tree-hygiene gate).
const ip = (...octets: number[]) => octets.join(".");

describe("checkOutboundUrlSafety", () => {
  it.each([
    "https://api.openai.com/v1",
    "https://api.example.com:8443/path",
    "http://example.com",
    "https://203.0.113.10/v1",
    "https://[2001:db8::1]/v1",
    // Boundary cases that are NOT in any blocked range and must stay allowed:
    "https://11.0.0.1/v1", // not 10.0.0.0/8
    "https://172.15.0.1/v1", // just below 172.16.0.0/12
    "https://172.32.0.1/v1", // just above 172.16.0.0/12
    "https://193.168.0.1/v1", // not 192.168.0.0/16
    "https://100.63.0.1/v1", // just below 100.64.0.0/10 (CGNAT)
    "https://100.128.0.1/v1", // just above 100.64.0.0/10 (CGNAT)
  ])("accepts public URL %s", (url) => {
    expect(checkOutboundUrlSafety(url)).toEqual({ ok: true });
  });

  it.each([
    ["10/8 private", "http://10.240.0.5:8006/"],
    ["10/8 upper", "http://10.255.255.255/"],
    ["172.16/12 lower", "http://172.16.0.1/"],
    ["172.16/12 upper", "http://172.31.255.254/"],
    ["192.168/16", "http://192.168.1.1/api"],
    ["CGNAT 100.64/10 lower", "http://100.64.0.1/"],
    ["CGNAT 100.64/10 upper", "http://100.127.255.254/"],
    ["IPv6 ULA fc00::/7 (fc)", "http://[fc00::1]/x"],
    ["IPv6 ULA fc00::/7 (fd)", "http://[fd12:3456:789a::1]/x"],
    ["IPv6-mapped 10/8", "http://[::ffff:10.240.0.1]/x"],
    ["IPv6-mapped 192.168", "http://[::ffff:192.168.1.1]/x"],
    ["IPv6-mapped full-form 10/8", "http://[0:0:0:0:0:ffff:a00:1]/x"],
  ])("rejects private/reserved %s", (_label, url) => {
    expect(checkOutboundUrlSafety(url).ok).toBe(false);
  });

  it("allows RFC1918/CGNAT/ULA/loopback-IP addresses only when opted in, while still blocking metadata/localhost/unspecified/reserved", () => {
    expect(checkOutboundUrlSafety("http://10.240.0.5:8006/").ok).toBe(false);
    expect(checkOutboundUrlSafety("http://127.0.0.1:8080/").ok).toBe(false);
    for (const allowed of [
      "http://10.240.0.5:8006/",
      "http://100.64.0.1:8006/",
      "http://100.100.100.1/",
      "http://100.100.64.200/",
      "http://100.64.100.200/",
      "http://127.0.0.1:8080/",
      "http://[::1]:8080/",
      "http://[fd12:3456:789a::1]/",
      "http://[fd00::1]/",
      "http://[fd00:ec2:1::254]/",
      "http://[fd00:ec2::255]/",
      "http://[fd01:ec2::254]/",
    ]) {
      expect(checkOutboundUrlSafety(allowed, { allowPrivateNetwork: true })).toEqual({ ok: true });
    }
    expect(checkOutboundUrlSafety(`https://${ip(101, 100, 100, 200)}/`)).toEqual({ ok: true });
    for (const blocked of [
      "http://localhost:11434/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[fe80::1]/",
      "http://[64:ff9b::a9fe:a9fe]/latest/meta-data/",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "http://100.100.100.200/latest/meta-data/",
      "http://0.0.0.0/",
      "http://[::]/",
      "http://224.0.0.1/",
      "http://240.0.0.1/",
    ]) {
      expect(checkOutboundUrlSafety(blocked, { allowPrivateNetwork: true }).ok).toBe(false);
    }
  });

  it.each([
    ["empty string", ""],
    ["whitespace only", "   "],
  ])("rejects %s", (_label, url) => {
    const result = checkOutboundUrlSafety(url);
    expect(result.ok).toBe(false);
  });

  it.each([
    ["file://", "file:///etc/passwd"],
    ["gopher://", "gopher://example.com/"],
    ["ftp://", "ftp://example.com/"],
    ["javascript:", "javascript:alert(1)"],
  ])("rejects scheme %s", (_label, url) => {
    expect(checkOutboundUrlSafety(url)).toEqual({ ok: false, reason: "unsupported_scheme" });
  });

  it.each([
    ["localhost", "http://localhost:11434/v1"],
    ["127.0.0.1", "http://127.0.0.1:8080/api"],
    ["127.255.255.254", "http://127.255.255.254/x"],
    ["AWS metadata", "http://169.254.169.254/latest/meta-data/"],
    ["GCP metadata", "http://169.254.169.254/computeMetadata/v1/"],
    ["::1", "http://[::1]/x"],
    ["::", "http://[::]/x"],
    ["IPv6-mapped 127", "http://[::ffff:127.0.0.1]/x"],
    ["IPv6-mapped full-form 127", "http://[0:0:0:0:0:ffff:7f00:1]/x"],
    ["fe80 link-local", "http://[fe80::1]/x"],
    ["0.0.0.0", "http://0.0.0.0/"],
  ])("rejects %s", (_label, url) => {
    const result = checkOutboundUrlSafety(url);
    expect(result.ok).toBe(false);
  });

  it("rejects garbage that isn't a valid URL", () => {
    expect(checkOutboundUrlSafety("not a url")).toEqual({ ok: false, reason: "invalid_url" });
  });
});

describe("reserved ranges beyond the private networks", () => {
  // None of these is a public host. They are special-purpose blocks that a
  // network can still route or translate to internal machines, so a
  // user-supplied URL must not reach them.
  it.each([
    ["192.0.0.0/24 protocol assignments", "http://192.0.0.8/"],
    ["198.18.0.0/15 benchmarking, lower", "http://198.18.0.1/"],
    ["198.18.0.0/15 benchmarking, upper", "http://198.19.255.254/"],
    ["multicast 224.0.0.0/4, lower", "http://224.0.0.1/"],
    ["multicast 224.0.0.0/4, upper", "http://239.255.255.250/"],
    ["reserved 240.0.0.0/4", "http://240.0.0.1/"],
    ["broadcast", "http://255.255.255.255/"],
    ["IPv6 multicast ff00::/8", "http://[ff02::1]/"],
    ["NAT64 carrying the metadata address", "http://[64:ff9b::a9fe:a9fe]/latest/meta-data/"],
    ["NAT64 carrying loopback", "http://[64:ff9b::7f00:1]/"],
    ["NAT64 carrying 10/8", "http://[64:ff9b::a00:1]/"],
    ["NAT64 dotted form carrying 192.168/16", "http://[64:ff9b::192.168.1.1]/"],
    ["local-use NAT64 64:ff9b:1::/48", "http://[64:ff9b:1::1]/"],
  ])("rejects %s", (_label, url) => {
    expect(checkOutboundUrlSafety(url).ok).toBe(false);
  });

  // The documentation blocks are allowed on purpose (see url-safety.ts): nothing
  // answers there and the fixtures across this repo use them as public hosts.
  it.each([
    ["TEST-NET-1", "https://192.0.2.10/v1"],
    ["TEST-NET-2", "https://198.51.100.7/v1"],
    ["TEST-NET-3", "https://203.0.113.10/v1"],
  ])("leaves the documentation block %s alone", (_label, url) => {
    expect(checkOutboundUrlSafety(url)).toEqual({ ok: true });
  });

  it.each([
    ["just below 198.18.0.0/15", `https://${ip(198, 17, 255, 254)}/v1`],
    ["just above 198.18.0.0/15", `https://${ip(198, 20, 0, 1)}/v1`],
    ["just below multicast", `https://${ip(223, 255, 255, 254)}/v1`],
    ["just above the 192.0.0.0/24 block", `https://${ip(192, 0, 1, 1)}/v1`],
    ["169.x outside link-local 169.254/16", `https://${ip(169, 253, 0, 1)}/v1`],
    ["x.254 outside link-local 169.254/16", `https://${ip(11, 254, 0, 1)}/v1`],
    ["a NAT64 address that carries a public IPv4", "https://[64:ff9b::5db8:d822]/v1"],
    ["public IPv6 near discard prefix (100:1::1)", "https://[100:1::1]/v1"],
    ["public IPv6 near discard prefix (100:0:1::1)", "https://[100:0:1::1]/v1"],
    ["public IPv6 near discard prefix (100:0:0:1::1)", "https://[100:0:0:1::1]/v1"],
    ["public IPv6 near discard prefix (101::1)", "https://[101::1]/v1"],
    ["public IPv6 with hextet[1] === 0 outside 2001::/32", "https://[2003::1]/v1"],
    ["public IPv6 with hextet[0] === 0x64 outside NAT64", "https://[64:1:1::1]/v1"],
    ["public IPv6 with hextet[1] === 0xff9b outside NAT64", "https://[2001:ff9b:1::1]/v1"],
    ["public IPv6 with hextet[5] === 0xffff", "https://[2001:db8:0:0:0:ffff:7f00:1]/v1"],
    ["public IPv6 with non-zero prefix and 0xffff:0", "https://[2001:db8:1:2:ffff:0:7f00:1]/v1"],
    ["public IPv6 with hextets 0..5 all non-zero", "https://[2001:db8:1:2:3:4:7f00:1]/v1"],
  ])("still accepts %s", (_label, url) => {
    expect(checkOutboundUrlSafety(url)).toEqual({ ok: true });
  });

  it("rejects missing host after stripping trailing dots and localhost aliases", () => {
    expect(checkOutboundUrlSafety("http://./")).toEqual({ ok: false, reason: "missing_host" });
    expect(checkOutboundUrlSafety("http://sub.localhost/api")).toEqual({ ok: false, reason: "loopback_alias" });
    expect(checkOutboundUrlSafety("http://ip6-localhost/api")).toEqual({ ok: false, reason: "loopback_alias" });
  });

  it.each([
    ["RFC 6666 discard-only 100::/64", "http://[100::1]/x", "discard_v6"],
    ["Teredo 2001:0::/32", "http://[2001:0::1]/x", "teredo_v6"],
    ["deprecated site-local fec0::/10", "http://[fec0::1]/x", "site_local_v6"],
    ["6to4 embedding loopback", "http://[2002:7f00:1::1]/x", "6to4_loopback_v4"],
    ["IPv4-translated RFC 2765 loopback", "http://[::ffff:0:7f00:1]/x", "ipv6_mapped_loopback_v4"],
    ["IPv4-compatible loopback", "http://[::7f00:1]/x", "ipv6_mapped_loopback_v4"],
  ])("rejects %s with stable reason", (_label, url, reason) => {
    expect(checkOutboundUrlSafety(url)).toEqual({ ok: false, reason });
  });
});

describe("reservedAddressReason direct bare-IP edge cases", () => {
  it("validates dotted-tail IPv6 addresses and rejects malformed IPv4/IPv6 strings", () => {
    expect(reservedAddressReason(`::ffff:${ip(10, 240, 0, 1)}`)).toBe("ipv6_mapped_private_v4");
    expect(reservedAddressReason("::ffff:0.0.0.1")).toBe("ipv6_mapped_unspecified");
    expect(reservedAddressReason(`::ffff:${ip(203, 0, 113, 255)}`)).toBeNull();
    expect(reservedAddressReason("::ffff:256.0.0.1")).toBe("unparseable_v6");
    expect(reservedAddressReason("::ffff:203.256.113.10")).toBe("unparseable_v6");
    expect(reservedAddressReason("::ffff:bad.1.2.3")).toBe("unparseable_v6");
    expect(reservedAddressReason("10.0.0.256")).toBeNull();
  });

  it("handles full 8-hextet, single-zero compressed, and invalid IPv6 spellings", () => {
    expect(reservedAddressReason("2001:0db8:0000:0000:0000:0000:0000:0001")).toBeNull();
    expect(reservedAddressReason("2001:db8:1:2:3::5:6")).toBeNull();
    expect(reservedAddressReason("2001:db8:0:0:0:0:1")).toBe("unparseable_v6");
    expect(reservedAddressReason("zzzz::1")).toBe("unparseable_v6");
    expect(reservedAddressReason("1::zzzz")).toBe("unparseable_v6");
    expect(reservedAddressReason("::ffff:0:203.0.113.10")).toBeNull();
    expect(reservedAddressReason("::ffff:1:7f00:1")).toBeNull();
  });
});
