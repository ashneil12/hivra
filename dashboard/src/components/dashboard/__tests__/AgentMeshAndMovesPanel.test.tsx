/**
 * @jest-environment jsdom
 */
import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { AgentMeshAndMovesPanel } from "../AgentMeshAndMovesPanel";

describe("AgentMeshAndMovesPanel", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("renders live local & cloud peers, peer messages, moves, and zero-MCP setup command", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: {
          peers: [
            {
              peerId: "local:claude-code:hivra",
              runtime: "claude-code",
              location: "local",
              hostLabel: "macbook",
              repoLabel: "hivra",
              gitBranch: "canary",
              state: "working",
              summary: "Building unified mesh",
              updatedAt: "2026-12-04T19:00:00Z",
            },
            {
              peerId: "cloud:hermes:main",
              runtime: "hermes",
              location: "cloud",
              hostLabel: "hivra-cloud",
              repoLabel: null,
              gitBranch: null,
              state: "idle",
              summary: "Ready",
              updatedAt: "2026-12-04T19:00:00Z",
            },
          ],
          recentMessages: [
            {
              messageId: "00000000-0000-4000-8000-000000000099",
              threadId: "t1",
              fromPeerId: "local:claude-code:hivra",
              toPeerId: "cloud:hermes:main",
              kind: "question",
              status: "delivered",
              hopDepth: 0,
              bodyPreview: "Share latest research notes",
              createdAt: "2026-12-04T19:00:00Z",
            },
          ],
          moves: [
            {
              moveId: "00000000-0000-4000-8000-000000000050",
              direction: "local_to_cloud",
              mode: "transfer",
              runtime: "claude-code",
              targetComputerId: "cloud-box-1",
              state: "active",
              hasBundle: false,
              bundlePurgedAt: "2026-12-04T19:01:00Z",
              resumeCommand: "hivra attach cloud-box-1",
              updatedAt: "2026-12-04T19:01:00Z",
            },
          ],
        },
      }),
    }) as unknown as typeof fetch;

    render(<AgentMeshAndMovesPanel />);

    expect(screen.getByText(/hivra setup --no-mcp --accept-memory-consent/i)).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getAllByText("local:claude-code:hivra").length).toBeGreaterThan(0);
    });
    expect(screen.getAllByText("cloud:hermes:main").length).toBeGreaterThan(0);
    expect(screen.getByText(/Share latest research notes/)).toBeInTheDocument();
    expect(screen.getByText(/bundle purged/)).toBeInTheDocument();

    // Interactive peer message + broadcast + rollback post to /api/account/shared-memory/mesh
    const msgButtons = screen.getAllByRole("button", { name: /^Message$/i });
    fireEvent.click(msgButtons[0]);
    const input = screen.getByLabelText(/Message local:claude-code:hivra/i);
    fireEvent.change(input, { target: { value: "Check build logs" } });
    fireEvent.click(screen.getByRole("button", { name: /^Send$/i }));
    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/account/shared-memory/mesh",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            action: "send",
            toPeerId: "local:claude-code:hivra",
            body: "Check build logs",
          }),
        }),
      );
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Rollback$/i })).not.toBeDisabled();
    });
    fireEvent.click(screen.getByRole("button", { name: /^Rollback$/i }));
    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/account/shared-memory/mesh",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            action: "rollback_move",
            moveId: "00000000-0000-4000-8000-000000000050",
          }),
        }),
      );
    });
  });
});
