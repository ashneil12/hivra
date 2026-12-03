/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FleetOsPanel } from "../FleetOsPanel";

const sampleHosts = [
  {
    id: "00000000-0000-4000-8000-000000000601",
    name: "linux-machine",
    status: "online" as const,
    platform: "linux",
    settings: { machineRole: "main-hub" },
  },
];

describe("FleetOsPanel", () => {
  beforeEach(() => {
    global.fetch = jest.fn();
  });

  afterEach(() => {
    jest.resetAllMocks();
  });

  it("stays lazy on initial render and loads all 5 Fleet OS tabs when opened", async () => {
    (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
      if (url.includes("/fleet/projects")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: { projects: [{ id: "p1", name: "Pluto", slug: "pluto", alphaHostId: sampleHosts[0].id, alphaPath: "~/pluto", peerTargets: [], syncMode: "two-way-safe", status: "active", lastSyncedAt: null }] },
          }),
        };
      }
      if (url.includes("/fleet/previews")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: { previews: [{ id: "pr1", hostId: sampleHosts[0].id, label: "Ras Cloud", slug: "ras-cloud", targetPort: 8080, accessMode: "owner-only", proxyPath: "/api/infrastructure/fleet/previews/pr1/proxy", tailnetDirectUrl: null }] },
          }),
        };
      }
      if (url.includes("/fleet/models")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: { accounts: [{ id: "m1", label: "Claude #1", provider: "anthropic", hostId: null, keyPreview: "sk-ant...1234", models: ["*"], priority: 10, inCooldown: false, totalRequests: 12, lastError: null }] },
          }),
        };
      }
      if (url.includes("/fleet/secrets")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: { secrets: [{ id: "s1", environment: "default", projectSlug: "pluto", keyName: "DATABASE_URL", valuePreview: "postgr...5432", lastInjectedAt: null }] },
          }),
        };
      }
      if (url.includes("/fleet/services")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: { services: [{ id: "sv1", hostId: sampleHosts[0].id, hostName: "linux-machine", kind: "runner", name: "rbench runner", port: 9000, shareUri: null, mountPoint: null, status: "healthy" }] },
          }),
        };
      }
      return { ok: true, json: async () => ({ success: true, data: {} }) };
    });

    render(<FleetOsPanel hosts={sampleHosts} />);
    expect(global.fetch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /open fleet os/i }));
    await waitFor(() => expect(screen.getByText("Pluto")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /tailnet & previews/i }));
    await waitFor(() => expect(screen.getByText("Ras Cloud")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /model gateway/i }));
    await waitFor(() => expect(screen.getByText("Claude #1")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /fleet secrets/i }));
    await waitFor(() => expect(screen.getByText("DATABASE_URL")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /services, nas & overflow/i }));
    await waitFor(() => expect(screen.getByText("rbench runner")).toBeTruthy());
  });

  it("supports 2-click Delete, Check Health, and displays COOLDOWN errors", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    (global.fetch as jest.Mock).mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method || "GET";
      calls.push({ url, method });
      if (url.includes("/fleet/projects")) {
        return { ok: true, json: async () => ({ success: true, data: { projects: [] } }) };
      }
      if (url.includes("/fleet/models")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              accounts: [
                {
                  id: "m-cool",
                  label: "OpenAI #1",
                  provider: "openai",
                  hostId: null,
                  keyPreview: "••••1234",
                  models: ["*"],
                  priority: 10,
                  inCooldown: true,
                  totalRequests: 4,
                  lastError: "openai HTTP 429",
                },
              ],
            },
          }),
        };
      }
      if (url.includes("/fleet/services/sv1") && method === "POST") {
        return { ok: true, json: async () => ({ success: true, data: { service: { id: "sv1", status: "healthy" } } }) };
      }
      if (url.includes("/fleet/services/sv1") && method === "DELETE") {
        return { ok: true, json: async () => ({ success: true, data: { deleted: true } }) };
      }
      if (url.includes("/fleet/services")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              services: [
                {
                  id: "sv1",
                  hostId: sampleHosts[0].id,
                  hostName: "linux-machine",
                  kind: "runner",
                  name: "rbench runner",
                  port: 9000,
                  shareUri: null,
                  mountPoint: null,
                  status: "unknown",
                },
              ],
            },
          }),
        };
      }
      return { ok: true, json: async () => ({ success: true, data: {} }) };
    });

    render(<FleetOsPanel hosts={sampleHosts} />);
    fireEvent.click(screen.getByRole("button", { name: /open fleet os/i }));
    fireEvent.click(screen.getByRole("button", { name: /model gateway/i }));
    await waitFor(() => expect(screen.getByText(/Last error: openai HTTP 429/i)).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /services, nas & overflow/i }));
    await waitFor(() => expect(screen.getByText("rbench runner")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /check health/i }));
    await waitFor(() => expect(screen.getByText(/rbench runner: healthy/i)).toBeTruthy());
    await waitFor(() => expect((screen.getByRole("button", { name: /^delete$/i }) as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(screen.getByRole("button", { name: /^delete$/i }));
    const confirmBtn = await screen.findByRole("button", { name: /confirm delete/i });
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/fleet/services/sv1") && c.method === "DELETE")).toBe(true));
  });
});
