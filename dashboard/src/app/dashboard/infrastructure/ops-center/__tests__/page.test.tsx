/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import OpsSecurityCenterPage from "../page";

function jsonResponse(body: unknown, init: { ok?: boolean; status?: number } = {}): Response {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => body,
  } as Response;
}

describe("OpsSecurityCenterPage", () => {
  const originalAuthMode = process.env.NEXT_PUBLIC_HIVRA_AUTH_MODE;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.NEXT_PUBLIC_HIVRA_AUTH_MODE;
    fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/infrastructure/command-approvals")) return jsonResponse({ approvals: [] });
      if (url === "/api/infrastructure/ssh-access") return jsonResponse({ grants: [] });
      if (url.startsWith("/api/infrastructure/fix-proposals")) return jsonResponse({ proposals: [] });
      if (url === "/api/infrastructure/secret-vaults") return jsonResponse({ vaults: [] });
      if (url === "/api/infrastructure/daemon-certs") return jsonResponse({ certificates: [] });
      if (url === "/api/infrastructure/host-policies") return jsonResponse({ policies: [] });
      if (url === "/api/infrastructure/spend-budgets") return jsonResponse({ budgets: [] });
      if (url === "/api/self-host/health") return jsonResponse({ error: "Not found" }, { ok: false, status: 404 });
      if (url === "/api/self-host/auth/passkeys") return jsonResponse({ error: "Not found" }, { ok: false, status: 404 });
      throw new Error(`Unexpected request: ${url}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    if (originalAuthMode === undefined) delete process.env.NEXT_PUBLIC_HIVRA_AUTH_MODE;
    else process.env.NEXT_PUBLIC_HIVRA_AUTH_MODE = originalAuthMode;
  });

  it("skips fetching self-host passkeys in managed Clerk mode", async () => {
    render(<OpsSecurityCenterPage />);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/self-host/health", expect.objectContaining({ cache: "no-store" }));
    });

    expect(fetchMock).not.toHaveBeenCalledWith("/api/self-host/auth/passkeys");
    expect(screen.getByText(/Passkeys:/)).toHaveTextContent("Passkeys: n/a");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("handles 404 cleanly on /api/self-host/auth/passkeys when in local auth mode", async () => {
    process.env.NEXT_PUBLIC_HIVRA_AUTH_MODE = "local";
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/self-host/health") {
        return jsonResponse({ status: "healthy", mode: "self-host", scheduler: { status: "ok", lastBeatAt: null, ageSeconds: 1 } });
      }
      if (url === "/api/self-host/auth/passkeys") {
        return jsonResponse({ error: "Not found" }, { ok: false, status: 404 });
      }
      if (url.startsWith("/api/infrastructure/command-approvals")) return jsonResponse({ approvals: [] });
      if (url === "/api/infrastructure/ssh-access") return jsonResponse({ grants: [] });
      if (url.startsWith("/api/infrastructure/fix-proposals")) return jsonResponse({ proposals: [] });
      if (url === "/api/infrastructure/secret-vaults") return jsonResponse({ vaults: [] });
      if (url === "/api/infrastructure/daemon-certs") return jsonResponse({ certificates: [] });
      if (url === "/api/infrastructure/host-policies") return jsonResponse({ policies: [] });
      if (url === "/api/infrastructure/spend-budgets") return jsonResponse({ budgets: [] });
      throw new Error(`Unexpected request: ${url}`);
    });

    render(<OpsSecurityCenterPage />);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/self-host/auth/passkeys", expect.objectContaining({ cache: "no-store" }));
    });
    expect(screen.getByText(/Passkeys:/)).toHaveTextContent("Passkeys: n/a");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("validates spend budget Max USD before calling POST /api/infrastructure/spend-budgets", async () => {
    render(<OpsSecurityCenterPage />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/infrastructure/spend-budgets", expect.objectContaining({ cache: "no-store" })));

    const maxUsdInput = screen.getByPlaceholderText("Max USD");
    const submitButton = screen.getByRole("button", { name: "Save Cap" });

    for (const invalid of ["abc", "0", "-10", "  "]) {
      fireEvent.change(maxUsdInput, { target: { value: invalid } });
      fireEvent.click(submitButton);

      expect(screen.getByRole("alert")).toHaveTextContent(/valid positive USD amount/i);
      expect(maxUsdInput).toHaveAttribute("aria-invalid", "true");
    }

    const postCalls = fetchMock.mock.calls.filter(
      ([url, init]) => url === "/api/infrastructure/spend-budgets" && (init as RequestInit | undefined)?.method === "POST"
    );
    expect(postCalls).toHaveLength(0);

    fireEvent.change(maxUsdInput, { target: { value: "25.5" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(submitButton);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/infrastructure/spend-budgets",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ scopeType: "agent", scopeId: "default", maxUsd: 25.5 }),
        })
      );
    });
  });
});
