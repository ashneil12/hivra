/**
 * @jest-environment jsdom
 */
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { VenicePromoBox } from "@/components/billing/VenicePromoBox";
import { CancelSaveFlow } from "@/components/billing/CancelSaveFlow";
import { ReportProblemLink } from "@/components/support/ReportProblemLink";
import { FileExplorer } from "@/components/explorer/FileExplorer";

jest.mock("@/lib/telemetry/posthog-client", () => ({
  captureClient: jest.fn(),
}));

describe("Wave 17a UI hardening", () => {
  const origFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterAll(() => {
    global.fetch = origFetch;
  });

  test("VenicePromoBox prevents duplicate promo POST on synchronous double submit", async () => {
    let resolvePost!: (v: unknown) => void;
    const postPromise = new Promise((r) => { resolvePost = r; });
    const fetchMock = jest.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST") return postPromise;
      return Promise.resolve({
        ok: true,
        json: async () => ({ data: { enabled: true, lines: [], codeEntry: true } }),
      });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<VenicePromoBox />);
    const input = await screen.findByLabelText(/Have a code/i);
    fireEvent.change(input, { target: { value: "SAVE50" } });
    const form = input.closest("form")!;
    fireEvent.submit(form);
    fireEvent.submit(form);

    const postCalls = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(postCalls).toHaveLength(1);

    resolvePost({ ok: true, json: async () => ({ data: { message: "Applied" } }) });
    await waitFor(() => expect(screen.getByText("Applied")).toBeTruthy());
  });

  test("CancelSaveFlow fires churn survey and onCancelAnyway only once on rapid double click", () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock as unknown as typeof fetch;
    const onCancel = jest.fn();

    render(<CancelSaveFlow plan="operator" onClose={jest.fn()} onCancelAnyway={onCancel} />);
    const radio = screen.getByLabelText(/something broke/i);
    fireEvent.click(radio);
    const cancelBtn = screen.getByRole("button", { name: /cancel anyway/i });
    fireEvent.click(cancelBtn);
    fireEvent.click(cancelBtn);

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("ReportProblemLink posts /api/support/report at most once on repeated clicks", () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<ReportProblemLink surface="test" summary="something broke" />);
    const link = screen.getByTestId("report-problem-link");
    fireEvent.click(link);
    fireEvent.click(link);
    fireEvent.click(link);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("FileExplorer URL-encodes instanceId and handles invalid/huge sizes and dates safely", async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        files: [
          { name: "neg.txt", type: "file", size: -42, modified: Number.NaN },
          { name: "huge.bin", type: "file", size: 1e18, modified: 1700000000 },
        ],
      }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<FileExplorer instanceId="inst/with?bad#chars" />);
    await waitFor(() => expect(screen.getByText("neg.txt")).toBeTruthy());
    expect(fetchMock.mock.calls[0][0]).toBe("/api/instances/inst%2Fwith%3Fbad%23chars/sftp");
    expect(fetchMock.mock.calls[0][1]?.signal).toBeDefined();
    expect(document.body.textContent).not.toContain("NaN");
    expect(document.body.textContent).not.toContain("undefined");
    expect(document.body.textContent).not.toContain("Invalid Date");
  });
});
