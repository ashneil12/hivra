/** @jest-environment node */

import { fetchSafeWebUiUrl, filterSafeWebUiCandidates } from "@/lib/webui/safe-fetch";

describe("webui safe-fetch boundary (Red-Team Surface 5/6)", () => {
  const prevAuthMode = process.env.HIVRA_AUTH_MODE;
  const prevInsecureTls = process.env.ALLOW_INSECURE_GATEWAY_TLS;

  afterEach(() => {
    jest.restoreAllMocks();
    if (prevAuthMode === undefined) delete process.env.HIVRA_AUTH_MODE;
    else process.env.HIVRA_AUTH_MODE = prevAuthMode;
    if (prevInsecureTls === undefined) delete process.env.ALLOW_INSECURE_GATEWAY_TLS;
    else process.env.ALLOW_INSECURE_GATEWAY_TLS = prevInsecureTls;
  });

  it("drops private Proxmox instanceIpv4 fallbacks when a safe public HTTPS candidate exists", () => {
    delete process.env.HIVRA_AUTH_MODE;
    const candidates = [
      "https://box-1.agents.hermesos.cloud/api/health",
      "http://10.250.20.42:8650/api/health",
      "http://169.254.169.254/latest/meta-data/",
    ];
    expect(filterSafeWebUiCandidates(candidates)).toEqual([
      "https://box-1.agents.hermesos.cloud/api/health",
    ]);
  });

  it("retains private candidates when HIVRA_AUTH_MODE=local", () => {
    process.env.HIVRA_AUTH_MODE = "local";
    const candidates = ["http://10.250.20.42:8650/api/health"];
    expect(filterSafeWebUiCandidates(candidates)).toEqual(candidates);
  });

  it("fails closed with redacted errors on private/metadata targets with zero network fetches", async () => {
    delete process.env.HIVRA_AUTH_MODE;
    delete process.env.ALLOW_INSECURE_GATEWAY_TLS;
    const fetchSpy = jest.spyOn(global, "fetch");

    let msg = "";
    try {
      await fetchSafeWebUiUrl("http://user:pw@169.254.169.254/latest/meta-data/?token=secret123", {
        method: "GET",
      });
    } catch (err) {
      msg = err instanceof Error ? err.message : String(err);
    }
    expect(msg).toMatch(/ssrf_blocked/i);
    expect(msg).not.toContain("secret123");
    expect(msg).not.toContain("pw");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("enforces redirect: error by default, coerces follow to error, and preserves manual", async () => {
    delete process.env.HIVRA_AUTH_MODE;
    delete process.env.ALLOW_INSECURE_GATEWAY_TLS;
    const fetchSpy = jest
      .spyOn(global, "fetch")
      .mockResolvedValue(new Response("ok", { status: 200 }));

    await fetchSafeWebUiUrl("https://203.0.113.10:8443/api/ping", { method: "GET" });
    expect(fetchSpy).toHaveBeenLastCalledWith(
      "https://203.0.113.10:8443/api/ping",
      expect.objectContaining({ redirect: "error" }),
    );

    await fetchSafeWebUiUrl("http://203.0.113.10:8080/api/ping", {
      method: "GET",
      redirect: "follow",
    });
    expect(fetchSpy).toHaveBeenLastCalledWith(
      "http://203.0.113.10:8080/api/ping",
      expect.objectContaining({ redirect: "error" }),
    );

    await fetchSafeWebUiUrl("http://203.0.113.10:8080/api/ping", {
      method: "GET",
      redirect: "manual",
    });
    expect(fetchSpy).toHaveBeenLastCalledWith(
      "http://203.0.113.10:8080/api/ping",
      expect.objectContaining({ redirect: "manual" }),
    );
  });
});
