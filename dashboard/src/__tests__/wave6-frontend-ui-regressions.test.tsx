/** @jest-environment jsdom */
import React from "react";
import { render, fireEvent, waitFor } from "@testing-library/react";
import { TaskModal } from "@/components/scheduled-tasks/TaskModal";

jest.mock("@/lib/client/logger", () => ({
  clientLog: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));

describe("Wave 6 frontend UI regressions", () => {
  const origFetch = global.fetch;

  beforeEach(() => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: [{ name: "default", display_name: "Default" }] }),
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = origFetch;
  });

  it("TaskModal preserves typed form fields when parent passes a fresh agents array reference", async () => {
    const onSave = jest.fn();
    const onClose = jest.fn();
    const baseAgent = { id: "agent-1", name: "Alpha", status: "running" };

    const { rerender, getByPlaceholderText, getByRole } = render(
      <TaskModal
        isOpen={true}
        onClose={onClose}
        onSave={onSave}
        saving={false}
        saveError={null}
        agents={[{ ...baseAgent }]}
        editingJobInitial={null}
        editingAgentId="agent-1"
        editingProfileName="default"
      />,
    );

    const commandBox = getByPlaceholderText(/Check Twitter/i) as HTMLTextAreaElement;
    fireEvent.change(commandBox, { target: { value: "Summarize morning inbox" } });
    expect(commandBox.value).toBe("Summarize morning inbox");

    // Re-render with a brand-new agents array reference + saving=true + saveError
    rerender(
      <TaskModal
        isOpen={true}
        onClose={onClose}
        onSave={onSave}
        saving={true}
        saveError="Gateway timed out"
        agents={[{ ...baseAgent }]}
        editingJobInitial={null}
        editingAgentId="agent-1"
        editingProfileName="default"
      />,
    );

    await waitFor(() => {
      expect(commandBox.value).toBe("Summarize morning inbox");
      expect(getByRole("alert").textContent).toContain("Gateway timed out");
    });
  });
});
