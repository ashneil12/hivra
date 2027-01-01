/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import React from "react";
import { render, screen } from "@testing-library/react";

const authMock = jest.fn();
const redirectMock = jest.fn((target: string) => {
  throw new Error(`NEXT_REDIRECT:${target}`);
});

jest.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
}));

jest.mock("next/navigation", () => ({
  redirect: (target: string) => redirectMock(target),
}));

jest.mock("@/components/layout/DashboardPageShell", () => ({
  DashboardPageShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

jest.mock("@/components/dashboard/SharedMemorySettingsPanel", () => ({
  SharedMemorySettingsPanel: () => <div data-testid="mock-shared-memory-panel" />,
}));

jest.mock("@/components/dashboard/AccountMemoryEditor", () => ({
  AccountMemoryEditor: () => <div data-testid="mock-account-memory-editor" />,
}));

import AccountMemoryPage from "../page";

describe("AccountMemoryPage (/dashboard/settings/memory)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("redirects unauthenticated visitors to /sign-in", async () => {
    authMock.mockResolvedValue({ userId: null });

    await expect(AccountMemoryPage()).rejects.toThrow("NEXT_REDIRECT:/sign-in");
    expect(redirectMock).toHaveBeenCalledWith("/sign-in");
  });

  it("uses plain-English Live Shared Memory heading without internal GBrain codename", async () => {
    authMock.mockResolvedValue({ userId: "user_123" });

    render(await AccountMemoryPage());

    expect(screen.getByRole("heading", { level: 1, name: /Shared agent memory/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Live Shared Memory" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Warm-start notes (USER.md)" })).toBeInTheDocument();
    expect(screen.queryByText(/gbrain/i)).not.toBeInTheDocument();
  });
});
