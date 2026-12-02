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

  it("renders paired LAN hosts and allows scanning for nearby hosts", async () => {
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
      });

    render(<LanHostsSection />);

    await waitFor(() => {
      expect(screen.getByText("Spare Windows Laptop")).toBeTruthy();
    });
    expect(screen.getByText(/lid-closed awake/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /scan local network/i }));

    await waitFor(() => {
      expect(screen.getByText("Basement Linux Box")).toBeTruthy();
    });

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        data: {
          claimToken: "hvc_ui_test",
          expiresAt: "2026-12-02T03:05:00.000Z",
          joinCommand: "npx @hivra/cli host enable --lid-closed --hub https://hivra.cloud --claim-token hvc_ui_test",
        },
      }),
    });

    fireEvent.click(screen.getByRole("button", { name: /generate 5-min join command/i }));

    await waitFor(() => {
      expect(screen.getByText(/--claim-token hvc_ui_test/)).toBeTruthy();
    });
  });
});
