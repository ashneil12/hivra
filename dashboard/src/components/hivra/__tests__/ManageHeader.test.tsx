/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ManageHeader } from "../manage/ManageHeader";

const baseProps = {
  eyebrow: "Agent settings",
  name: "Old Name",
  status: "running",
  statusLabel: "running",
  subtitle: "Codex · Hivra Cloud",
  renaming: false,
  disabled: false,
};

describe("ManageHeader optimistic rename", () => {
  it("shows the new name immediately while renaming is in flight and rolls back when parent reports an error", () => {
    const onRename = jest.fn();
    const { rerender } = render(<ManageHeader {...baseProps} onRename={onRename} />);

    fireEvent.click(screen.getByRole("button", { name: /Rename/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "New Name" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Name" }), { key: "Enter" });

    expect(onRename).toHaveBeenCalledWith("New Name");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("New Name");

    rerender(<ManageHeader {...baseProps} onRename={onRename} renaming={true} disabled={true} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("New Name");
    expect(screen.getByLabelText("Renaming")).toBeInTheDocument();

    rerender(
      <ManageHeader
        {...baseProps}
        onRename={onRename}
        renaming={false}
        disabled={false}
        error={<div role="alert">Could not rename</div>}
      />,
    );
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Old Name");
    expect(screen.getByRole("alert")).toHaveTextContent("Could not rename");
  });

  it("reverts to the saved name if onRename returns a rejected promise", async () => {
    let rejectRename!: (err: Error) => void;
    const onRename = jest.fn(() => new Promise<void>((_res, rej) => { rejectRename = rej; }));
    render(<ManageHeader {...baseProps} onRename={onRename} />);

    fireEvent.click(screen.getByRole("button", { name: /Rename/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Studio" } });
    fireEvent.click(screen.getByRole("button", { name: "Save name" }));

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Studio");

    rejectRename(new Error("Rename failed"));
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Old Name"));
  });

  it("keeps the optimistic name across unrelated parent re-renders that pass a fresh JSX error node", () => {
    const onRename = jest.fn();
    const { rerender } = render(
      <ManageHeader
        {...baseProps}
        onRename={onRename}
        error={<div role="alert">Previous error</div>}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Rename/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Next Name" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Name" }), { key: "Enter" });
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Next Name");

    // Unrelated parent re-render allocates a brand new JSX element for error before renaming finishes.
    rerender(
      <ManageHeader
        {...baseProps}
        onRename={onRename}
        renaming={false}
        error={<div role="alert">Previous error</div>}
      />,
    );
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Next Name");

    // Parent flips renaming to true, then re-renders again with another fresh error JSX element.
    rerender(
      <ManageHeader
        {...baseProps}
        onRename={onRename}
        renaming={true}
        disabled={true}
        error={<div role="alert">Previous error</div>}
      />,
    );
    rerender(
      <ManageHeader
        {...baseProps}
        onRename={onRename}
        renaming={true}
        disabled={true}
        error={<div role="alert">Previous error</div>}
      />,
    );
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Next Name");

    // Only when renaming transitions true -> false with an error does optimisticName roll back.
    rerender(
      <ManageHeader
        {...baseProps}
        onRename={onRename}
        renaming={false}
        disabled={false}
        error={<div role="alert">Rename failed</div>}
      />,
    );
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Old Name");
  });

  it("ignores Enter while an IME composition is active", () => {
    const onRename = jest.fn();
    render(<ManageHeader {...baseProps} onRename={onRename} />);

    fireEvent.click(screen.getByRole("button", { name: /Rename/ }));
    const input = screen.getByRole("textbox", { name: "Name" });
    fireEvent.change(input, { target: { value: "新しい名前" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });

    expect(onRename).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Name" })).toBeInTheDocument();

    fireEvent.keyDown(input, { key: "Enter", isComposing: false });
    expect(onRename).toHaveBeenCalledWith("新しい名前");
  });
});
