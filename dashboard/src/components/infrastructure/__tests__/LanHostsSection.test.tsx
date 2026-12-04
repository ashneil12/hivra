/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { LanHostsSection } from "../LanHostsSection";

describe("LanHostsSection", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = jest.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.resetAllMocks();
  });

  it("renders 1-button Host CTA, Customize drawer, LAN discovery, and Remote Control workspace", async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            hosts: [
              {
                id: "00000000-0000-4000-8000-000000000001",
                nodeId: "node-1",
                name: "Spare Windows Laptop",
                hostname: "spare-win",
                platform: "windows",
                arch: "x64",
                lanAddresses: ["192.168.1.42"],
                daemonPort: 41235,
                status: "online",
                lastSeenAt: "2026-12-02T00:00:00.000Z",
                capabilities: { cpuCores: 8, memoryGb: 16, lidClosedAwake: true },
                settings: {
                  lidClosedAwake: true,
                  allowRemoteCommands: true,
                  allowScreenStream: true,
                  allowAgents: true,
                  lanDiscoverable: true,
                },
              },
            ],
            localDiscoverySupported: true,
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            supported: true,
            hosts: [
              {
                nodeId: "node-2",
                name: "Basement Linux Box",
                hostname: "basement",
                platform: "linux",
                arch: "x64",
                address: "192.168.1.55",
                daemonPort: 41235,
                pairingHint: "XY***99",
                capabilities: { cpuCores: 4, memoryGb: 8 },
              },
            ],
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            claimToken: "hvc_ui_test",
            hubUrl: "https://hivra.cloud",
            expiresAt: "2026-12-02T03:05:00.000Z",
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            commands: [
              {
                id: "00000000-0000-4000-8000-000000000040",
                kind: "shell",
                command: "uname -a",
                status: "completed",
                exitCode: 0,
                stdout: "Windows_NT\n",
                stderr: "",
                resultJson: null,
                createdAt: "2026-12-02T00:00:00.000Z",
                completedAt: "2026-12-02T00:00:01.000Z",
              },
            ],
          },
        }),
      });

    render(<LanHostsSection />);

    await waitFor(() => {
      expect(screen.getByText("Spare Windows Laptop")).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: /turn this computer into a hivra host/i })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /scan local network/i }));
    await waitFor(() => {
      expect(screen.getByText("Basement Linux Box")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /^customize$/i }));
    fireEvent.click(screen.getByRole("button", { name: /generate 5-min join command/i }));
    await waitFor(() => {
      expect(screen.getByText(/--claim-token hvc_ui_test/)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /open computer/i }));
    await waitFor(() => {
      expect(screen.getByText(/Windows_NT/)).toBeTruthy();
    });
  });

  it("connects coding agents via /api/cli/auth/exchange-code and shows CLI fallback + MCP JSON", async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { hosts: [], localDiscoverySupported: false } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            code: "hvx_ui_agent_connect_1234567890",
            hubUrl: "https://hivra.cloud",
            deepLinkUrl: "hivra://agents/connect?hub=https%3A%2F%2Fhivra.cloud&code=hvx_ui_agent_connect_1234567890",
            expiresAt: "2026-12-02T23:05:00.000Z",
          },
        }),
      });

    render(<LanHostsSection />);

    const connectBtn = await screen.findByRole("button", { name: /connect coding agents/i });
    fireEvent.click(connectBtn);

    await waitFor(() => {
      expect(
        screen.getByText("npx @hivra/cli agents install --hub https://hivra.cloud --code hvx_ui_agent_connect_1234567890"),
      ).toBeTruthy();
    });
    expect(screen.getByText(/Connect T3 Code, Claude Code, Codex, Cursor, Windsurf & Antigravity/)).toBeTruthy();
  });

  it("toggles Pause Agents and lists/revokes Connected Keys via /api/cli/sessions", async () => {
    const sampleHost = {
      id: "00000000-0000-4000-8000-000000000002",
      nodeId: "node-pause-1",
      name: "Workstation Mac",
      hostname: "workstation.local",
      platform: "macos",
      arch: "arm64",
      lanAddresses: ["192.168.1.50"],
      daemonPort: 45821,
      sshPort: 22,
      status: "online",
      lastSeenAt: "2026-12-02T00:00:00.000Z",
      capabilities: { cpuCount: 10, memoryGb: 32, lidClosedAwake: true },
      settings: {
        lidClosedAwake: true,
        allowRemoteCommands: true,
        allowDesktopStream: true,
        allowAgents: true,
        lanDiscoverable: true,
        agentIsolationMode: "docker-subnet",
        agentSubnetCidr: "10.240.42.0/24",
        agentEgressPolicy: "internet-no-lan",
        workspaceRoot: "",
        maxAgentCpu: 2,
        maxAgentMemoryGb: 4,
      },
    };
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { hosts: [sampleHost], localDiscoverySupported: false } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: { host: { ...sampleHost, settings: { ...sampleHost.settings, allowAgents: false } } },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            sessions: [
              {
                id: "00000000-0000-4000-8000-000000000077",
                label: "Claude Code Laptop",
                tokenPrefix: "hvu_abcd",
                scopes: ["hosts:read", "hosts:write"],
                lastUsedAt: null,
                createdAt: "2026-12-02T00:00:00.000Z",
              },
            ],
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { revoked: true } }),
      });

    render(<LanHostsSection />);

    const pauseBtn = await screen.findByRole("button", { name: /pause agents/i });
    fireEvent.click(pauseBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /resume agents/i })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /connected keys/i }));
    await waitFor(() => {
      expect(screen.getByText("Claude Code Laptop")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /^revoke$/i }));
    await waitFor(() => {
      expect(screen.queryByText("Claude Code Laptop")).toBeNull();
    });
  });

  it("renders job logs and discovered listening services inside the Jobs & Services tab", async () => {
    const sampleHost = {
      id: "00000000-0000-4000-8000-000000000003",
      nodeId: "node-jobs-1",
      name: "GPU Rig",
      hostname: "gpu.local",
      platform: "linux",
      arch: "x64",
      lanAddresses: ["192.168.1.99"],
      daemonPort: 45821,
      sshPort: 22,
      status: "online",
      lastSeenAt: "2026-12-02T00:00:00.000Z",
      capabilities: { cpuCount: 16, memoryGb: 64, lidClosedAwake: true },
    };
    const commandsPayload = {
      success: true,
      data: {
        commands: [
          {
            id: "00000000-0000-4000-8000-000000000101",
            hostNodeId: sampleHost.id,
            kind: "job_logs",
            command: '{"jobId":"job-abc123"}',
            status: "completed",
            exitCode: 0,
            stdout: "BUILD_STEP_OK_LINE",
            stderr: "",
            resultJson: { job: { id: "job-abc123", status: "completed" } },
            createdAt: "2026-12-02T00:00:00.000Z",
          },
          {
            id: "00000000-0000-4000-8000-000000000102",
            hostNodeId: sampleHost.id,
            kind: "service_list",
            command: "{}",
            status: "completed",
            exitCode: 0,
            stdout: ":11434 Ollama",
            stderr: "",
            resultJson: {
              services: [{ port: 11434, bindAddress: "127.0.0.1", label: "Ollama", pid: 4102 }],
            },
            createdAt: "2026-12-02T00:00:00.000Z",
          },
        ],
      },
    };
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { hosts: [sampleHost], localDiscoverySupported: false } }),
      })
      .mockResolvedValue({
        ok: true,
        json: async () => commandsPayload,
      });

    render(<LanHostsSection />);
    await waitFor(() => {
      expect(screen.getByText("GPU Rig")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /open computer/i }));
    const jobsTab = await screen.findByRole("button", { name: /jobs & services/i });
    fireEvent.click(jobsTab);

    await waitFor(() => {
      expect(screen.getByText(/BUILD_STEP_OK_LINE/)).toBeTruthy();
    });
    expect(screen.getByText(":11434 (127.0.0.1)")).toBeTruthy();
    expect(screen.getByText(/Ollama · pid 4102/)).toBeTruthy();
  });

  it("skips 2.5s host and command polling while the tab is hidden and resumes when visible", async () => {
    jest.useFakeTimers();
    const sampleHost = {
      id: "00000000-0000-4000-8000-000000000099",
      nodeId: "node-vis",
      name: "Visibility Test Host",
      hostname: "vis-host",
      platform: "linux",
      arch: "x64",
      lanAddresses: ["192.168.1.99"],
      daemonPort: 41235,
      status: "online",
      lastSeenAt: "2026-12-04T00:00:00.000Z",
      capabilities: { cpuCores: 4, memoryGb: 8 },
      settings: {
        lidClosedAwake: true,
        allowRemoteCommands: true,
        allowScreenStream: true,
        allowAgents: true,
        lanDiscoverable: true,
      },
    };
    const fetchMock = global.fetch as jest.Mock;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/commands")) {
        return { ok: true, json: async () => ({ success: true, data: { commands: [] } }) };
      }
      return { ok: true, json: async () => ({ success: true, data: { hosts: [sampleHost], localDiscoverySupported: false } }) };
    });

    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    try {
      render(<LanHostsSection />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      fireEvent.click(screen.getByRole("button", { name: /open computer/i }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const callsWhileHiddenStart = fetchMock.mock.calls.length;

      // Advance multiple 2.5s intervals while hidden — zero extra fetches.
      await act(async () => {
        jest.advanceTimersByTime(10_000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchMock).toHaveBeenCalledTimes(callsWhileHiddenStart);

      // Return to visible — next 2.5s tick fetches commands + hosts.
      Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
      await act(async () => {
        jest.advanceTimersByTime(2_500);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchMock.mock.calls.length).toBeGreaterThan(callsWhileHiddenStart);
    } finally {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
      jest.useRealTimers();
    }
  });
});
