/** @jest-environment jsdom */

import "@testing-library/jest-dom";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

import { ComputerCatalogPage } from "../ComputerCatalogPage";

// The prepared desktop computer (Omarchy) is offered only where the deployment
// holds a prepared slot, which the page passes down from server configuration.
let preparedProfiles: ("omarchy" | "windows")[] = [];
function allowPreparedCanary() {
  preparedProfiles = ["omarchy"];
}
const renderCatalog = () => render(<ComputerCatalogPage preparedProfiles={preparedProfiles} />);
afterEach(() => {
  preparedProfiles = [];
});

const mockSearchParamsGet = jest.fn();
const mockSearchParamsGetAll = jest.fn();
const mockRouterReplace = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockRouterReplace }),
  useSearchParams: () => ({
    get: mockSearchParamsGet,
    getAll: mockSearchParamsGetAll,
  }),
}));

describe("ComputerCatalogPage", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSearchParamsGet.mockReturnValue(null);
    mockSearchParamsGetAll.mockReturnValue([]);
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/hivra/agents")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: { agents: [] } }),
        } as Response;
      }
      // The local bridge is off unless a test turns it on (404 = not offered).
      if (url.includes("/api/hivra/bridge")) {
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }
      throw new Error(`Unexpected request: ${url}`);
    });
  });

  it("offers setting up your own computer on the Computers page when the bridge is on", async () => {
    const agentsFetch = global.fetch as jest.Mock;
    const fallback = agentsFetch.getMockImplementation()!;
    agentsFetch.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/hivra/bridge")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: { computers: [], agents: [], requests: [], allowances: [] } }),
        } as Response;
      }
      return fallback(input);
    });
    renderCatalog();

    const heading = await screen.findByRole("heading", { name: /run commands on your own computer/i });
    expect(heading.closest("#your-own-computer")).not.toBeNull();
  });

  it("shows nothing about your own computer while the bridge is off", async () => {
    renderCatalog();
    await screen.findByText("No computers yet");
    expect(screen.queryByRole("heading", { name: /run commands on your own computer/i })).toBeNull();
  });

  it("routes both computer launch actions through the unified journey", async () => {
    renderCatalog();

    await screen.findByText("No computers yet");
    expect(
      screen.getByRole("link", { name: /^Launch computer$/i }),
    ).toHaveAttribute("href", "/dashboard/launch?kind=computer&start=1");
    fireEvent.click(screen.getByText("Browse operating systems"));
    expect(
      screen.getByRole("link", { name: /Launch Ubuntu Desktop/i }),
    ).toHaveAttribute(
      "href",
      "/dashboard/launch?kind=computer&start=1&profile=ubuntu-desktop",
    );
    // Linux Sandbox is launchable from the catalog, not only from Launch.
    expect(
      screen.getByRole("link", { name: /Launch Linux Sandbox/i }),
    ).toHaveAttribute(
      "href",
      "/dashboard/launch?kind=computer&start=1&profile=linux-terminal",
    );
    expect(screen.getByText(/Runs on a server you've connected/i, { selector: "article#linux-sandbox p" })).toBeInTheDocument();
    expect(screen.queryByText(/limited managed access/i)).not.toBeInTheDocument();
    // No gVisor or other jargon on the card.
    expect(document.querySelector("article#linux-sandbox")).not.toHaveTextContent(/gVisor/i);
  });

  it("mentions paid managed access to the Linux Sandbox only for an admitted account", async () => {
    render(<ComputerCatalogPage managedLinuxSandboxEligible />);
    await screen.findByText("No computers yet");
    fireEvent.click(screen.getByText("Browse operating systems"));
    expect(screen.getByText(/limited managed access on a paid Hivra Cloud plan/)).toBeInTheDocument();
  });

  it("brings an opened OS catalog below the fold to the top under its heading", async () => {
    const scroll = jest.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      renderCatalog();
      await screen.findByText("No computers yet");
      const details = screen
        .getByText("Browse operating systems")
        .closest("details") as HTMLDetailsElement;
      const grid = details.querySelector("article")?.parentElement as HTMLElement;
      const top = jest.spyOn(grid, "getBoundingClientRect");

      // Opened with its first card already on screen: the page stays put.
      top.mockReturnValue({ top: 200 } as DOMRect);
      details.open = true;
      fireEvent(details, new Event("toggle"));
      expect(scroll).not.toHaveBeenCalled();

      // Opened at the bottom edge: the heading goes to the top, not the grid,
      // so the tapped summary and its collapse control stay visible.
      details.open = false;
      fireEvent(details, new Event("toggle"));
      top.mockReturnValue({ top: window.innerHeight - 40 } as DOMRect);
      details.open = true;
      fireEvent(details, new Event("toggle"));
      expect(scroll).toHaveBeenCalledTimes(1);
      expect(scroll).toHaveBeenCalledWith({ block: "start" });
      expect(scroll.mock.instances[0]).toBe(details);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it("brings a linked profile card into view when the catalog opens", async () => {
    allowPreparedCanary();
    const scroll = jest.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scroll;
    window.history.replaceState(null, "", "#omarchy");
    try {
      renderCatalog();
      await screen.findByText("No computers yet");
      const details = screen
        .getByText("Browse operating systems")
        .closest("details") as HTMLDetailsElement;
      expect(details.open).toBe(true);
      fireEvent(details, new Event("toggle"));
      expect(scroll).toHaveBeenLastCalledWith({ block: "nearest" });
      expect(scroll.mock.instances.at(-1)).toBe(details.querySelector("#omarchy"));
    } finally {
      window.history.replaceState(null, "", window.location.pathname);
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it("keeps Omarchy's prepared path while presenting Windows as needing your own server", async () => {
    allowPreparedCanary();
    renderCatalog();

    await screen.findByText("No computers yet");
    fireEvent.click(screen.getByText("Browse operating systems"));
    expect(
      screen.getByRole("heading", { name: "Ubuntu Desktop" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Omarchy" }),
    ).toBeInTheDocument();
    const omarchyCard = screen
      .getByRole("heading", { name: "Omarchy" })
      .closest("article") as HTMLElement;
    expect(within(omarchyCard).getByText("Ready to launch")).toBeInTheDocument();
    expect(
      within(omarchyCard).getByText("Full Linux desktop in your browser"),
    ).toBeInTheDocument();
    // Substrate details stay available, but behind a collapsed disclosure.
    expect(screen.getAllByText(/^Ready-made computer\.$/i)).toHaveLength(1);
    expect(screen.getByText(/^Ready-made computer\.$/i)).not.toBeVisible();
    fireEvent.click(within(omarchyCard).getByText("Technical details"));
    expect(screen.getByText(/^Ready-made computer\.$/i)).toBeVisible();
    expect(omarchyCard).not.toHaveTextContent(/Canary ready/);
    expect(
      screen.getByRole("link", { name: /Launch Omarchy/i }),
    ).toHaveAttribute(
      "href",
      "/dashboard/launch?kind=computer&start=1&profile=omarchy",
    );
    expect(
      screen.getByRole("heading", { name: "Windows" }),
    ).toBeInTheDocument();
    const windowsCard = screen.getByRole("heading", { name: "Windows" }).closest("article");
    expect(windowsCard).toHaveTextContent("Needs your own server that can run Windows. Add one in Capacity first.");
    expect(windowsCard).not.toHaveTextContent(/Canary ready|prepared Canary|evaluation/i);
    expect(
      screen.getByRole("link", { name: /Launch Windows/i }),
    ).toHaveAttribute(
      "href",
      "/dashboard/launch?kind=computer&start=1&profile=windows",
    );
    expect(
      screen.getByRole("heading", { name: "Windows" }).closest("article"),
    ).toHaveAttribute("id", "windows");
  });

  it("does not offer the prepared Canary computer where it cannot be claimed", async () => {
    // Production shape: the Hivra surfaces are on, but no prepared slot exists,
    // so the claim route answers 503. The card must not be offered at all.
    renderCatalog();

    await screen.findByText("No computers yet");
    fireEvent.click(screen.getByText("Browse operating systems"));

    expect(screen.queryByRole("heading", { name: "Omarchy" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Launch Omarchy/i })).not.toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Launch Ubuntu Desktop/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Launch Windows/i }),
    ).toBeInTheDocument();
  });

  it("preserves an infrastructure target handoff in the unified launch link", async () => {
    mockSearchParamsGetAll.mockImplementation((key: string) =>
      key === "targetId" ? ["22222222-2222-4222-8222-222222222222"] : [],
    );
    renderCatalog();

    await screen.findByText("No computers yet");
    expect(
      screen.getByRole("link", { name: /^Launch computer$/i }),
    ).toHaveAttribute(
      "href",
      "/dashboard/launch?kind=computer&start=1&targetId=22222222-2222-4222-8222-222222222222",
    );
  });

  it("redirects the old inline-launch deep link into the unified journey", async () => {
    mockSearchParamsGet.mockImplementation((key: string) =>
      key === "launch" ? "1" : null,
    );
    mockSearchParamsGetAll.mockImplementation((key: string) =>
      key === "targetId" ? ["22222222-2222-4222-8222-222222222222"] : [],
    );
    renderCatalog();

    await waitFor(() =>
      expect(mockRouterReplace).toHaveBeenCalledWith(
        "/dashboard/launch?kind=computer&start=1&targetId=22222222-2222-4222-8222-222222222222",
      ),
    );
  });

  it("shows only canonical computer resources and does not relabel Hermes agents", async () => {
    (global.fetch as jest.Mock).mockImplementation(
      async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/hivra/agents")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: {
                agents: [
                  {
                    id: "agent-1",
                    type: "codex",
                    name: "Code Agent",
                    status: "running",
                    cpu: 2,
                    ram: 4,
                  },
                  {
                    id: "computer-1",
                    type: "linux-desktop",
                    computer_profile: "ubuntu-desktop",
                    name: "Ubuntu Workstation",
                    status: "running",
                    cpu: 2,
                    ram: 4,
                  },
                ],
              },
            }),
          } as Response;
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    );

    renderCatalog();

    expect(await screen.findByText("Ubuntu Workstation")).toBeInTheDocument();
    expect(screen.queryByText("Code Agent")).not.toBeInTheDocument();
    expect(
      (global.fetch as jest.Mock).mock.calls.some(([input]) =>
        String(input).includes("/api/instances"),
      ),
    ).toBe(false);
  });

  it("keeps capacity and agent inventories as separate destinations", async () => {
    renderCatalog();

    await screen.findByText("No computers yet");
    expect(
      screen.getByRole("link", { name: /Capacity/i }),
    ).toHaveAttribute("href", "/dashboard/infrastructure");
    expect(
      // An agent's computer is its own: point there instead of calling agents
      // "not operating systems" (ATT-11).
      screen.getByText("Agents run on their own computer. Open them, and their computer, from Agents."),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open Agents/i })).toHaveAttribute(
      "href",
      "/dashboard/agents",
    );
  });
  it("opens a Linux computer on its files, not on a desktop it does not have", async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          agents: [
            { id: "lin", type: "linux-desktop", computer_profile: "ubuntu-server", name: "Build box", status: "running", cpu: 1, ram: 2 },
            { id: "ubu", type: "linux-desktop", computer_profile: "ubuntu-desktop", name: "Workstation", status: "running", cpu: 2, ram: 4 },
            { id: "sbx", type: "linux-terminal", computer_profile: "linux-terminal", name: "Sandbox box", status: "running", cpu: 1, ram: 1 },
            { id: "sbx2", type: "linux-desktop", computer_profile: "linux-terminal", name: "Sandbox profile box", status: "running", cpu: 1, ram: 1 },
            { id: "unk", type: "linux-desktop", computer_profile: "plan9", name: "Unknown box", status: "running", cpu: 1, ram: 2 },
          ],
        },
      }),
    });
    renderCatalog();
    await screen.findByText("Build box");
    expect(screen.getByRole("link", { name: /Build box/ })).toHaveAttribute("href", "/dashboard/agent/lin?tab=files");
    expect(screen.getByRole("link", { name: /Workstation/ })).toHaveAttribute("href", "/dashboard/agent/ubu?tab=desktop");
    expect(screen.getByRole("link", { name: /Sandbox box/ })).toHaveAttribute("href", "/dashboard/agent/sbx?tab=manage");
    expect(screen.getByRole("link", { name: /Sandbox box/ })).toHaveTextContent("Linux Sandbox");
    expect(screen.getByRole("link", { name: /Sandbox profile box/ })).toHaveAttribute("href", "/dashboard/agent/sbx2?tab=manage");
    expect(screen.getByRole("link", { name: /Sandbox profile box/ })).toHaveTextContent("Linux Sandbox");
    expect(screen.getByRole("link", { name: /Unknown box/ })).toHaveAttribute("href", "/dashboard/agent/unk?tab=files");
    expect(screen.getByRole("link", { name: /Unknown box/ })).toHaveTextContent("Linux computer");
  });

  it("searches operating systems, filters status, and keeps each native desktop route", async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          agents: [
            {
              id: "arch",
              type: "linux-desktop",
              computer_profile: "omarchy",
              name: "Design workstation",
              status: "running",
              cpu: 4,
              ram: 8,
            },
            {
              id: "win",
              type: "linux-desktop",
              computer_profile: "windows",
              name: "Test machine",
              status: "stopped",
              cpu: 4,
              ram: 8,
            },
            {
              id: "broken",
              type: "linux-desktop",
              computer_profile: "ubuntu-desktop",
              name: "Needs repair",
              status: "error",
              cpu: 2,
              ram: 4,
            },
          ],
        },
      }),
    });
    renderCatalog();
    await screen.findByText("Design workstation");
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search computers" }),
      { target: { value: "omarchy" } },
    );
    expect(
      screen.getByRole("link", { name: /Design workstation/ }),
    ).toHaveAttribute("href", "/dashboard/agent/arch?tab=desktop");
    expect(screen.queryByText("Test machine")).not.toBeInTheDocument();
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search computers" }),
      { target: { value: "" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Stopped" }));
    expect(screen.getByRole("link", { name: /Test machine/ })).toHaveAttribute(
      "href",
      "/dashboard/agent/win?tab=desktop&open=fast",
    );
    expect(screen.queryByText("Design workstation")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Needs attention" }));
    expect(screen.getByText("Needs repair")).toBeInTheDocument();
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search computers" }),
      { target: { value: "missing" } },
    );
    expect(screen.getByText("No matching computers")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Clear search and filters" }),
    );
    expect(screen.getByText("Design workstation")).toBeInTheDocument();
  });

  it("keeps the operating-system catalog out of daily inventory until requested", async () => {
    allowPreparedCanary();
    renderCatalog();
    await screen.findByText("No computers yet");
    expect(
      screen.getByRole("link", { name: /Launch Ubuntu Desktop/i }),
    ).not.toBeVisible();
    expect(
      screen.getByRole("link", { name: /^Launch computer$/i }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByText("Browse operating systems"));
    expect(
      screen.getByRole("link", { name: /Launch Ubuntu Desktop/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Launch Omarchy/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Launch Windows/i }),
    ).toBeInTheDocument();
  });

  it("labels rows with the shared status words and filters starting computers", async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          agents: [
            {
              id: "new",
              type: "linux-desktop",
              computer_profile: "ubuntu-desktop",
              name: "Fresh desktop",
              status: "provisioning",
              cpu: 2,
              ram: 4,
            },
            {
              id: "broken",
              type: "linux-desktop",
              computer_profile: "ubuntu-desktop",
              name: "Needs repair",
              status: "error",
              cpu: 2,
              ram: 4,
            },
            {
              id: "on",
              type: "linux-desktop",
              computer_profile: "ubuntu-desktop",
              name: "Daily driver",
              status: "running",
              cpu: 2,
              ram: 4,
            },
          ],
        },
      }),
    });
    renderCatalog();
    const fresh = await screen.findByRole("link", { name: /Fresh desktop/ });
    expect(fresh).toHaveTextContent("Starting");
    expect(fresh).not.toHaveTextContent(/provisioning/i);
    expect(
      screen.getByRole("link", { name: /Needs repair/ }),
    ).toHaveTextContent("Needs attention");
    expect(
      screen.getByRole("link", { name: /Daily driver/ }),
    ).toHaveTextContent("Running");
    fireEvent.click(screen.getByRole("button", { name: "Starting" }));
    expect(screen.getByText("Fresh desktop")).toBeInTheDocument();
    expect(screen.queryByText("Daily driver")).not.toBeInTheDocument();
    expect(screen.queryByText("Needs repair")).not.toBeInTheDocument();
  });

  it("shows a recoverable inventory error without claiming there are no computers", async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ success: false, error: "Inventory unavailable" }),
    });
    renderCatalog();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Inventory unavailable",
    );
    expect(screen.queryByText("No computers yet")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("picks the computer for Launch's \"Put an agent on a computer I already have\" with the honest pair line", async () => {
    mockSearchParamsGet.mockImplementation((key: string) => (key === "addAgent" ? "1" : null));
    const desk = { id: "11111111-1111-4111-8111-111111111111", type: "linux-desktop", computer_profile: "ubuntu-desktop",
      computer_substrate: "proxmox-kvm", infrastructure_binding_token_enforced: true, name: "MY_UBUNTU_DESKTOP", status: "running", cpu: 2, ram: 4 };
    const windows = { ...desk, id: "22222222-2222-4222-8222-222222222222", computer_profile: "windows", name: "WIN_BOX" };
    // The browser's rows never carry the binding column: the server names the computers that can take Codex.
    const unbound = { ...desk, id: "33333333-3333-4333-8333-333333333333", name: "UNBOUND_DESK" };
    global.fetch = jest.fn(async (input: RequestInfo | URL) => ({ ok: true, status: 200,
      json: async () => String(input).includes("/api/hivra/attached-agents")
        ? { success: true, data: { enabled: true, agents: [], eligibleComputerIds: [desk.id] } }
        : { success: true, data: { agents: [desk, windows, unbound] } } }) as Response);
    renderCatalog();
    const row = await screen.findByRole("link", { name: /MY_UBUNTU_DESKTOP/ });
    await waitFor(() => expect(row).toHaveAttribute("href", `/dashboard/agent/${desk.id}?tab=manage&addAgent=1`));
    expect(within(row).getByText("Adds a new Codex to MY_UBUNTU_DESKTOP. Your other agents stay as they are.")).toBeInTheDocument();
    const other = screen.getByRole("link", { name: /WIN_BOX/ });
    expect(within(other).getByText("Windows computers can't take an agent yet. Ubuntu Desktop computers can.")).toBeInTheDocument();
    expect(other.getAttribute("href")).not.toContain("addAgent");
    expect(within(screen.getByRole("link", { name: /UNBOUND_DESK/ })).getByText("This computer can't take an agent yet."))
      .toBeInTheDocument();
    // A clear header, and the computers that can take an agent come first.
    expect(screen.getByRole("heading", { level: 1, name: "Pick a computer for your agent" })).toBeInTheDocument();
    const names = screen.getAllByRole("link", { name: /MY_UBUNTU_DESKTOP|WIN_BOX|UNBOUND_DESK/ }).map(link => link.textContent);
    expect(names[0]).toContain("MY_UBUNTU_DESKTOP");
    expect(screen.queryByText(/None of your computers can take an agent yet/)).not.toBeInTheDocument();
  });

  it("says plainly when none of the computers can take an agent, and offers to launch an Ubuntu Desktop", async () => {
    mockSearchParamsGet.mockImplementation((key: string) => (key === "addAgent" ? "1" : null));
    const windows = { id: "22222222-2222-4222-8222-222222222222", type: "linux-desktop", computer_profile: "windows",
      computer_substrate: "proxmox-kvm", name: "WIN_BOX", status: "running", cpu: 4, ram: 8 };
    global.fetch = jest.fn(async (input: RequestInfo | URL) => ({ ok: true, status: 200,
      json: async () => String(input).includes("/api/hivra/attached-agents")
        ? { success: true, data: { enabled: true, agents: [], eligibleComputerIds: [] } }
        : { success: true, data: { agents: [windows] } } }) as Response);
    renderCatalog();
    expect(await screen.findByText("None of your computers can take an agent yet. Ubuntu Desktop computers can.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Launch an Ubuntu Desktop/ }))
      .toHaveAttribute("href", "/dashboard/launch?kind=computer&start=1&profile=ubuntu-desktop");
    // Why the one computer it has can't, in one line.
    expect(within(screen.getByRole("link", { name: /WIN_BOX/ })).getByText("Windows computers can't take an agent yet. Ubuntu Desktop computers can.")).toBeInTheDocument();
  });

  it("says the same, and not 'No computers yet', when the owner has no computers at all", async () => {
    mockSearchParamsGet.mockImplementation((key: string) => (key === "addAgent" ? "1" : null));
    global.fetch = jest.fn(async (input: RequestInfo | URL) => ({ ok: true, status: 200,
      json: async () => String(input).includes("/api/hivra/attached-agents")
        ? { success: true, data: { enabled: true, agents: [], eligibleComputerIds: [] } }
        : { success: true, data: { agents: [] } } }) as Response);
    renderCatalog();
    expect(await screen.findByText("None of your computers can take an agent yet. Ubuntu Desktop computers can.")).toBeInTheDocument();
    expect(screen.queryByText("No computers yet")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Launch an Ubuntu Desktop/ })).toBeInTheDocument();
  });

  it("gives a supported computer that can't take Codex now the gate's reason, not the pair line", async () => {
    mockSearchParamsGet.mockImplementation((key: string) => (key === "addAgent" ? "1" : null));
    const desk = { id: "11111111-1111-4111-8111-111111111111", type: "linux-desktop", computer_profile: "ubuntu-desktop",
      computer_substrate: "proxmox-kvm", name: "STOPPED_DESK", status: "stopped", cpu: 2, ram: 4 };
    const busy = { ...desk, id: "22222222-2222-4222-8222-222222222222", name: "CODEX_DESK", status: "running" };
    global.fetch = jest.fn(async (input: RequestInfo | URL) => ({ ok: true, status: 200,
      json: async () => String(input).includes("/api/hivra/attached-agents")
        ? { success: true, data: { enabled: true, agents: [], eligibleComputerIds: [],
          computerReasons: { [desk.id]: "Start the computer to add Codex.", [busy.id]: "Codex is already on this computer." } } }
        : { success: true, data: { agents: [desk, busy] } } }) as Response);
    renderCatalog();
    const stopped = await screen.findByRole("link", { name: /STOPPED_DESK/ });
    await waitFor(() => expect(within(stopped).getByText("Start the computer to add Codex.")).toBeInTheDocument());
    expect(stopped).toHaveAttribute("href", `/dashboard/agent/${desk.id}?tab=manage`);
    const present = screen.getByRole("link", { name: /CODEX_DESK/ });
    expect(within(present).getByText("Codex is already on this computer.")).toBeInTheDocument();
    expect(screen.queryByText(/Adds a new Codex/)).not.toBeInTheDocument();
  });

  it("ignores ?addAgent=1 where attach is not offered (production)", async () => {
    mockSearchParamsGet.mockImplementation((key: string) => (key === "addAgent" ? "1" : null));
    const desk = { id: "11111111-1111-4111-8111-111111111111", type: "linux-desktop", computer_profile: "ubuntu-desktop",
      computer_substrate: "proxmox-kvm", name: "MY_UBUNTU_DESKTOP", status: "running", cpu: 2, ram: 4 };
    global.fetch = jest.fn(async (input: RequestInfo | URL) => ({ ok: true, status: 200,
      json: async () => String(input).includes("/api/hivra/attached-agents")
        ? { success: true, data: { enabled: false, agents: [], eligibleComputerIds: [] } }
        : { success: true, data: { agents: [desk] } } }) as Response);
    renderCatalog();
    const row = await screen.findByRole("link", { name: /MY_UBUNTU_DESKTOP/ });
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith("/api/hivra/attached-agents", expect.anything()));
    expect(within(row).queryByText(/Adds a new Codex|Not available to add/)).not.toBeInTheDocument();
    expect(row.getAttribute("href")).not.toContain("addAgent");
  });

  it("uses currentColor on primaryButton icons so CTA icons stay high-contrast", () => {
    const css = readFileSync(path.join(__dirname, "..", "ComputerCatalogPage.module.css"), "utf8");
    const match = css.match(/\.primaryButton\s+svg\s*\{([^}]*)\}/);
    expect(match?.[1]).toMatch(/color:\s*currentColor/);
    expect(match?.[1]).not.toMatch(/var\(--hg-fg\)/);
  });
});
