import { randomUUID } from "node:crypto";
import { AGENT_MODEL_SETTINGS_CHANGED_EVENT, cancelAgentLaunchModel, continueAgentLaunchModel, getAgentModelSettings, resumeAgentModelSettings, setAgentModelSettings } from "../agent-model-settings-api";

const op = randomUUID(), originalFetch = global.fetch;
const input = { provider: "venice" as const, mode: "byok" as const, apiKey: "synthetic-fixture-key" };
const requestId = randomUUID();
const launch = { requestId, operationId: op, createdAt: "2026-08-28T00:00:00Z", state: "needs_attention",
  requested: { provider: "venice", mode: "byok", model: "fixture-model" } };
beforeEach(() => { global.fetch = jest.fn(); });
afterEach(() => { global.fetch = originalFetch; jest.useRealTimers(); });
const respond = (data: unknown, status = 200) => jest.mocked(fetch).mockResolvedValue(Response.json({ success: true, data }, { status }));

it("reads only key-free summaries with same-origin credentials and no cache", async () => {
  respond({ llm: null, pending: null });
  expect(await getAgentModelSettings("agent/fixture")).toEqual({ llm: null, pending: null });
  expect(fetch).toHaveBeenCalledWith("/api/hivra/agents/agent%2Ffixture/llm", expect.objectContaining({ method: "GET", cache: "no-store", redirect: "error", credentials: "same-origin" }));
});
it.each(["apply", "resume"])("sends an explicit %s request once and keeps pending distinct from applied", async action => {
  respond({ operationId: op, status: "pending", reason: "delivery_unconfirmed" }, 202);
  const result = action === "apply" ? await setAgentModelSettings("agent", op, input) : await resumeAgentModelSettings("agent", op);
  expect(result.status).toBe("pending"); expect(fetch).toHaveBeenCalledTimes(1);
  const options = jest.mocked(fetch).mock.calls[0][1]!;
  expect(JSON.parse(options.body as string)).toEqual(action === "apply" ? { action, operationId: op, llm: input } : { action, operationId: op });
  expect(options.signal!.aborted).toBe(true);
});
it("sends clear as explicit null rather than an omitted or malformed selection", async () => {
  respond({ operationId: op, status: "applied" });
  await setAgentModelSettings("agent", op, null);
  expect(JSON.parse(jest.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({ action: "apply", operationId: op, llm: null });
});
it.each([{}, null, { operationId: randomUUID(), status: "applied" }, { operationId: op, status: "success" },
  { operationId: op, status: "applied", boxPayload: { apiKey: "unexpected-secret" } }])("rejects malformed, wrong-request or plaintext results: %j", async data => {
  respond(data);
  await expect(setAgentModelSettings("agent", op, input)).rejects.toThrow("did not match your change");
  expect(fetch).toHaveBeenCalledTimes(1);
});
it.each([{ llm: null }, { llm: null, pending: null, encrypted_key: "private" }, { llm: null, pending: {} }])("does not assume missing or unsafe summary data means native settings", async data => {
  respond(data); await expect(getAgentModelSettings("agent")).rejects.toThrow("could not be read");
});
it("retains typed server errors without silently retrying", async () => {
  jest.mocked(fetch).mockResolvedValue(Response.json({ success: false, error: "Guest update required.", code: "guest_upgrade_required" }, { status: 409 }));
  await expect(setAgentModelSettings("agent", op, input)).rejects.toMatchObject({ code: "guest_upgrade_required" });
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("turns network loss into uncertainty without reflecting raw exception data", async () => {
  jest.mocked(fetch).mockRejectedValue(new Error("PRIVATE synthetic-fixture-key"));
  await expect(setAgentModelSettings("agent", op, input)).rejects.toThrow("Connection interrupted");
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("propagates the view lifetime cancellation and removes its listener", async () => {
  const scope = new AbortController();
  jest.mocked(fetch).mockImplementation(async (_url, init) => {
    scope.abort(); expect(init!.signal!.aborted).toBe(true); throw new Error("aborted");
  });
  await expect(setAgentModelSettings("agent", op, input, { signal: scope.signal })).rejects.toThrow("Refresh model settings");
  expect(fetch).toHaveBeenCalledTimes(1);
});
it.each(["waiting_for_computer", "ready_to_apply", "setup_requested", "needs_attention"])("reads strict launch metadata in %s", async state => {
  respond({ llm: null, pending: null, launch: { ...launch, state } });
  expect((await getAgentModelSettings("agent")).launch).toEqual({ ...launch, state });
  expect(fetch).toHaveBeenCalledTimes(1);
});
it.each([
  { ...launch, state: "completed" }, { ...launch, requestId: "bad" },
  { ...launch, requested: { ...launch.requested, apiKey: "private" } },
  { ...launch, requested: { ...launch.requested, mode: "managed" } },
  { ...launch, encrypted_key: "private" },
])("rejects unsafe or ambiguous launch metadata", async value => {
  respond({ llm: null, pending: null, launch: value });
  await expect(getAgentModelSettings("agent")).rejects.toThrow("could not be read");
});
it.each([true, false])("continues the same launch once with automatic=%s and no secret", async automatic => {
  respond({ requestId, operationId: op, status: "waiting", reason: "resume_required" }, 202);
  expect((await continueAgentLaunchModel("agent", requestId, op, automatic)).status).toBe("waiting");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(jest.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({ action: "continue_launch", requestId, automatic });
});
it.each([
  { requestId: randomUUID(), operationId: op, status: "applied" },
  { requestId, operationId: randomUUID(), status: "applied" },
  { requestId, operationId: op, status: "applied", apiKey: "private" },
])("does not accept a continuation response for another request or operation", async value => {
  respond(value); await expect(continueAgentLaunchModel("agent", requestId, op, false)).rejects.toThrow("did not match this launch");
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("cancels only the identified launch choice", async () => {
  respond({ requestId, status: "cancelled" });
  await expect(cancelAgentLaunchModel("agent", requestId)).resolves.toEqual({ requestId, status: "cancelled" });
  expect(JSON.parse(jest.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({ action: "cancel_launch", requestId });
});
it("does not accept cancellation of a different launch", async () => {
  respond({ requestId: randomUUID(), status: "cancelled" });
  await expect(cancelAgentLaunchModel("agent", requestId)).rejects.toThrow("did not match this launch");
});
it("coalesces concurrent automatic continue_launch calls into one network request", async () => {
  let resolveFetch!: (res: unknown) => void;
  global.fetch = jest.fn().mockImplementation(
    () => new Promise((resolve) => { resolveFetch = resolve; }),
  );
  const first = continueAgentLaunchModel("agent", requestId, op, true);
  const second = continueAgentLaunchModel("agent", requestId, op, true);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  resolveFetch({
    ok: true,
    status: 200,
    json: async () => ({ success: true, data: { requestId, operationId: op, status: "applied" } }),
  });
  await expect(Promise.all([first, second])).resolves.toEqual([
    { requestId, operationId: op, status: "applied" },
    { requestId, operationId: op, status: "applied" },
  ]);
  expect(global.fetch).toHaveBeenCalledTimes(1);
});
it("short-circuits pre-aborted automatic continue_launch without sending a POST", async () => {
  global.fetch = jest.fn();
  const controller = new AbortController();
  controller.abort();
  await expect(
    continueAgentLaunchModel("agent", requestId, op, true, { signal: controller.signal }),
  ).rejects.toThrow("Connection interrupted");
  expect(global.fetch).not.toHaveBeenCalled();
});
it("keeps coalesced automatic continue_launch alive while another waiter remains, and aborts only when all waiters abort", async () => {
  let resolveFetch!: (res: unknown) => void;
  let observedSignal: AbortSignal | undefined;
  global.fetch = jest.fn().mockImplementation((_url, init) => {
    observedSignal = init?.signal as AbortSignal | undefined;
    return new Promise((resolve) => { resolveFetch = resolve; });
  });
  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = continueAgentLaunchModel("agent", requestId, op, true, { signal: c1.signal });
  const p2 = continueAgentLaunchModel("agent", requestId, op, true, { signal: c2.signal });

  c1.abort();
  await expect(p1).rejects.toThrow("Connection interrupted");
  expect(observedSignal?.aborted).toBe(false);

  resolveFetch({
    ok: true,
    status: 200,
    json: async () => ({ success: true, data: { requestId, operationId: op, status: "applied" } }),
  });
  await expect(p2).resolves.toEqual({ requestId, operationId: op, status: "applied" });

  // Now verify aborting the sole waiter aborts the underlying fetch cleanly.
  const sole = new AbortController();
  let soleSignal: AbortSignal | undefined;
  global.fetch = jest.fn().mockImplementation((_url, init) => {
    soleSignal = init?.signal as AbortSignal | undefined;
    return new Promise((_resolve, reject) => {
      soleSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  });
  const p3 = continueAgentLaunchModel("agent", requestId, op, true, { signal: sole.signal });
  sole.abort();
  await expect(p3).rejects.toThrow("Connection interrupted");
  expect(soleSignal?.aborted).toBe(true);
});
it("dispatches AGENT_MODEL_SETTINGS_CHANGED_EVENT on post-claim server errors as well as successes", async () => {
  const dispatched: string[] = [];
  const fakeWindow = { dispatchEvent: (event: { type: string; detail?: { agentId?: string } }) => {
    if (event.type === AGENT_MODEL_SETTINGS_CHANGED_EVENT && event.detail?.agentId) {
      dispatched.push(event.detail.agentId);
    }
    return true;
  } };
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalCustomEvent = (globalThis as { CustomEvent?: unknown }).CustomEvent;
  (globalThis as { window?: unknown }).window = fakeWindow;
  (globalThis as { CustomEvent?: unknown }).CustomEvent = class FakeCustomEvent {
    constructor(readonly type: string, init?: { detail?: unknown }) { this.detail = init?.detail; }
    readonly detail?: unknown;
  };
  try {
    jest.mocked(fetch).mockResolvedValueOnce(
      Response.json({ success: false, error: "Guest unavailable.", code: "guest_unavailable" }, { status: 503 }),
    );
    await expect(continueAgentLaunchModel("agent-err", requestId, op, false)).rejects.toMatchObject({ code: "guest_unavailable" });
    expect(dispatched).toEqual(["agent-err"]);
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
    (globalThis as { CustomEvent?: unknown }).CustomEvent = originalCustomEvent;
  }
});
