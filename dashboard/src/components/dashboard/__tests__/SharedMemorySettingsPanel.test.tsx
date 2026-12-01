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
      reason: "Dedicated gbrain requires Power ($19.99/mo), Command ($49/mo), or Self-hosted.",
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
    expect(await screen.findByText(/Upgrade for Dedicated gbrain/i)).toBeInTheDocument();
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
});
