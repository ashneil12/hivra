/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { HivraSkills } from "../HivraSkills";
import { hermesMotion } from "@/components/ui/motion";
import { deleteBoxSkill, listBoxSkills, type BoxSkill } from "@/lib/hivra/agent-api";

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "agent-1" }),
}));

jest.mock("@/lib/hivra/agent-api", () => ({
  ...jest.requireActual("@/lib/hivra/agent-api"),
  listBoxSkills: jest.fn(),
  deleteBoxSkill: jest.fn(),
}));

const listBoxSkillsMock = listBoxSkills as jest.MockedFunction<typeof listBoxSkills>;
const deleteBoxSkillMock = deleteBoxSkill as jest.MockedFunction<typeof deleteBoxSkill>;

const SAMPLE_SKILLS: BoxSkill[] = [
  { id: "code-review", name: "code-review", description: "Reviews pull requests cleanly." },
  { id: "db-triage", name: "db-triage", description: "Inspects slow queries." },
];

describe("HivraSkills", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    listBoxSkillsMock.mockResolvedValue(SAMPLE_SKILLS);
    deleteBoxSkillMock.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("uses inline coyote-time undo instead of window.confirm and cancels removal on Undo", async () => {
    const confirmSpy = jest.spyOn(window, "confirm").mockReturnValue(true);

    render(<HivraSkills boxUrl="https://computer.example.com" token="tok" />);
    expect(await screen.findByText("code-review")).toBeInTheDocument();

    const removeButtons = screen.getAllByRole("button", { name: "Remove skill" });
    fireEvent.click(removeButtons[0]);

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(deleteBoxSkillMock).not.toHaveBeenCalled();
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent('Removing "code-review"…');
    expect(status).toHaveTextContent("this computer");

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    act(() => {
      jest.advanceTimersByTime(hermesMotion.tactile.coyoteUndoMs + 500);
    });
    expect(deleteBoxSkillMock).not.toHaveBeenCalled();
    expect(screen.getByText("code-review")).toBeInTheDocument();
  });

  it("commits skill deletion when the coyote-time grace window expires", async () => {
    const confirmSpy = jest.spyOn(window, "confirm").mockReturnValue(true);

    render(<HivraSkills boxUrl="https://computer.example.com" token="tok" />);
    expect(await screen.findByText("code-review")).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: "Remove skill" })[0]);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(deleteBoxSkillMock).not.toHaveBeenCalled();

    await act(async () => {
      jest.advanceTimersByTime(hermesMotion.tactile.coyoteUndoMs);
    });

    await waitFor(() => {
      expect(deleteBoxSkillMock).toHaveBeenCalledWith("https://computer.example.com", "code-review", "tok");
    });
    await waitFor(() => {
      expect(screen.queryByText("code-review")).not.toBeInTheDocument();
    });
  });

  it("commits immediately on Remove now and flushes pending removal on unmount", async () => {
    const { unmount } = render(<HivraSkills boxUrl="https://computer.example.com" token="tok" />);
    expect(await screen.findByText("code-review")).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: "Remove skill" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Remove now" }));

    await waitFor(() => {
      expect(deleteBoxSkillMock).toHaveBeenCalledWith("https://computer.example.com", "code-review", "tok");
    });
    await waitFor(() => {
      expect(screen.queryByText("code-review")).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Remove skill" }));
    expect(screen.getByRole("status")).toHaveTextContent('Removing "db-triage"…');

    unmount();
    expect(deleteBoxSkillMock).toHaveBeenCalledWith("https://computer.example.com", "db-triage", "tok");
  });
});
