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
});
