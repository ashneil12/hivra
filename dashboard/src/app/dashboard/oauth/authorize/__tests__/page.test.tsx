/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import React from "react";
import { render, screen, waitFor } from "@testing-library/react";

import OAuthAuthorizePage from "../page";

const searchParamsGetMock = jest.fn();

jest.mock("next/navigation", () => ({
  useSearchParams: () => ({ get: searchParamsGetMock }),
}));

describe("OAuthAuthorizePage", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    searchParamsGetMock.mockImplementation((key: string) => {
      if (key === "client_id") return "client-1";
      if (key === "redirect_uri") return "http://localhost:9999/callback";
      if (key === "code_challenge") return "challenge";
      if (key === "scope") return "hub:read";
      return null;
    });
  });

  it("replaces the validating subtitle, disables checkboxes, and uses muted button styling on error", async () => {
    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: "Invalid client_id" }),
    })) as unknown as typeof fetch;

    render(<OAuthAuthorizePage />);

    expect(await screen.findByText("Invalid client_id")).toBeInTheDocument();
    expect(screen.queryByText("Validating client request...")).not.toBeInTheDocument();
    expect(screen.getByText("Authorization request could not be validated.")).toBeInTheDocument();

    for (const checkbox of screen.getAllByRole("checkbox")) {
      expect(checkbox).toBeDisabled();
    }

    const allowButton = screen.getByRole("button", { name: "Allow access" });
    expect(allowButton).toBeDisabled();
    expect(allowButton.className).toContain("disabled:bg-zinc-800");
    expect(allowButton.className).toContain("disabled:text-zinc-400");
  });

  it("enables approval and non-locked scopes when validation succeeds", async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        client: { clientName: "Cursor MCP" },
        redirectUri: "http://localhost:9999/callback",
        requestedScopes: ["hub:read"],
      }),
    })) as unknown as typeof fetch;

    render(<OAuthAuthorizePage />);

    expect(await screen.findByText("Cursor MCP wants to connect to your Hivra Hub.")).toBeInTheDocument();
    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes[0]).toBeDisabled();
    expect(checkboxes[1]).not.toBeDisabled();
    expect(checkboxes[2]).not.toBeDisabled();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Allow access" })).not.toBeDisabled();
    });
  });
});
