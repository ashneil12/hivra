/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { fireEvent, render, screen } from "@testing-library/react";
import { ManageHistory } from "../manage/ManageAdvancedParts";

const mockGetAgentEvents = jest.fn();
jest.mock("@/lib/hivra/agent-api", () => ({
  getAgentEvents: (...args: unknown[]) => mockGetAgentEvents(...args),
}));
jest.mock("../ManageLayout", () => ({
  useManageSectionVisible: () => true,
}));

describe("ManageHistory graceful degradation", () => {
  beforeEach(() => {
    mockGetAgentEvents.mockReset();
  });

  it("keeps loaded history visible when a Refresh fails and renders the error above it", async () => {
    mockGetAgentEvents
      .mockResolvedValueOnce([
        { event: "restarted", createdAt: "2026-09-23T10:00:00.000Z", label: "Restarted" },
      ])
      .mockRejectedValueOnce(new Error("Temporary network timeout"));

    render(<ManageHistory agentId="agent-1" />);
    expect(await screen.findByText("Restarted")).toBeVisible();

    const refresh = screen.getByRole("button", { name: "Refresh" });
    fireEvent.click(refresh);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Temporary network timeout");
    expect(screen.getByText("Restarted")).toBeVisible();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
    expect(alert.compareDocumentPosition(screen.getByRole("list")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
