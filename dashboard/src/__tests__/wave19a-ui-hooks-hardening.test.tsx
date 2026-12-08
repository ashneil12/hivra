/**
 * @jest-environment jsdom
 */
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AgentSpendLimit } from "@/components/hivra/AgentSpendLimit";
import { slugifyHeading } from "@/app/agents/content/markup";
import { createSurfaceMetadataCache } from "@/components/hivra/useSurfaceBootstrap";

describe("Wave 19a UI & hooks hardening", () => {
  const origFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterAll(() => {
    global.fetch = origFetch;
  });

  test("AgentSpendLimit prevents duplicate PUT on synchronous double click and handles invalid resetsAt", async () => {
    let resolvePut!: (v: unknown) => void;
    const putPromise = new Promise((r) => { resolvePut = r; });
    const fetchMock = jest.fn((_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") return putPromise;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            dailyLimitUsd: 10,
            defaultDailyLimitUsd: 5,
            effectiveDailyLimitUsd: 10,
            spentTodayUsd: 10,
            reachedToday: true,
            lastReachedAt: null,
            resetsAt: "not-a-valid-date",
            days: [],
          },
        }),
      });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<AgentSpendLimit agentId="ag-1" />);
    const saveBtn = await screen.findByRole("button", { name: /save limit/i });
    expect(document.body.textContent).toContain("midnight UTC");
    expect(document.body.textContent).not.toContain("Invalid Date");

    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);

    const putCalls = fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT");
    expect(putCalls).toHaveLength(1);

    resolvePut({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          dailyLimitUsd: 10,
          defaultDailyLimitUsd: 5,
          effectiveDailyLimitUsd: 10,
          spentTodayUsd: 10,
          reachedToday: true,
          lastReachedAt: null,
          resetsAt: "2026-12-09T00:00:00Z",
          days: [],
        },
      }),
    });
    await waitFor(() => expect(screen.getByText(/Daily limit saved/i)).toBeTruthy());
  });

  test("slugifyHeading trims leading and trailing dashes in linear time", () => {
    expect(slugifyHeading("---What can you use it for?---")).toBe("what-can-you-use-it-for");
    expect(slugifyHeading("a" + "-".repeat(20_000))).toBe("a");
  });

  test("createSurfaceMetadataCache evicts rejected metadata reads instead of caching permanently", async () => {
    let calls = 0;
    global.fetch = jest.fn(() => {
      calls += 1;
      if (calls === 1) return Promise.reject(new Error("network blip"));
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({ surfaceAuth: "post-cookie-v1", nativeReady: true }),
      });
    }) as unknown as typeof fetch;

    const cache = createSurfaceMetadataCache();
    await cache.read("https://box.example.test/api/meta", "tok-1").catch(() => null);
    await new Promise((r) => setTimeout(r, 0));
    const second = await cache.read("https://box.example.test/api/meta", "tok-1");
    expect(calls).toBe(2);
    expect(second).toBeDefined();
  });
});
