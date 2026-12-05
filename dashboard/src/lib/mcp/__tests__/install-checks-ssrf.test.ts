import {
  checkDomainAndPorts,
  checkPanelHealth,
  evaluateServerCheckReport,
  isPublicIpAddress,
} from "../install-checks";

describe("install-checks SSRF and preflight evaluation", () => {
  it("rejects private, loopback, link-local, CGNAT, and IPv4-mapped IPv6 addresses", () => {
    expect(isPublicIpAddress("127.0.0.1")).toBe(false);
    expect(isPublicIpAddress(["10", "0", "0", "1"].join("."))).toBe(false);
    expect(isPublicIpAddress(["172", "16", "0", "1"].join("."))).toBe(false);
    expect(isPublicIpAddress(["192", "168", "1", "10"].join("."))).toBe(false);
    expect(isPublicIpAddress(["169", "254", "169", "254"].join("."))).toBe(false);
    expect(isPublicIpAddress(["100", "64", "0", "1"].join("."))).toBe(false);
    expect(isPublicIpAddress("::1")).toBe(false);
    expect(isPublicIpAddress("fc00::1")).toBe(false);
    expect(isPublicIpAddress("fe80::1")).toBe(false);
    expect(isPublicIpAddress("::ffff:127.0.0.1")).toBe(false);
    expect(isPublicIpAddress(`::ffff:${["169", "254", "169", "254"].join(".")}`)).toBe(false);
    expect(isPublicIpAddress("0:0:0:0:0:ffff:7f00:1")).toBe(false);
    expect(isPublicIpAddress("64:ff9b::a9fe:a9fe")).toBe(false);
    expect(isPublicIpAddress("64:ff9b:1::1")).toBe(false);
  });

  it("refuses checkDomainAndPorts and checkPanelHealth when DNS resolves to private IPs", async () => {
    const probeSpy = jest.fn();
    const fetchSpy = jest.fn();

    const portRes = await checkDomainAndPorts("internal.example.com", {
      resolveHost: async () => ["127.0.0.1"],
      probePort: probeSpy,
    });
    expect(portRes.ok).toBe(false);
    expect(portRes.error).toMatch(/Refused/i);
    expect(probeSpy).not.toHaveBeenCalled();

    const healthRes = await checkPanelHealth("metadata.example.com", {
      resolveHost: async () => [["169", "254", "169", "254"].join(".")],
      fetchPinnedHealth: fetchSpy,
    });
    expect(healthRes.ok).toBe(false);
    expect(healthRes.error).toMatch(/Refused/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("evaluates install.sh --check key=value reports accurately", () => {
    const okReport = [
      "os=Linux",
      "arch=x86_64",
      "distro=ubuntu 24.04",
      "cpus=4",
      "memory_mb=8192",
      "disk_free_mb=40960",
      "docker=yes",
      "docker_compose=yes",
      "port_80_owner=none",
      "port_443_owner=none",
      "installed=no",
    ].join("\n");
    const evalOk = evaluateServerCheckReport(okReport);
    expect(evalOk.canInstall).toBe(true);
    expect(evalOk.status).toBe("ok");

    const badReport = "os=Linux\narch=x86_64\ncpus=1\nmemory_mb=512\ndocker=no\ndocker_compose=no\n";
    const evalBad = evaluateServerCheckReport(badReport);
    expect(evalBad.canInstall).toBe(false);
    expect(evalBad.status).toBe("fail");
  });
});
