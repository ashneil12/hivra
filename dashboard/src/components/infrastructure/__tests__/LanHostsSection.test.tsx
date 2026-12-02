/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
});
