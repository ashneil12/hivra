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
});
