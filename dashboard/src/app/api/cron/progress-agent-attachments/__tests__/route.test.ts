/** @jest-environment node */
import { NextRequest } from "next/server";

// The minute attach worker (design 5.5): bearer only, Canary only, oldest
// first, at most five steps a pass.

jest.mock("@/lib/agent-computers/attachment-lifecycle-store", () => ({ createAttachmentLifecycleStore: jest.fn() }));
jest.mock("@/lib/agent-computers/attachment-worker", () => ({ progressAttachmentWork: jest.fn() }));
jest.mock("@/lib/logger", () => ({ log: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));

import { createAttachmentLifecycleStore } from "@/lib/agent-computers/attachment-lifecycle-store";
import { progressAttachmentWork } from "@/lib/agent-computers/attachment-worker";
import { log } from "@/lib/logger";
import { GET } from "../route";

const listWork = jest.fn();
const SECRET = "cron-secret-for-tests";
const get = (bearer = SECRET) => GET(new NextRequest("https://canary.hermesos.cloud/api/cron/progress-agent-attachments",
  { headers: { authorization: `Bearer ${bearer}` } }));

beforeEach(() => {
  jest.resetAllMocks();
  process.env.CRON_SECRET = SECRET;
  jest.mocked(createAttachmentLifecycleStore).mockReturnValue({ listWork } as unknown as ReturnType<typeof createAttachmentLifecycleStore>);
});
afterAll(() => { delete process.env.CRON_SECRET; });

it("refuses to run without its secret, or with the wrong bearer", async () => {
  delete process.env.CRON_SECRET;
  expect((await get()).status).toBe(500);
  process.env.CRON_SECRET = SECRET;
  expect((await get("wrong")).status).toBe(401);
  expect(listWork).not.toHaveBeenCalled();
});

it("progresses at most five open steps in the order the database gives, and logs held ones", async () => {
  const work = [1, 2].map((n) => ({ kind: "attach", ownerId: "owner", id: `${n}`.repeat(8) + "-1111-4111-8111-111111111111" }));
  listWork.mockResolvedValue(work);
  jest.mocked(progressAttachmentWork)
    .mockResolvedValueOnce({ kind: "attach", id: work[0].id, state: "advanced", step: "staged" } as never)
    .mockResolvedValueOnce({ kind: "attach", id: work[1].id, state: "held", reason: "computer_not_running" } as never);
  const body = (await (await get()).json()).data;
  expect(listWork).toHaveBeenCalledWith(5);
  expect(jest.mocked(progressAttachmentWork).mock.calls.map(([item]) => item)).toEqual(work);
  expect(body).toMatchObject({ enabled: true, open: 2 });
  expect(log.warn).toHaveBeenCalledWith("attached agent steps held", expect.objectContaining({
    held: [{ kind: "attach", id: work[1].id, reason: "computer_not_running" }] }));
});

it("answers 503 when it cannot read its work", async () => {
  listWork.mockRejectedValue(new Error("down"));
  expect((await get()).status).toBe(503);
});

it("gives every item the pass's one deadline, inside the function's own limit", async () => {
  const before = Date.now();
  const work = [1, 2].map((n) => ({ kind: "attach", ownerId: "owner", id: `${n}`.repeat(8) + "-1111-4111-8111-111111111111" }));
  jest.mocked(progressAttachmentWork).mockResolvedValue({ kind: "attach", id: "a", state: "progressing" });
  listWork.mockResolvedValue(work);
  await get();
  for (const [, overrides] of jest.mocked(progressAttachmentWork).mock.calls) {
    const { deadline } = overrides as { deadline: number };
    expect(deadline).toBeGreaterThanOrEqual(before + 780_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 780_000);
  }
  expect(jest.mocked(progressAttachmentWork)).toHaveBeenCalledTimes(work.length);
});

it("runs distinct owners in parallel, caps per-owner concurrency at 2, preserves order, and isolates throwing items", async () => {
  const mkId = (n: number) => `${n}`.repeat(8) + "-1111-4111-8111-111111111111";
  const work = [
    { kind: "attach" as const, ownerId: "owner-a", id: mkId(1) },
    { kind: "attach" as const, ownerId: "owner-a", id: mkId(2) },
    { kind: "attach" as const, ownerId: "owner-a", id: mkId(3) },
    { kind: "attach" as const, ownerId: "owner-b", id: mkId(4) },
    { kind: "attach" as const, ownerId: "owner-c", id: mkId(5) },
  ];
  listWork.mockResolvedValue(work);

  const activeByOwner = new Map<string, number>();
  const peakByOwner = new Map<string, number>();
  let activeGlobal = 0;
  let peakGlobal = 0;

  jest.mocked(progressAttachmentWork).mockImplementation(async (item) => {
    activeGlobal += 1;
    peakGlobal = Math.max(peakGlobal, activeGlobal);
    const cur = (activeByOwner.get(item.ownerId) ?? 0) + 1;
    activeByOwner.set(item.ownerId, cur);
    peakByOwner.set(item.ownerId, Math.max(peakByOwner.get(item.ownerId) ?? 0, cur));
    await new Promise((r) => setTimeout(r, 20));
    activeByOwner.set(item.ownerId, (activeByOwner.get(item.ownerId) ?? 1) - 1);
    activeGlobal -= 1;
    if (item.id === work[1].id) {
      throw new Error("simulated worker throw");
    }
    return { kind: item.kind, id: item.id, state: "progressing" };
  });

  const res = await get();
  const body = (await res.json()).data;

  expect(res.status).toBe(200);
  expect(peakGlobal).toBeGreaterThanOrEqual(3);
  expect(peakByOwner.get("owner-a")).toBeLessThanOrEqual(2);
  expect(body.results.map((r: { id: string }) => r.id)).toEqual(work.map((w) => w.id));
  expect(body.results[1]).toEqual({ kind: "attach", id: work[1].id, state: "held", reason: "worker_error" });
  expect(log.error).toHaveBeenCalledTimes(1);
  expect(log.warn).toHaveBeenCalledWith("attached agent steps held", expect.objectContaining({
    held: [{ kind: "attach", id: work[1].id, reason: "worker_error" }],
  }));
});
