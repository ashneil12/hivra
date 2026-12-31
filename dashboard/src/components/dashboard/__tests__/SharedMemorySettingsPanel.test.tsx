/** @jest-environment jsdom */

import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import {
  SharedMemorySettingsPanel,
  type SharedMemoryStateView,
} from "../SharedMemorySettingsPanel";

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

const DEFAULT_POOL = {
  reservedCpu: 0.25,
  burstCpu: 1,
  reservedRamMb: 512,
  scaleToZeroIdleMinutes: 15,
  oversubscriptionEligible: true,
};

function makeState(overrides: Partial<SharedMemoryStateView> = {}): SharedMemoryStateView {
  return {
    enabled: true,
    optedIn: true,
    orgId: "org_1",
    config: {
      backend: "hivra_pg",
      migrationState: "idle",
      sharedMemoryOptedInAt: "2026-12-01T00:00:00Z",
      sharedMemoryConsentVersion: "v1",
      autoJoinPersonalDefault: true,
      gbrainEndpoint: null,
      gbrainPoolProfile: {},
      maxPages: 500,
    },
    policySettings: { networkEnabled: true, paused: false },
    principals: [
      {
        principalId: "prin_1",
        agentIdentityId: "agent-codex-1",
        state: "joined",
        createdAt: "2026-12-01T00:10:00Z",
        keyRegistered: true,
      },
    ],
    gbrainEligibility: {
      eligible: false,
      planKey: "operator",
      isSelfHosted: false,
      reason: "Dedicated managed gbrain is available on Hivra Prime ($19.99/mo), Pro ($39/mo), Max ($99/mo), or self-hosted deployments ($0).",
      poolProfile: DEFAULT_POOL,
    },
    isSelfHosted: false,
    ...overrides,
  };
}

const SAMPLE_PAGE = {
  id: "page_1",
  orgId: "org_1",
  source: "org",
  slug: "architecture/decisions",
  title: "Architecture Decisions",
  pageType: "note",
  tags: ["architecture", "core"],
  bodyMd: "# Architecture\nUse Postgres Tier A first.",
  pinned: true,
  status: "active",
  revision: 2,
  createdByPrincipalId: null,
  createdByUserId: "user_1",
  updatedByPrincipalId: "prin_1",
  updatedByUserId: null,
  createdAt: "2026-12-01T00:05:00Z",
  updatedAt: "2026-12-01T00:15:00Z",
};

const SAMPLE_REVISIONS = [
  {
    id: "rev_2",
    orgId: "org_1",
    pageId: "page_1",
    revision: 2,
    source: "org",
    slug: "architecture/decisions",
    title: "Architecture Decisions",
    pageType: "note",
    tags: ["architecture", "core"],
    bodyMd: "# Architecture\nUse Postgres Tier A first.",
    pinned: true,
    status: "active",
    changeReason: "Updated by agent",
    actorPrincipalId: "prin_1",
    actorUserId: null,
    createdAt: "2026-12-01T00:15:00Z",
  },
  {
    id: "rev_1",
    orgId: "org_1",
    pageId: "page_1",
    revision: 1,
    source: "org",
    slug: "architecture/decisions",
    title: "Architecture Decisions",
    pageType: "note",
    tags: ["architecture"],
    bodyMd: "# Architecture\nInitial draft.",
    pinned: true,
    status: "active",
    changeReason: "Initial creation",
    actorPrincipalId: null,
    actorUserId: "user_1",
    createdAt: "2026-12-01T00:05:00Z",
  },
];

describe("SharedMemorySettingsPanel", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("renders nothing when feature is disabled (Production gate)", async () => {
    global.fetch = jest.fn(async () =>
      jsonResponse({ success: true, data: makeState({ enabled: false, optedIn: false }) }),
    ) as unknown as typeof fetch;

    const { container } = render(<SharedMemorySettingsPanel />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith("/api/account/shared-memory", { cache: "no-store" }));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it("shows pre-opt-in disclosure and POSTs opt_in with autoJoinPersonalDefault", async () => {
    let optedIn = false;
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/account/shared-memory" && (!init || !init.method || init.method === "GET")) {
        return jsonResponse({ success: true, data: makeState({ optedIn }) });
      }
      if (url === "/api/account/shared-memory" && init?.method === "POST") {
        optedIn = true;
        return jsonResponse({ success: true, data: { optedIn: true } });
      }
      if (url.startsWith("/api/account/shared-memory/pages")) {
        return jsonResponse({ success: true, data: { pages: [] } });
      }
      return jsonResponse({ success: false, error: "unexpected" }, 404);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<SharedMemorySettingsPanel />);

    expect(await screen.findByText(/Connected agents can search the same saved pages/i)).toBeInTheDocument();
    expect(await screen.findByText(/Shared notes are stored on Hivra Cloud/i)).toBeInTheDocument();
    const autoJoinCheckbox = screen.getByRole("checkbox", {
      name: /Automatically connect newly launched agents/i,
    });
    expect(autoJoinCheckbox).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Enable Shared Memory" }));

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(
        ([u, init]) => u === "/api/account/shared-memory" && init?.method === "POST",
      );
      expect(postCall).toBeDefined();
      expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({
        action: "opt_in",
        autoJoinPersonalDefault: true,
      });
    });

    expect(await screen.findByText(/Memory Explorer/i)).toBeInTheDocument();
  });

  it("supports Memory Explorer search, create page, revision inspect, and 1-click revert", async () => {
    const pages = [SAMPLE_PAGE];
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/account/shared-memory") {
        return jsonResponse({ success: true, data: makeState() });
      }
      if (url.startsWith("/api/account/shared-memory/pages") && (!init?.method || init.method === "GET")) {
        if (url === "/api/account/shared-memory/pages/page_1") {
          return jsonResponse({
            success: true,
            data: { page: SAMPLE_PAGE, revisions: SAMPLE_REVISIONS },
          });
        }
        return jsonResponse({ success: true, data: { pages } });
      }
      if (url === "/api/account/shared-memory/pages" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        const created = {
          ...SAMPLE_PAGE,
          id: "page_2",
          slug: "preferences",
          title: body.title,
          bodyMd: body.content,
          tags: body.tags,
          pinned: body.pinned,
          revision: 1,
        };
        pages.push(created);
        return jsonResponse({ success: true, data: { page: created } });
      }
      if (url === "/api/account/shared-memory/pages/page_1/revert" && init?.method === "POST") {
        return jsonResponse({ success: true, data: { page: { ...SAMPLE_PAGE, revision: 3 } } });
      }
      return jsonResponse({ success: false, error: "unexpected" }, 404);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<SharedMemorySettingsPanel />);

    // Wait for page list
    expect(await screen.findByText("Architecture Decisions")).toBeInTheDocument();

    // Search
    const searchInput = screen.getByRole("searchbox", { name: "Search shared memory" });
    fireEvent.change(searchInput, { target: { value: "Postgres" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/account/shared-memory/pages?q=Postgres",
        { cache: "no-store" },
      );
    });

    // Create page
    fireEvent.click(screen.getByRole("button", { name: "Add / Pin Memory" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Coding Style" } });
    fireEvent.change(screen.getByLabelText("Content (Markdown)"), {
      target: { value: "Prefer concise TypeScript." },
    });
    fireEvent.change(screen.getByLabelText("Tags (comma-separated)"), {
      target: { value: "ts, style" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: /Pin to wake-up brief/i }));
    fireEvent.click(screen.getByRole("button", { name: "Save Memory" }));

    await waitFor(() => {
      const createCall = fetchMock.mock.calls.find(
        ([u, init]) => u === "/api/account/shared-memory/pages" && init?.method === "POST",
      );
      expect(createCall).toBeDefined();
      expect(JSON.parse(String(createCall?.[1]?.body))).toEqual({
        title: "Coding Style",
        content: "Prefer concise TypeScript.",
        tags: ["ts", "style"],
        pinned: true,
        source: "org",
      });
    });

    // Inspect page & 1-click revert
    fireEvent.click(screen.getByRole("button", { name: /Architecture Decisions/i }));
    const drawer = await screen.findByTestId("memory-detail-drawer");
    expect(within(drawer).getByText(/Use Postgres Tier A first/)).toBeInTheDocument();

    const revertBtn = within(drawer).getByRole("button", { name: "Revert to rev 1" });
    fireEvent.click(revertBtn);

    await waitFor(() => {
      const revertCall = fetchMock.mock.calls.find(
        ([u, init]) => u === "/api/account/shared-memory/pages/page_1/revert" && init?.method === "POST",
      );
      expect(revertCall).toBeDefined();
      expect(JSON.parse(String(revertCall?.[1]?.body))).toEqual({ targetRevision: 1 });
    });
  });

  it("revokes a connected agent principal via PATCH", async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/account/shared-memory") {
        return jsonResponse({ success: true, data: makeState() });
      }
      if (url.startsWith("/api/account/shared-memory/pages")) {
        return jsonResponse({ success: true, data: { pages: [] } });
      }
      if (url === "/api/account/shared-memory/principals/prin_1" && init?.method === "PATCH") {
        return jsonResponse({ success: true, data: { state: "left" } });
      }
      return jsonResponse({ success: false }, 404);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<SharedMemorySettingsPanel />);
    expect(await screen.findByText("agent-codex-1")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));

    await waitFor(() => {
      const patchCall = fetchMock.mock.calls.find(
        ([u, init]) => u === "/api/account/shared-memory/principals/prin_1" && init?.method === "PATCH",
      );
      expect(patchCall).toBeDefined();
      expect(JSON.parse(String(patchCall?.[1]?.body))).toEqual({ state: "left" });
    });
  });

  it("shows truthful upgrade gate on Pro (operator) and pool profile on Power ($19.99+)", async () => {
    // 1. Ineligible (Pro / operator)
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/account/shared-memory") {
        return jsonResponse({ success: true, data: makeState() });
      }
      return jsonResponse({ success: true, data: { pages: [] } });
    }) as unknown as typeof fetch;

    const { unmount } = render(<SharedMemorySettingsPanel />);
    expect(await screen.findByText(/gbrain Engine \(Self-Hosted or Managed\)/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/gbrain Endpoint URL/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect gbrain" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View Plans" })).toHaveAttribute(
      "href",
      "/dashboard/billing?tab=plans",
    );
    unmount();

    // 2. Eligible (Power / fleet $19.99/mo)
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/account/shared-memory") {
        return jsonResponse({
          success: true,
          data: makeState({
            gbrainEligibility: {
              eligible: true,
              planKey: "fleet",
              isSelfHosted: false,
              reason: null,
              poolProfile: DEFAULT_POOL,
            },
          }),
        });
      }
      return jsonResponse({ success: true, data: { pages: [] } });
    }) as unknown as typeof fetch;

    render(<SharedMemorySettingsPanel />);
    expect(await screen.findByText(/Dedicated gbrain available/i)).toBeInTheDocument();
    expect(
      screen.getByText(/0\.25 vCPU reserved \/ 1 vCPU burst, 512 MB RAM, scales to zero after 15m idle/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check Launch Plan" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Transfer to gbrain" })).toBeInTheDocument();
  });

  it("guards Danger Zone Erase All until exact confirmation phrase is typed", async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/account/shared-memory" && (!init?.method || init.method === "GET")) {
        return jsonResponse({ success: true, data: makeState() });
      }
      if (url === "/api/account/shared-memory" && init?.method === "DELETE") {
        return jsonResponse({ success: true, data: { erased: true } });
      }
      if (url.startsWith("/api/account/shared-memory/pages")) {
        return jsonResponse({ success: true, data: { pages: [] } });
      }
      return jsonResponse({ success: false }, 404);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<SharedMemorySettingsPanel />);

    const eraseBtn = await screen.findByRole("button", { name: "Erase All Shared Memory" });
    expect(eraseBtn).toBeDisabled();

    const confirmInput = screen.getByLabelText(/Type ERASE SHARED MEMORY to confirm/i);
    fireEvent.change(confirmInput, { target: { value: "erase shared memory" } });
    expect(eraseBtn).toBeDisabled();

    fireEvent.change(confirmInput, { target: { value: "ERASE SHARED MEMORY" } });
    expect(eraseBtn).toBeEnabled();

    fireEvent.click(eraseBtn);

    await waitFor(() => {
      const deleteCall = fetchMock.mock.calls.find(
        ([u, init]) => u === "/api/account/shared-memory" && init?.method === "DELETE",
      );
      expect(deleteCall).toBeDefined();
      expect(JSON.parse(String(deleteCall?.[1]?.body))).toEqual({
        confirm: "ERASE SHARED MEMORY",
      });
    });
  });

  it("shows warm-start and connected-apps opt-in checkboxes when available and sends flags on opt_in", async () => {
    let optedIn = false;
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/account/shared-memory" && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          success: true,
          data: makeState({
            optedIn,
            hasWarmStartMemory: true,
            connectedApps: ["github", "slack"],
          }),
        });
      }
      if (url === "/api/account/shared-memory" && init?.method === "POST") {
        optedIn = true;
        return jsonResponse({ success: true, data: { optedIn: true } });
      }
      if (url.startsWith("/api/account/shared-memory/pages")) {
        return jsonResponse({ success: true, data: { pages: [] } });
      }
      return jsonResponse({ success: false }, 404);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<SharedMemorySettingsPanel />);

    const warmStartBox = await screen.findByRole("checkbox", {
      name: /Import my existing warm-start notes \(USER\.md\)/i,
    });
    const appsBox = screen.getByRole("checkbox", {
      name: /Sync my connected apps list \(non-secret conventions only\)/i,
    });
    expect(warmStartBox).toBeChecked();
    expect(appsBox).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Enable Shared Memory" }));

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(
        ([u, init]) => u === "/api/account/shared-memory" && init?.method === "POST",
      );
      expect(postCall).toBeDefined();
      expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({
        action: "opt_in",
        autoJoinPersonalDefault: true,
        importWarmStart: true,
        importConnectedApps: true,
      });
    });
  });

  it("supports Backfill & Port Existing Agents and Agent Self-Port Prompt Generator with clipboard copy", async () => {
    const writeTextMock = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/account/shared-memory") {
        return jsonResponse({
          success: true,
          data: makeState({
            hasWarmStartMemory: true,
            connectedApps: ["github", "linear"],
            existingAgents: [
              {
                id: "agent_old_1",
                name: "Builder Codex",
                type: "codex",
                status: "running",
                connected: false,
                principalId: null,
                principalState: null,
              },
            ],
          }),
        });
      }
      if (url.startsWith("/api/account/shared-memory/pages")) {
        return jsonResponse({ success: true, data: { pages: [] } });
      }
      if (url === "/api/account/shared-memory/backfill" && init?.method === "POST") {
        return jsonResponse({ success: true, data: { ok: true } });
      }
      if (url === "/api/account/shared-memory/port-prompt" && init?.method === "POST") {
        return jsonResponse({
          success: true,
          data: {
            prompt: "Run hivra-mem init --nonce abc123 and port USER.md into Shared Memory.",
            mode: "connect_and_port",
          },
        });
      }
      return jsonResponse({ success: false }, 404);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<SharedMemorySettingsPanel />);

    expect(await screen.findByText("Builder Codex")).toBeInTheDocument();
    expect(screen.getByText(/no OAuth tokens or credentials are ever stored/i)).toBeInTheDocument();

    expect(screen.getByRole("link", { name: "Connect existing agents" })).toHaveAttribute("href", "#backfill-port-heading");
    fireEvent.click(screen.getByRole("button", { name: "Connect & Backfill All" }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([u, init]) =>
            u === "/api/account/shared-memory/backfill"
            && init?.method === "POST"
            && JSON.parse(String(init.body)).action === "connect_agents",
        ),
      ).toBe(true);
    });

    fireEvent.click(screen.getByRole("button", { name: "Import USER.md" }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([u, init]) =>
            u === "/api/account/shared-memory/backfill"
            && init?.method === "POST"
            && JSON.parse(String(init.body)).action === "seed_account_memory",
        ),
      ).toBe(true);
    });

    fireEvent.click(screen.getByRole("button", { name: "Sync Connected Apps" }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([u, init]) =>
            u === "/api/account/shared-memory/backfill"
            && init?.method === "POST"
            && JSON.parse(String(init.body)).action === "seed_connected_apps",
        ),
      ).toBe(true);
    });

    // Generate Agent Self-Port Prompt & copy
    fireEvent.change(screen.getByLabelText("Target Agent (optional)"), {
      target: { value: "agent_old_1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Generate Agent Prompt" }));

    const promptCard = await screen.findByTestId("port-prompt-output");
    expect(within(promptCard).getByText(/Run hivra-mem init --nonce abc123/)).toBeInTheDocument();

    fireEvent.click(within(promptCard).getByRole("button", { name: "Copy Prompt" }));
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith(
        "Run hivra-mem init --nonce abc123 and port USER.md into Shared Memory.",
      );
    });
    expect(await within(promptCard).findByRole("button", { name: "Copied!" })).toBeInTheDocument();
  });

  it("creates an external MCP client connection and manages connected external clients", async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/account/shared-memory") {
        return jsonResponse({
          success: true,
          data: makeState({
            externalClients: [
              {
                id: "ext_1",
                label: "Work Claude Desktop",
                clientKind: "claude_desktop",
                principalId: "prin_ext_1",
                state: "joined",
                createdAt: "2026-12-01T00:30:00Z",
              },
            ],
          }),
        });
      }
      if (url.startsWith("/api/account/shared-memory/pages")) {
        return jsonResponse({ success: true, data: { pages: [] } });
      }
      if (url === "/api/account/shared-memory/clients" && init?.method === "POST") {
        return jsonResponse({
          success: true,
          data: {
            clientId: "ext_2",
            principalId: "prin_ext_2",
            label: "My Cursor IDE",
            clientKind: "cursor",
            joinNonce: "nonce_xyz",
            expiresAt: "2026-12-01T01:00:00Z",
            mcpSnippet: {
              initCommand: "npx hivra-mem init --nonce nonce_xyz",
              mcpConfigJson: '{"mcpServers":{"hivra_shared_memory":{"command":"hivra-agent-link"}}}',
              configPathHint: "~/.cursor/mcp.json",
            },
            selfPortPrompt: "Use memory_brief() to verify your Cursor connection.",
          },
        });
      }
      if (url === "/api/account/shared-memory/principals/prin_ext_1" && init?.method === "PATCH") {
        return jsonResponse({ success: true, data: { state: "suspended" } });
      }
      return jsonResponse({ success: false }, 404);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<SharedMemorySettingsPanel />);

    expect(await screen.findByText("Work Claude Desktop")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Client Kind"), { target: { value: "cursor" } });
    fireEvent.change(screen.getByLabelText("Client Label"), { target: { value: "My Cursor IDE" } });
    fireEvent.click(screen.getByRole("button", { name: "Generate App Connection" }));

    const clientOutput = await screen.findByTestId("created-client-output");
    expect(within(clientOutput).getByText(/npx hivra-mem init --nonce nonce_xyz/)).toBeInTheDocument();
    expect(within(clientOutput).getByText(/~\/\.cursor\/mcp\.json/)).toBeInTheDocument();
    expect(within(clientOutput).getByText(/Use memory_brief\(\) to verify/)).toBeInTheDocument();

    const extRow = screen.getByText("Work Claude Desktop").closest("li")!;
    fireEvent.click(within(extRow).getByRole("button", { name: "Suspend" }));

    await waitFor(() => {
      const patchCall = fetchMock.mock.calls.find(
        ([u, init]) => u === "/api/account/shared-memory/principals/prin_ext_1" && init?.method === "PATCH",
      );
      expect(patchCall).toBeDefined();
      expect(JSON.parse(String(patchCall?.[1]?.body))).toEqual({ state: "suspended" });
    });
  });

  it("filters Memory Explorer by scope tabs and displays actorLabel and workflowStatus badges", async () => {
    const pages = [
      {
        ...SAMPLE_PAGE,
        id: "p_core",
        title: "Pinned Core Note",
        slug: "core/user-profile",
        pinned: true,
        actorLabel: "Owner",
      },
      {
        ...SAMPLE_PAGE,
        id: "p_handoff",
        title: "API Migration Handoff",
        slug: "workflows/api-migration",
        pageType: "handoff",
        pinned: false,
        actorLabel: "Codex Builder",
        metadata: { workflowStatus: "in_progress", assignedTo: "Claude Reviewer" },
      },
      {
        ...SAMPLE_PAGE,
        id: "p_app",
        title: "GitHub Conventions",
        slug: "apps/github",
        pageType: "app_context",
        pinned: false,
        actorLabel: "System",
      },
      {
        ...SAMPLE_PAGE,
        id: "p_scratch",
        title: "Agent Scratchpad",
        source: "agent/prin_1",
        slug: "scratch/notes",
        pageType: "note",
        pinned: false,
        actorLabel: "Codex Builder",
      },
    ];

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/account/shared-memory") {
        return jsonResponse({ success: true, data: makeState() });
      }
      if (url.startsWith("/api/account/shared-memory/pages")) {
        return jsonResponse({ success: true, data: { pages } });
      }
      return jsonResponse({ success: false }, 404);
    }) as unknown as typeof fetch;

    render(<SharedMemorySettingsPanel />);

    expect(await screen.findByText("API Migration Handoff")).toBeInTheDocument();
    expect(screen.getByText("in_progress")).toBeInTheDocument();
    expect(screen.getAllByText("Codex Builder").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("tab", { name: "Active Handoffs" }));
    expect(screen.getByText("API Migration Handoff")).toBeInTheDocument();
    expect(screen.queryByText("Pinned Core Note")).not.toBeInTheDocument();
    expect(screen.queryByText("GitHub Conventions")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Connected Apps" }));
    expect(screen.getByText("GitHub Conventions")).toBeInTheDocument();
    expect(screen.queryByText("API Migration Handoff")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Private Scratchpads" }));
    expect(screen.getByText("Agent Scratchpad")).toBeInTheDocument();
    expect(screen.queryByText("GitHub Conventions")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Pinned Core" }));
    expect(screen.getByText("Pinned Core Note")).toBeInTheDocument();
    expect(screen.queryByText("Agent Scratchpad")).not.toBeInTheDocument();
  });

  it("renders Cross-Agent Morning Brief summary stats, handoffs, lessons, and supports refresh", async () => {
    let briefCalls = 0;
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/account/shared-memory") {
        return jsonResponse({ success: true, data: makeState() });
      }
      if (url.startsWith("/api/account/shared-memory/pages")) {
        return jsonResponse({ success: true, data: { pages: [] } });
      }
      if (url === "/api/account/shared-memory/morning-brief") {
        briefCalls += 1;
        return jsonResponse({
          data: {
            brief: {
              activeHandoffs: [
                {
                  id: "11111111-1111-4111-8111-111111111111",
                  slug: "workflows/release-checklist",
                  title: "Release Checklist Handoff",
                  updatedAt: "2026-12-01T08:00:00Z",
                  actorLabel: "Codex Builder",
                  metadata: { workflowStatus: "in_progress" },
                },
              ],
              blockedHandoffs: [
                {
                  id: "22222222-2222-4222-8222-222222222222",
                  slug: "workflows/dns-cutover",
                  title: "DNS Cutover Verification",
                  updatedAt: "2026-12-01T07:30:00Z",
                  actorLabel: "Ops Agent",
                },
              ],
              pendingProposalsCount: 3,
              recentLessons: [
                {
                  id: "33333333-3333-4333-8333-333333333333",
                  slug: "lessons/always-run-migrations",
                  title: "Always run schema checks before deploy",
                  updatedAt: "2026-12-01T06:00:00Z",
                },
              ],
              recentPages: [],
              episodeSummaryCount: 4,
              generatedAt: "2026-12-01T08:15:00Z",
            },
          },
        });
      }
      return jsonResponse({ success: false }, 404);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<SharedMemorySettingsPanel />);

    const briefSection = await screen.findByTestId("morning-brief-section");
    expect(await within(briefSection).findByText("Release Checklist Handoff")).toBeInTheDocument();
    expect(within(briefSection).getByText("DNS Cutover Verification")).toBeInTheDocument();
    expect(within(briefSection).getByText("Always run schema checks before deploy")).toBeInTheDocument();
    expect(within(briefSection).getByTestId("brief-stat-active-handoffs")).toHaveTextContent("1");
    expect(within(briefSection).getByTestId("brief-stat-blocked-work")).toHaveTextContent("1");
    expect(within(briefSection).getByTestId("brief-stat-pending-reviews")).toHaveTextContent("3");
    expect(within(briefSection).getByTestId("brief-stat-learned-rules")).toHaveTextContent("1");

    const initialCalls = briefCalls;
    fireEvent.click(within(briefSection).getByRole("button", { name: "Refresh brief" }));
    await waitFor(() => expect(briefCalls).toBe(initialCalls + 1));
  });

  it("supports ChatGPT memory import preview with skipped-secret warnings and commit", async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/account/shared-memory") {
        return jsonResponse({ success: true, data: makeState() });
      }
      if (url.startsWith("/api/account/shared-memory/pages")) {
        return jsonResponse({ success: true, data: { pages: [] } });
      }
      if (url === "/api/account/shared-memory/import" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        return jsonResponse({
          data: {
            dryRun: Boolean(body.dryRun),
            importedCount: 1,
            pages: [
              {
                slug: "imported/chatgpt/work-preferences",
                title: "Work Preferences",
                pageType: "note",
                tags: ["imported", "chatgpt"],
                bodyMd: "Prefers TypeScript and concise answers.",
              },
            ],
            skippedSensitive: [
              {
                title: "API Key Note",
                reason: "Matched secret token pattern",
              },
            ],
          },
        });
      }
      return jsonResponse({ success: false }, 404);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<SharedMemorySettingsPanel />);

    const importSection = await screen.findByTestId("memory-import-section");
    expect(within(importSection).getByRole("tab", { name: "ChatGPT" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    const textarea = within(importSection).getByLabelText("Exported Memory Text");
    fireEvent.change(textarea, {
      target: { value: "- Prefers TypeScript\n- API key sk-secret-placeholder" },
    });

    fireEvent.click(within(importSection).getByRole("button", { name: "Preview Import" }));

    const previewBox = await within(importSection).findByTestId("memory-import-result");
    expect(within(previewBox).getByText("Work Preferences")).toBeInTheDocument();
    expect(within(previewBox).getByTestId("import-skipped-sensitive")).toBeInTheDocument();
    expect(within(previewBox).getByText("API Key Note")).toBeInTheDocument();
    expect(within(previewBox).getByText("Matched secret token pattern")).toBeInTheDocument();

    const previewCall = fetchMock.mock.calls.find(
      ([u, init]) => u === "/api/account/shared-memory/import" && init?.method === "POST",
    );
    expect(JSON.parse(String(previewCall?.[1]?.body))).toEqual({
      provider: "chatgpt",
      rawText: "- Prefers TypeScript\n- API key sk-secret-placeholder",
      dryRun: true,
    });

    fireEvent.click(within(importSection).getByRole("button", { name: "Import into Shared Memory" }));

    await waitFor(() => {
      const commitCall = fetchMock.mock.calls.find(
        ([u, init]) =>
          u === "/api/account/shared-memory/import"
          && init?.method === "POST"
          && JSON.parse(String(init.body)).dryRun === false,
      );
      expect(commitCall).toBeDefined();
    });
    expect(await within(importSection).findByText("Committed")).toBeInTheDocument();
  });

  it("supports Review Memory scan, Approve, and 1-click Undo", async () => {
    const proposalId = "44444444-4444-4444-8444-444444444444";
    let proposals = [
      {
        id: proposalId,
        kind: "lesson_from_mistake",
        status: "pending" as "pending" | "approved" | "rejected" | "undone",
        title: "Pin retry backoff rule after rate limit",
        rationale: "Agent retried immediately on 429; adding backoff avoids throttling.",
        evalPassed: true,
        createdAt: "2026-12-01T09:00:00Z",
      },
    ];

    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/account/shared-memory") {
        return jsonResponse({ success: true, data: makeState() });
      }
      if (url.startsWith("/api/account/shared-memory/pages")) {
        return jsonResponse({ success: true, data: { pages: [] } });
      }
      if (url === "/api/account/shared-memory/review" && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          data: {
            proposals,
            counts: {
              pending: proposals.filter((p) => p.status === "pending").length,
              approved: proposals.filter((p) => p.status === "approved").length,
              rejected: proposals.filter((p) => p.status === "rejected").length,
              undone: proposals.filter((p) => p.status === "undone").length,
            },
          },
        });
      }
      if (url === "/api/account/shared-memory/review" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        if (body.action === "scan") {
          return jsonResponse({
            data: {
              action: "scan",
              created: proposals,
              scannedPages: 12,
              scannedEpisodes: 5,
            },
          });
        }
        if (body.action === "approve") {
          proposals = proposals.map((p) =>
            p.id === body.proposalId ? { ...p, status: "approved" } : p,
          );
          return jsonResponse({ data: { action: "approve", proposal: proposals[0] } });
        }
        if (body.action === "undo") {
          proposals = proposals.map((p) =>
            p.id === body.proposalId ? { ...p, status: "undone" } : p,
          );
          return jsonResponse({ data: { action: "undo", proposal: proposals[0] } });
        }
      }
      return jsonResponse({ success: false }, 404);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<SharedMemorySettingsPanel />);

    const reviewSection = await screen.findByTestId("review-inbox-section");
    expect(
      within(reviewSection).getByText(
        /Ask me first — agents propose tidy-ups and lessons from mistakes, and never auto-change permissions, spend limits, or rules without your approval\./i,
      ),
    ).toBeInTheDocument();

    fireEvent.click(within(reviewSection).getByRole("button", { name: "Run Tidy-Up Scan" }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([u, init]) =>
            u === "/api/account/shared-memory/review"
            && init?.method === "POST"
            && JSON.parse(String(init.body)).action === "scan",
        ),
      ).toBe(true);
    });

    const row = await within(reviewSection).findByTestId(`proposal-row-${proposalId}`);
    expect(within(row).getByText("Lesson from mistake")).toBeInTheDocument();
    expect(within(row).getByText("Pin retry backoff rule after rate limit")).toBeInTheDocument();

    fireEvent.click(within(row).getByRole("button", { name: "Approve" }));
    await waitFor(() => {
      expect(within(row).getByText("approved")).toBeInTheDocument();
    });

    const undoBtn = within(row).getByRole("button", { name: "Undo" });
    fireEvent.click(undoBtn);
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([u, init]) =>
            u === "/api/account/shared-memory/review"
            && init?.method === "POST"
            && JSON.parse(String(init.body)).action === "undo"
            && JSON.parse(String(init.body)).proposalId === proposalId,
        ),
      ).toBe(true);
    });
    expect(await within(row).findByText("undone")).toBeInTheDocument();
  });

  it("supports Episodic Memory Tree viewing and Zoom drill-down to raw leaf content", async () => {
    const principalUuid = "55555555-5555-4555-8555-555555555555";
    const summaryNodeId = "66666666-6666-4666-8666-666666666666";
    const rawLeafId = "88888888-8888-4888-8888-888888888888";

    const summaryNode = {
      id: summaryNodeId,
      level: 1,
      seq: 1,
      summaryLine: "Debugged webhook retry storm and tightened timeout",
      rawContent: null,
      childCount: 1,
      tags: ["webhooks", "incident"],
      createdAt: "2026-12-01T10:00:00Z",
    };

    const rawLeafNode = {
      id: rawLeafId,
      level: 0,
      seq: 1,
      summaryLine: "Raw tool trace from webhook handler",
      rawContent: "POST /hooks/stripe returned 504 after 30s; reduced timeout to 10s.",
      childCount: 0,
      tags: ["webhooks"],
      createdAt: "2026-12-01T09:58:00Z",
    };

    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/account/shared-memory") {
        return jsonResponse({ success: true, data: makeState() });
      }
      if (url.startsWith("/api/account/shared-memory/pages")) {
        return jsonResponse({ success: true, data: { pages: [] } });
      }
      if (url === "/api/account/shared-memory/episodes") {
        return jsonResponse({
          data: {
            principals: [
              {
                principalId: principalUuid,
                rootCount: 1,
                latestAt: "2026-12-01T10:00:00Z",
              },
            ],
          },
        });
      }
      if (url === `/api/account/shared-memory/episodes?principalId=${principalUuid}`) {
        return jsonResponse({
          data: {
            principalId: principalUuid,
            nodes: [summaryNode],
          },
        });
      }
      if (url === `/api/account/shared-memory/episodes?nodeId=${summaryNodeId}`) {
        return jsonResponse({
          data: {
            zoom: {
              node: summaryNode,
              children: [rawLeafNode],
            },
          },
        });
      }
      return jsonResponse({ success: false }, 404);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<SharedMemorySettingsPanel />);

    const episodicSection = await screen.findByTestId("episodic-tree-section");
    const rootNode = await within(episodicSection).findByTestId(`episode-node-${summaryNodeId}`);
    expect(within(rootNode).getByText("Level 1")).toBeInTheDocument();
    expect(
      within(rootNode).getByText("Debugged webhook retry storm and tightened timeout"),
    ).toBeInTheDocument();

    fireEvent.click(within(rootNode).getByRole("button", { name: "Zoom in" }));

    const zoomBranch = await within(rootNode).findByTestId(`episode-zoom-${summaryNodeId}`);
    expect(within(zoomBranch).getByText("Raw")).toBeInTheDocument();
    expect(
      within(zoomBranch).getByText("POST /hooks/stripe returned 504 after 30s; reduced timeout to 10s."),
    ).toBeInTheDocument();

    fireEvent.click(within(zoomBranch).getByRole("button", { name: "Hide children" }));
    expect(within(rootNode).queryByTestId(`episode-zoom-${summaryNodeId}`)).not.toBeInTheDocument();
  });

  it("supports configuring, testing, and upgrading with the optional small-LLM summarizer", async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/account/shared-memory") {
        return jsonResponse({ success: true, data: makeState() });
      }
      if (url.startsWith("/api/account/shared-memory/pages")) {
        return jsonResponse({ success: true, data: { pages: [] } });
      }
      if (url.startsWith("/api/account/shared-memory/morning-brief")) {
        return jsonResponse({ success: true, data: { brief: null } });
      }
      if (url.startsWith("/api/account/shared-memory/review")) {
        return jsonResponse({ success: true, data: { proposals: [], counts: { pending: 0, approved: 0, rejected: 0, undone: 0 } } });
      }
      if (url.startsWith("/api/account/shared-memory/episodes")) {
        return jsonResponse({ success: true, data: { principals: [] } });
      }
      if (url === "/api/account/shared-memory/summarizer") {
        if (init?.method === "POST") {
          const parsed = JSON.parse(String(init.body || "{}"));
          if (parsed.action === "save") {
            return jsonResponse({
              success: true,
              data: {
                action: "save",
                summarizer: {
                  provider: parsed.provider,
                  model: parsed.model,
                  baseUrl: parsed.baseUrl || null,
                  hasApiKey: true,
                  updatedAt: "2026-12-02T00:00:00Z",
                },
              },
            });
          }
          if (parsed.action === "test") {
            return jsonResponse({
              success: true,
              data: {
                action: "test",
                ok: true,
                preview: "Fixed auth bypass and verified live MCP calls.",
                latencyMs: 142,
              },
            });
          }
        }
        return jsonResponse({
          success: true,
          data: {
            summarizer: { provider: "off", model: null, baseUrl: null, hasApiKey: false, updatedAt: null },
            presets: {
              openrouter: [{ id: "google/gemini-2.5-flash-lite", label: "Gemini 2.5 Flash-Lite" }],
            },
            allowLoopback: false,
          },
        });
      }
      return jsonResponse({ success: true, data: {} });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<SharedMemorySettingsPanel />);
    const heading = await screen.findByText("Episodic Summarizer (Optional Small LLM)");
    expect(heading).toBeInTheDocument();

    const providerSelect = screen.getByLabelText("Summarizer Provider");
    fireEvent.change(providerSelect, { target: { value: "openrouter" } });

    const modelInput = screen.getByLabelText(/Small Model ID/i) as HTMLInputElement;
    expect(modelInput.value).toBe("google/gemini-2.5-flash-lite");

    const keyInput = screen.getByLabelText(/API Key/i);
    fireEvent.change(keyInput, { target: { value: "or-test-key" } });

    fireEvent.click(screen.getByRole("button", { name: "Save Summarizer" }));
    await waitFor(() => {
      expect(screen.getByText(/Saved small-LLM summarizer/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Test Model" }));
    await waitFor(() => {
      expect(screen.getByText(/Fixed auth bypass and verified live MCP calls/i)).toBeInTheDocument();
    });
  });
});
