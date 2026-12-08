/**
 * @jest-environment jsdom
 */
import React from "react";
import { render, fireEvent, waitFor } from "@testing-library/react";
import { ConnectAgentPanel } from "@/components/agents/ConnectAgentPanel";

describe("Wave 22b UI hardening regressions", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test("ConnectAgentPanel prevents duplicate API key minting on synchronous double-submit", async () => {
    let resolvePost!: (value: Response) => void;
    const postPromise = new Promise<Response>((r) => {
      resolvePost = r;
    });
    const fetchMock = jest.fn((_url: unknown, init?: RequestInit) => {
      if (init?.method === "POST") return postPromise;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ data: { sessions: [] } }),
      } as unknown as Response);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const { container } = render(<ConnectAgentPanel initialKeys={[]} />);
    const form = container.querySelector("form");
    expect(form).not.toBeNull();
    fireEvent.submit(form!);
    fireEvent.submit(form!);

    const postCalls = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST");
    expect(postCalls).toHaveLength(1);

    resolvePost({
      ok: true,
      status: 201,
      json: async () => ({ data: { id: "k1", label: "External Agent", token: "hiv_tok_123", scopes: ["read"] } }),
    } as unknown as Response);

    await waitFor(() => {
      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
  });
});
