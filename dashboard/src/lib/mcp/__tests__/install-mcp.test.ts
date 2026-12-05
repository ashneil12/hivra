import { handleInstallMcpPayload } from "../install-mcp";

describe("accountless Install MCP server", () => {
  it("handles initialize, tools/list, and interactive plan_install flow", async () => {
    const init = (await handleInstallMcpPayload({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    })) as { result: { protocolVersion: string; serverInfo: { name: string }; instructions: string } };
    expect(init.result.protocolVersion).toBe("2025-11-25");
    expect(init.result.serverInfo.name).toBe("hivra-install");
    expect(init.result.instructions).toContain("Never ask for");

    const toolsRes = (await handleInstallMcpPayload({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    })) as { result: { tools: Array<{ name: string }> } };
    expect(toolsRes.result.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "get_latest_release",
        "plan_install",
        "check_server_report",
        "check_domain_and_ports",
        "check_panel_health",
      ]),
    );

    const step1 = (await handleInstallMcpPayload({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "plan_install", arguments: {} },
    })) as { result: { content: Array<{ text: string }> } };
    const plan1 = JSON.parse(step1.result.content[0].text);
    expect(plan1.ready).toBe(false);
    expect(plan1.questions[0].id).toBe("target");

    const step2 = (await handleInstallMcpPayload({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "plan_install",
        arguments: { target: "self_host_vps", ssh: "root@vps.example.com", domain: "panel.example.com" },
      },
    })) as { result: { content: Array<{ text: string }> } };
    const plan2 = JSON.parse(step2.result.content[0].text);
    expect(plan2.ready).toBe(true);
    expect(plan2.steps.some((s: { kind: string }) => s.kind === "confirm_run")).toBe(true);

    const step3 = (await handleInstallMcpPayload({
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: {
        name: "plan_install",
        arguments: { target: "self_host_vps", ssh: "root@vps.example.com", domain: "panel.example.com", dir: "/opt/hivra" },
      },
    })) as { result: { content: Array<{ text: string }> } };
    const plan3 = JSON.parse(step3.result.content[0].text);
    const installStep = plan3.steps.find((s: { kind: string }) => s.kind === "confirm_run");
    expect(installStep.command).toContain("--dir");
    expect(installStep.command).toContain("'\\''/opt/hivra'\\''");
  });

  it("enforces rate limit on network check tools", async () => {
    const res = (await handleInstallMcpPayload(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "check_domain_and_ports", arguments: { domain: "panel.example.com" } },
      },
      { allowNetworkCheck: () => false },
    )) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain("Rate limit");
  });
});
