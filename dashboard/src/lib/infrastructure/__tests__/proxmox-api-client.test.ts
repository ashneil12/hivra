import {
  parseProxmoxApiToken,
  PROXMOX_REQUIRED_PRIVILEGES,
  ProxmoxApiClient,
} from "../proxmox-api-client";

describe("ProxmoxApiClient", () => {
  const sampleToken = ["hivra@pam!agent", "test-secret-token-value-1234"].join("=");

  it("parses valid API tokens and rejects malformed ones without leaking secrets", () => {
    const parsed = parseProxmoxApiToken(sampleToken);
    expect(parsed.tokenId).toBe("hivra@pam!agent");
    expect(parsed.fingerprint).toHaveLength(64);
    expect(() => parseProxmoxApiToken("bad-format")).toThrow(/user@realm!tokenid=secret/);
  });

  it("verifies privileges, lists QEMU VMs, and runs QEMU Guest Agent commands", async () => {
    let pollCount = 0;
    const allPerms = Object.fromEntries(PROXMOX_REQUIRED_PRIVILEGES.map((p) => [p, 1]));

    const client = new ProxmoxApiClient({
      baseUrl: "https://proxmox.example.com:8006",
      apiToken: sampleToken,
      sleepImpl: async () => {},
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method || "GET";
        if (url.endsWith("/version")) {
          return new Response(JSON.stringify({ data: { version: "8.3.2" } }), { status: 200 });
        }
        if (url.endsWith("/access/permissions")) {
          return new Response(JSON.stringify({ data: { "/vms": allPerms } }), { status: 200 });
        }
        if (url.includes("/cluster/resources?type=vm")) {
          return new Response(
            JSON.stringify({
              data: [
                { vmid: 101, name: "agent-vm-1", status: "running", node: "node-a", maxcpu: 4, maxmem: 4294967296, type: "qemu" },
                { vmid: 102, name: "lxc-ignored", status: "running", node: "node-a", type: "lxc" },
              ],
            }),
            { status: 200 },
          );
        }
        if (method === "POST" && url.endsWith("/qemu/101/agent/exec")) {
          const parsedBody = JSON.parse(String(init?.body || "{}"));
          expect(parsedBody).toEqual({ command: ["echo", "hello-guest"] });
          expect("arg" in parsedBody).toBe(false);
          return new Response(JSON.stringify({ data: { pid: 4242 } }), { status: 200 });
        }
        if (url.includes("/qemu/101/agent/exec-status?pid=4242")) {
          pollCount += 1;
          return new Response(
            JSON.stringify({
              data: pollCount === 1
                ? { exited: 0 }
                : { exited: 1, exitcode: 0, "out-data": "hello-guest\n", "err-data": "" },
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });

    const verified = await client.verify();
    expect(verified.ok).toBe(true);
    expect(verified.version).toBe("8.3.2");

    const servers = await client.listServers();
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({ id: "101", name: "agent-vm-1", node: "node-a", memoryMb: 4096 });

    const execRes = await client.execGuestCommand("101", ["echo", "hello-guest"]);
    expect(execRes).toEqual({ exitCode: 0, stdout: "hello-guest\n", stderr: "" });
    expect(pollCount).toBe(2);
  });
});
