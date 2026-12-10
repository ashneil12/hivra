/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AccountMemoryEditor } from "../AccountMemoryEditor";

describe("AccountMemoryEditor", () => {
  const realFetch = global.fetch;

  afterEach(() => {
    global.fetch = realFetch;
  });

  it("tracks dirty state, keeps textarea editable while saving without clobbering new edits, and saves on Cmd/Ctrl+S", async () => {
    let resolveFirstSave!: (res: Response) => void;
    const fetchMock = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { content: "Initial notes" } }),
      } as Response)
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveFirstSave = resolve; }))
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { content: "Updated notes + more" } }),
      } as Response);
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<AccountMemoryEditor />);
    const textarea = await screen.findByLabelText(/What should all your agents know/i);
    await waitFor(() => expect(textarea).toHaveValue("Initial notes"));

    const saveBtn = screen.getByRole("button", { name: "Save" });
    expect(saveBtn).toBeDisabled();

    fireEvent.change(textarea, { target: { value: "Updated notes" } });
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    expect(saveBtn).toBeEnabled();

    fireEvent.keyDown(textarea, { key: "s", metaKey: true });
    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    expect(textarea).toBeEnabled();

    fireEvent.change(textarea, { target: { value: "Updated notes + more" } });
    expect(textarea).toHaveValue("Updated notes + more");

    await act(async () => {
      resolveFirstSave({
        ok: true,
        json: async () => ({ success: true, data: { content: "Updated notes" } }),
      } as Response);
    });

    expect(textarea).toHaveValue("Updated notes + more");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();

    fireEvent.keyDown(textarea, { key: "s", ctrlKey: true });
    expect(await screen.findByText(/Saved — new agents will start with this/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("keeps Save disabled and textarea locked when initial load fails, preventing empty overwrite", async () => {
    const fetchMock = jest.fn().mockResolvedValueOnce({
      ok: false,
      json: async () => ({ success: false, error: "Temporary DB error" }),
    } as Response);
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<AccountMemoryEditor />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Temporary DB error");
    const textarea = screen.getByLabelText(/What should all your agents know/i);
    const saveBtn = screen.getByRole("button", { name: "Save" });
    expect(textarea).toBeDisabled();
    expect(saveBtn).toBeDisabled();
    expect(screen.getByRole("button", { name: "Retry load" })).toBeEnabled();

    fireEvent.keyDown(textarea, { key: "s", metaKey: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("prevents rapid duplicate PUT saves on double Cmd+S before first save settles", async () => {
    let resolvePut!: (v: Response) => void;
    let putCount = 0;
    const fetchMock = jest.fn((_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        putCount += 1;
        return new Promise<Response>((resolve) => { resolvePut = resolve; });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ success: true, data: { content: "initial" } }),
      } as Response);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<AccountMemoryEditor />);
    const textarea = await screen.findByLabelText(/What should all your agents know/i);
    await waitFor(() => expect(textarea).not.toBeDisabled());
    fireEvent.change(textarea, { target: { value: "updated memory" } });
    fireEvent.keyDown(textarea, { key: "s", metaKey: true });
    fireEvent.keyDown(textarea, { key: "s", metaKey: true });
    expect(putCount).toBe(1);
    resolvePut({ ok: true, json: async () => ({ success: true, data: { content: "updated memory" } }) } as Response);
    expect(await screen.findByText(/Saved — new agents/)).toBeInTheDocument();
  });
});
