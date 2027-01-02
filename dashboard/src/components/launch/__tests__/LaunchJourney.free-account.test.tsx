/** @jest-environment jsdom */
// A free account on Launch: Hermes (Hivra Cloud only) never points at a
// computer, and a ready connected server is the default over a paid-plan wall.

import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import type { DeploymentTargetDto } from "@/lib/infrastructure/contracts";
import { PORTABLE_HIVRA_PROVISIONER_VERSION, PORTABLE_HIVRA_RUNTIME_COMPATIBILITY } from "@/lib/infrastructure/portable-provisioner-contract";
import { LaunchJourney } from "../LaunchJourney";

const fetchPlanStrictMock = jest.fn();
const summaryMock = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
  useSearchParams: () => ({ get: () => null, getAll: () => [] }),
}));
jest.mock("@/lib/hivra/agent-api", () => ({
  ...jest.requireActual("@/lib/hivra/agent-api"),
  fetchPlanStrict: () => fetchPlanStrictMock(),
}));
jest.mock("@/lib/billing/managed-venice-client", () => ({
  ...jest.requireActual("@/lib/billing/managed-venice-client"),
  requestManagedVeniceSummary: () => summaryMock(),
}));
jest.mock("@/lib/abuse/client-fingerprint", () => ({ getFingerprintRequestId: async () => null }));
jest.mock("@/hooks/useTokenGeoAccess", () => ({ useTokenGeoAccess: () => ({ status: "allowed", notice: null }) }));
jest.mock("@/components/billing/ManagedVeniceDepositModal", () => ({ ManagedVeniceDepositModal: () => null }));

const SERVER: DeploymentTargetDto = {
  id: "22222222-2222-4222-8222-222222222222",
  connectionId: "11111111-1111-4111-8111-111111111111",
  evidenceConnectionRevision: 7,
  externalId: "pve-01",
  displayName: "New Proxmox / pve-01",
  status: "ready",
  capacity: {
    cpu: { totalCores: 6, utilizationRatio: 0.2 },
    memoryBytes: { total: 16 * 1024 ** 3, available: 8 * 1024 ** 3 },
    storageBytes: { total: 500 * 1024 ** 3, available: 350 * 1024 ** 3 },
  },
  capabilities: {
    proxmoxVersion: "pve-manager/8.4.1", launchReady: true, directRootAccess: true, kvmAvailable: true,
    bridges: ["vmbr1"], selectedBridge: "vmbr1", storages: ["local-lvm"], selectedStorage: "local-lvm",
    template: { vmid: 9000, exists: true, isTemplate: true, nameMatches: true, ready: true },
    provisioner: { configured: true, ready: true, version: PORTABLE_HIVRA_PROVISIONER_VERSION },
    runtimeCompatibility: { ...PORTABLE_HIVRA_RUNTIME_COMPATIBILITY, supportedCatalogRuntimeIds: ["codex", "linux-desktop"] },
    vmidRange: { start: 200, end: 399, freeCount: 180, firstAvailable: 200 },
    issues: [],
  },
  supportedIsolationDrivers: ["proxmox-kvm"],
  isolationClass: "hardware-vm",
  lastPreflightAt: "2026-09-24T12:00:00.000Z",
  lastErrorCode: null,
  createdAt: "2026-09-24T12:00:00.000Z",
  updatedAt: "2026-09-24T12:00:00.000Z",
};

const FREE_PLAN = {
  subscribed: false, name: "Free", key: "free", maxAgents: 1, maxCpuPerAgent: 0.5, maxRamPerAgent: 1,
  poolCpu: 0.5, poolRam: 1, usage: { agentCount: 0, usedCpu: 0, usedRam: 0 },
};

let targets: DeploymentTargetDto[];

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/dashboard/launch");
  targets = [];
  fetchPlanStrictMock.mockResolvedValue(FREE_PLAN);
  summaryMock.mockResolvedValue({ ok: true, summary: { wallets: {
    card: { balanceMicroUsd: 5_000_000, availableMicroUsd: 5_000_000, reservedMicroUsd: 0 },
    hermesos: { tokenDisplay: "0", lockedValueMicroUsd: 0, availableMicroUsd: 0, reservedMicroUsd: 0 },
  } } });
  global.fetch = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/infrastructure/targets")) return json({ success: true, data: { targets } });
    if (url === "/api/vault") return json({ success: true, data: [] });
    if (url === "/api/hivra/agents") return json({ success: true, data: { agents: [] } });
    if (url === "/api/instances?summary=true") return json({ success: true, data: [] });
    if (url === "/api/hivra/managed-sessions") return json({ success: true, data: { sessions: [], targets: [] } });
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;
});

it("offers connecting your own server ($0) or choosing a plan for Hermes on a free account", async () => {
  render(<LaunchJourney legacyHermesLane />);
  await screen.findByRole("heading", { name: "What do you want to launch?" });
  fireEvent.click(screen.getByRole("button", { name: /^Hermes/ }));

  expect(await screen.findByText(/Hermes on Hivra Cloud needs a paid plan\. Your free account works with your own server/)).toBeInTheDocument();
  expect(screen.queryByText(/Hermes runs on Hivra Cloud only/)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Set up your own capacity" })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: /Upgrade to|Review plans/ })).toBeInTheDocument();
});

it("opens a free account on its ready connected server instead of the paid-plan blocker", async () => {
  targets = [SERVER];
  render(<LaunchJourney legacyHermesLane />);
  await screen.findByRole("heading", { name: "What do you want to launch?" });
  fireEvent.click(screen.getByRole("button", { name: /^Codex/ }));

  expect(await screen.findAllByText("New Proxmox / pve-01")).not.toHaveLength(0);
  await waitFor(() => expect(screen.getByTestId("launch-primary-action")).toBeEnabled());
  expect(screen.queryByText(/on Hivra Cloud needs a paid plan/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Change where it runs" }));
  expect(screen.getByRole("button", { name: /^My infrastructure/ })).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByRole("link", { name: /Upgrade to/ })).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("offers a connected server separately from the paid Hivra Cloud path", async () => {
  targets = [SERVER];
  render(<LaunchJourney legacyHermesLane />);
  await screen.findByRole("heading", { name: "What do you want to launch?" });
  fireEvent.click(screen.getByRole("button", { name: /^Codex/ }));
  await waitFor(() => expect(screen.getByTestId("launch-primary-action")).toBeEnabled());

  fireEvent.click(screen.getByRole("button", { name: "Change where it runs" }));
  fireEvent.click(screen.getByRole("button", { name: /^Hivra Cloud/ }));

  const blocker = await screen.findByRole("alert");
  expect(blocker).toHaveTextContent("A compatible server is already connected; choose it to check capacity");
  const cost = screen.getByLabelText("Cost", { selector: "dl" });
  expect(cost).toHaveTextContent("Requires a paid plan to launch on Hivra Cloud.");
  expect(cost).not.toHaveTextContent(/Free plan allowance/);
  fireEvent.click(within(blocker).getByRole("button", { name: "Use connected server" }));

  expect(screen.getByRole("button", { name: /^My infrastructure/ })).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await waitFor(() => expect(screen.getByTestId("launch-primary-action")).toBeEnabled());
});

it("launches self-managed Hermes on a connected Proxmox server via /api/hivra/agents without Honcho or /api/instances readiness polling", async () => {
  const hermesServer: DeploymentTargetDto = {
    ...SERVER,
    capabilities: {
      ...SERVER.capabilities,
      runtimeCompatibility: { ...PORTABLE_HIVRA_RUNTIME_COMPATIBILITY, supportedCatalogRuntimeIds: ["hermes", "codex"] },
    },
  };
  targets = [hermesServer];
  const calls: string[] = [];
  const createdId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.includes("/api/infrastructure/targets")) return json({ success: true, data: { targets } });
    if (url === "/api/vault") return json({ success: true, data: [{ id: "11111111-1111-4111-8111-111111111111", provider: "honcho", name: "Honcho", key_preview: "honcho...9d1c" }] });
    if (url === "/api/hivra/agents" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      expect(body).toMatchObject({ type: "hermes", deployment: { mode: "self-managed" }, managedVenice: false });
      expect(body.cpu).toBeGreaterThanOrEqual(1);
      expect(body.ram).toBeGreaterThanOrEqual(2);
      return json({ success: true, data: { agent: { id: createdId, name: body.name, type: "hermes", status: "provisioning" } } });
    }
    if (url === "/api/hivra/agents") return json({ success: true, data: { agents: [] } });
    if (url === `/api/hivra/agents/${createdId}`) return json({ success: true, data: { agent: { id: createdId, name: "Hermes 1", type: "hermes", status: "running", webui_url: "https://agent.example" } } });
    if (url === "/api/instances?summary=true") return json({ success: true, data: [] });
    if (url === "/api/hivra/managed-sessions") return json({ success: true, data: { sessions: [], targets: [] } });
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  render(<LaunchJourney legacyHermesLane />);
  await screen.findByRole("heading", { name: "What do you want to launch?" });
  fireEvent.click(screen.getByRole("button", { name: /^Hermes/ }));

  expect(await screen.findAllByText("New Proxmox / pve-01")).not.toHaveLength(0);
  // Honcho memory toggle belongs strictly to the managed /api/instances Hermes lane.
  expect(screen.queryByRole("switch", { name: /honcho/i })).not.toBeInTheDocument();
  // Switch to native setup ($0) so free account launches with zero credits.
  fireEvent.click(screen.getByRole("button", { name: /Set up inside Hermes after it opens/i }));
  await waitFor(() => expect(screen.getByTestId("launch-primary-action")).toBeEnabled());
  fireEvent.click(screen.getByTestId("launch-primary-action"));

  await waitFor(() => expect(calls).toContain(`POST /api/hivra/agents`));
  await waitFor(() => expect(calls.some(c => c.includes(`/api/hivra/agents/${createdId}`))).toBe(true));
  expect(calls.some(c => c.includes("/api/instances/") && c.includes("workspace-url"))).toBe(false);
});

it("normalizes legacy Hermes provider to Venice and offers a 1-click fitting preset when switching from Hivra Cloud to My infrastructure", async () => {
  const paidPlan = {
    subscribed: true, name: "Power", key: "fleet", maxAgents: 16, maxCpuPerAgent: 4, maxRamPerAgent: 8,
    poolCpu: 4, poolRam: 8, usage: { agentCount: 0, usedCpu: 0, usedRam: 0 },
  };
  fetchPlanStrictMock.mockResolvedValue(paidPlan);
  const hermesServer: DeploymentTargetDto = {
    ...SERVER,
    capabilities: {
      ...SERVER.capabilities,
      runtimeCompatibility: { ...PORTABLE_HIVRA_RUNTIME_COMPATIBILITY, supportedCatalogRuntimeIds: ["hermes", "codex"] },
    },
  };
  targets = [hermesServer];

  render(<LaunchJourney legacyHermesLane />);
  await screen.findByRole("heading", { name: "What do you want to launch?" });
  fireEvent.click(screen.getByRole("button", { name: /^Hermes/ }));

  // Paid plan starts on Hivra Cloud; pick OpenRouter API key and 0.5 CPU / 1 GB custom size.
  await screen.findByRole("heading", { name: /Review and launch/ });
  fireEvent.click(screen.getByRole("button", { name: /Use my own API key/i }));
  fireEvent.change(screen.getByLabelText(/^Provider$/i), { target: { value: "openrouter" } });
  const openRouterKeyInput = await screen.findByLabelText(/OpenRouter API key/i);
  fireEvent.change(openRouterKeyInput, { target: { value: "sk-or-v1-secret-openrouter-key-1234" } });
  expect(openRouterKeyInput).toHaveValue("sk-or-v1-secret-openrouter-key-1234");

  fireEvent.click(screen.getByRole("button", { name: "Change size" }));
  fireEvent.click(screen.getByRole("button", { name: /Small.*0\.5 CPU \/ 1 GB/i }));

  // Switch destination to My infrastructure.
  fireEvent.click(screen.getByRole("button", { name: "Change where it runs" }));
  fireEvent.click(screen.getByRole("button", { name: /^My infrastructure/ }));

  // Provider normalizes to Venice, clears the pasted OpenRouter key, and never probes Venice with it.
  const veniceKeyInput = await screen.findByLabelText(/Venice AI API key/i);
  expect(veniceKeyInput).toHaveValue("");
  expect(screen.queryByLabelText(/OpenRouter API key/i)).not.toBeInTheDocument();
  expect(screen.getByText(/Hermes's own web UI, a terminal and files on its own computer\./)).toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, 650));
  expect(global.fetch).not.toHaveBeenCalledWith("/api/launch/venice-key-check", expect.anything());

  // Below-floor 0.5/1 custom size shows blocker WITH a 1-click Small (1 CPU / 2 GB) preset button.
  const blocker = await screen.findByRole("alert");
  expect(blocker).toHaveTextContent(/needs at least 1 CPU and 2 GB RAM/);
  const fixButton = within(blocker).getByRole("button", { name: /Use Small \(1 CPU \/ 2 GB\)/ });
  fireEvent.click(fixButton);
  await waitFor(() => expect(screen.queryByText(/needs at least 1 CPU and 2 GB RAM/)).not.toBeInTheDocument());
});

it("resets keySource to paste when switching legacy Hermes with a saved non-Venice key to My infrastructure", async () => {
  const paidPlan = {
    subscribed: true, name: "Power", key: "fleet", maxAgents: 16, maxCpuPerAgent: 4, maxRamPerAgent: 8,
    poolCpu: 4, poolRam: 8, usage: { agentCount: 0, usedCpu: 0, usedRam: 0 },
  };
  fetchPlanStrictMock.mockResolvedValue(paidPlan);
  const hermesServer: DeploymentTargetDto = {
    ...SERVER,
    capabilities: {
      ...SERVER.capabilities,
      runtimeCompatibility: { ...PORTABLE_HIVRA_RUNTIME_COMPATIBILITY, supportedCatalogRuntimeIds: ["hermes", "codex"] },
    },
  };
  targets = [hermesServer];
  global.fetch = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/infrastructure/targets")) return json({ success: true, data: { targets } });
    if (url === "/api/vault") {
      return json({
        success: true,
        data: [{ id: "33333333-3333-4333-8333-333333333333", provider: "openrouter", name: "OpenRouter", key_preview: "sk-or...9a2b" }],
      });
    }
    if (url === "/api/hivra/agents") return json({ success: true, data: { agents: [] } });
    if (url === "/api/instances?summary=true") return json({ success: true, data: [] });
    if (url === "/api/hivra/managed-sessions") return json({ success: true, data: { sessions: [], targets: [] } });
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  render(<LaunchJourney legacyHermesLane />);
  await screen.findByRole("heading", { name: "What do you want to launch?" });
  fireEvent.click(screen.getByRole("button", { name: /^Hermes/ }));
  await screen.findByRole("heading", { name: /Review and launch/ });

  fireEvent.click(screen.getByRole("button", { name: /Use my own API key/i }));
  fireEvent.change(screen.getByLabelText(/^Provider$/i), { target: { value: "openrouter" } });
  expect(await screen.findByText(/Your saved OpenRouter key/i)).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Change where it runs" }));
  fireEvent.click(screen.getByRole("button", { name: /^My infrastructure/ }));

  const veniceKeyInput = await screen.findByLabelText(/Venice AI API key/i);
  expect(veniceKeyInput).toHaveValue("");
  expect(screen.queryByText(/Your saved OpenRouter key/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/signs in with a saved session/i)).not.toBeInTheDocument();
});

it("never drops recommended self-managed Hermes size below 1 CPU / 2 GB on hosts with under 2 GB free RAM", async () => {
  const tightServer: DeploymentTargetDto = {
    ...SERVER,
    capacity: {
      cpu: { totalCores: 2, utilizationRatio: 0.2 },
      memoryBytes: { total: 4 * 1024 ** 3, available: 1.5 * 1024 ** 3 },
      storageBytes: { total: 200 * 1024 ** 3, available: 100 * 1024 ** 3 },
    },
    capabilities: {
      ...SERVER.capabilities,
      runtimeCompatibility: { ...PORTABLE_HIVRA_RUNTIME_COMPATIBILITY, supportedCatalogRuntimeIds: ["hermes", "codex"] },
    },
  };
  targets = [tightServer];

  render(<LaunchJourney legacyHermesLane />);
  await screen.findByRole("heading", { name: "What do you want to launch?" });
  fireEvent.click(screen.getByRole("button", { name: /^Hermes/ }));

  const blocker = await screen.findByRole("alert");
  expect(blocker).toHaveTextContent(/does not have enough measured capacity for this size/);
  expect(screen.queryByText(/0\.5 CPU \/ 1 GB/)).not.toBeInTheDocument();
});
