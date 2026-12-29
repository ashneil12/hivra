/** @jest-environment node */
// Provider launch seeds and the Computer Contract run after the agent page's
// response (ATT-05). An attempt is claimed first, so page loads never overlap
// and a seed that keeps failing waits before it is tried again.

type Row = Record<string, unknown>;
type Update = { patch: Row; filters: Array<[string, string, unknown]> };

let agentRow: Row;
let claimAvailable: boolean;
let claimError: { code: string } | null;
let stampError: { code: string } | null;
const updates: Update[] = [];

function builder() {
  let patch: Row | null = null;
  const filters: Array<[string, string, unknown]> = [];
  const chain = {
    update(next: Row) { patch = next; return chain; },
    eq(column: string, value: unknown) { filters.push(["eq", column, value]); return chain; },
    is(column: string, value: unknown) { filters.push(["is", column, value]); return chain; },
    lt(column: string, value: unknown) { filters.push(["lt", column, value]); return chain; },
    or(value: string) { filters.push(["or", "", value]); return chain; },
    select() { return chain; },
    async maybeSingle() {
      if (!patch) return { data: agentRow, error: null };
      updates.push({ patch, filters: [...filters] });
      if ("provider_seed_attempted_at" in patch) {
        if (claimError) return { data: null, error: claimError };
        if (!claimAvailable) return { data: null, error: null };
        const isNullBranch = filters.some(([op, col, val]) => op === "is" && col === "provider_seed_attempted_at" && val === null);
        const ltBranch = filters.find(([op, col]) => op === "lt" && col === "provider_seed_attempted_at");
        if (isNullBranch && agentRow.provider_seed_attempted_at !== null) {
          return { data: null, error: null };
        }
        if (ltBranch && (agentRow.provider_seed_attempted_at === null || String(agentRow.provider_seed_attempted_at) >= String(ltBranch[2]))) {
          return { data: null, error: null };
        }
        claimAvailable = false;
        return { data: { id: agentRow.id }, error: null };
      }
      if (stampError) return { data: null, error: stampError };
      agentRow = { ...agentRow, ...patch };
      return { data: agentRow, error: null };
    },
  };
  return chain;
}

jest.mock("@/lib/supabase", () => ({ supabaseAdmin: { from: () => builder() } }));
const mockWarn = jest.fn();
jest.mock("@/lib/logger", () => ({ log: { warn: (...args: unknown[]) => mockWarn(...args), error: jest.fn(), info: jest.fn() } }));
const mockEvent = jest.fn();
jest.mock("../agent-events", () => ({ logHivraAgentEvent: (...args: unknown[]) => mockEvent(...args) }));
jest.mock("../computer-contract-delivery", () => ({ advanceProviderComputerContract: jest.fn() }));
jest.mock("../provider-agent-seed", () => ({
  ...jest.requireActual("../provider-agent-seed"),
  seedProviderAgent: jest.fn(),
}));
jest.mock("@/lib/account-memory", () => ({ getAccountMemory: jest.fn(async () => "") }));

import {
  advanceProviderAgentUpkeep,
  providerAgentUpkeepApplies,
  providerSeedRetryWaitMs,
  PROVIDER_SEED_RETRY_MS,
  PROVIDER_SEED_SETTLED_RETRY_MS,
} from "../provider-agent-upkeep";

const USER = "user_1";
const NOW = Date.parse("2026-09-24T12:00:00.000Z");
const now = () => new Date(NOW);
const seed = jest.fn();
const contract = jest.fn();

function baseRow(): Row {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", user_id: USER, type: "codex", name: "Researcher", status: "running",
    desired_state: "running", operation_id: null, operation_kind: null, computer_substrate: "provider-vm",
    deployment_mode: "self-managed", ip: "203.0.113.10", cpu: 2, ram: 4, template_skills: [],
    bootstrapped_at: null, bankr_skills_seeded_at: null, template_skills_seeded_at: null,
    provider_install_stopped_at: "2026-09-20T08:00:00.000Z", provider_seed_attempted_at: null,
  };
}
const run = (row: Row = agentRow, deadline = NOW + 110_000) =>
  advanceProviderAgentUpkeep(USER, row, { deadline, now, seed, contract });

beforeEach(() => {
  agentRow = baseRow();
  claimAvailable = true;
  claimError = null;
  stampError = null;
  updates.length = 0;
  for (const mock of [mockWarn, mockEvent, seed, contract]) mock.mockReset();
  seed.mockResolvedValue({ attempted: ["bootstrap", "bankr-skills"], confirmed: ["bootstrap"] });
  contract.mockResolvedValue({ kind: "tracked" });
});

it("claims the attempt via two-branch CAS (null first, no .or()), stamps only what the computer confirmed, then keeps the contract current", async () => {
  await run();
  const [claim, stamp] = updates;
  expect(claim.patch).toEqual({ provider_seed_attempted_at: new Date(NOW).toISOString() });
  expect(claim.filters).toEqual(expect.arrayContaining([
    ["eq", "id", agentRow.id], ["eq", "user_id", USER], ["eq", "status", "running"], ["is", "operation_id", null],
    ["is", "provider_seed_attempted_at", null],
  ]));
  expect(claim.filters.some(([op]) => op === "or")).toBe(false);
  expect(seed).toHaveBeenCalledWith(USER, expect.objectContaining({ id: agentRow.id }));
  expect(stamp).toEqual({ patch: { bootstrapped_at: new Date(NOW).toISOString() }, filters: expect.arrayContaining([["is", "bootstrapped_at", null]]) });
  expect(updates).toHaveLength(2);
  expect(mockEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "bootstrapped", agentId: agentRow.id }));
  expect(mockWarn).toHaveBeenCalledWith("provider agent seed not confirmed; retrying later", expect.objectContaining({ detail: { unconfirmed: ["bankr-skills"] } }));
  expect(contract).toHaveBeenCalledWith(USER, expect.objectContaining({ bootstrapped_at: expect.any(String) }), "auto",
    expect.objectContaining({ deadline: NOW + 110_000 }));
});

it("falls back to the stale cutoff branch when provider_seed_attempted_at is non-null and expired", async () => {
  const staleAt = new Date(NOW - PROVIDER_SEED_SETTLED_RETRY_MS - 60_000).toISOString();
  agentRow = { ...baseRow(), provider_seed_attempted_at: staleAt };
  await run();
  expect(updates).toHaveLength(3);
  expect(updates[0].filters).toContainEqual(["is", "provider_seed_attempted_at", null]);
  expect(updates[1].filters).toContainEqual([
    "lt",
    "provider_seed_attempted_at",
    new Date(NOW - PROVIDER_SEED_SETTLED_RETRY_MS).toISOString(),
  ]);
  expect(updates[1].filters.some(([op]) => op === "or")).toBe(false);
  expect(seed).toHaveBeenCalledTimes(1);
});

it("makes no connection, and holds the contract, while another page load may be sending the bootstrap", async () => {
  claimAvailable = false;
  await run();
  expect(seed).not.toHaveBeenCalled();
  // The bootstrap rewrites system-prompt.md; a contract written meanwhile could be lost.
  expect(contract).not.toHaveBeenCalled();
});

it("keeps the contract current while only seeds that don't touch system-prompt.md are due", async () => {
  claimAvailable = false;
  await run({ ...agentRow, bootstrapped_at: "2026-09-24T11:00:00.000Z" });
  expect(seed).not.toHaveBeenCalled();
  expect(contract).toHaveBeenCalledTimes(1);
});

it("logs no seed activity when the stamp fails, so the next page load sends the seed again", async () => {
  stampError = { code: "08006" };
  await run();
  expect(seed).toHaveBeenCalledTimes(1);
  expect(mockEvent).not.toHaveBeenCalled();
  expect(mockWarn).toHaveBeenCalledWith("provider agent seed stamp could not be saved; retrying later",
    expect.objectContaining({ code: "08006", failureType: "provider_agent_seed_stamp_failed" }));
  expect(agentRow.bootstrapped_at).toBeNull();
});

it("sends nothing when the attempt can't be claimed, for example before the column is deployed", async () => {
  claimError = { code: "PGRST204" };
  await run();
  expect(seed).not.toHaveBeenCalled();
  expect(mockWarn).toHaveBeenCalledWith("provider agent seed attempt could not be claimed", expect.objectContaining({ code: "PGRST204" }));
});

it("leaves the seeds for the next page load when the request has no room for a connection", async () => {
  await run(agentRow, NOW + 30_000);
  expect(updates).toHaveLength(0);
  expect(seed).not.toHaveBeenCalled();
  // The bootstrap is still due, so the contract waits for it too.
  expect(contract).not.toHaveBeenCalled();
  await run({ ...agentRow, bootstrapped_at: "2026-09-24T11:00:00.000Z" }, NOW + 30_000);
  expect(contract).toHaveBeenCalledWith(USER, expect.anything(), "auto", expect.objectContaining({ deadline: NOW + 30_000 }));
});

it("still keeps the contract current when a seed after the bootstrap throws", async () => {
  seed.mockRejectedValueOnce(new Error("provider unreachable"));
  await run({ ...agentRow, bootstrapped_at: "2026-09-24T11:00:00.000Z" });
  expect(mockWarn).toHaveBeenCalledWith("provider agent seed step skipped", expect.objectContaining({ errorMessage: "provider unreachable" }));
  expect(contract).toHaveBeenCalledTimes(1);
});

it("only keeps the contract current once every seed is stamped", async () => {
  await run({ ...agentRow, bootstrapped_at: "x", bankr_skills_seeded_at: "x" });
  expect(updates).toHaveLength(0);
  expect(seed).not.toHaveBeenCalled();
  expect(contract).toHaveBeenCalledTimes(1);
});

it.each([
  ["a computer that isn't running", { status: "stopped" }],
  ["a lifecycle operation in flight", { status: "provisioning", operation_id: "op", operation_kind: "restart" }],
  ["a dashboard runtime with its own instructions", { type: "openclaw" }],
  ["a Hivra Cloud agent", { computer_substrate: "proxmox-kvm", deployment_mode: "hivra-managed" }],
])("leaves %s alone", async (_label, patch) => {
  const row = { ...baseRow(), ...patch };
  expect(providerAgentUpkeepApplies(row)).toBe(false);
  await run(row);
  expect(updates).toHaveLength(0);
  expect(seed).not.toHaveBeenCalled();
  expect(contract).not.toHaveBeenCalled();
});

it("retries after a minute while the computer is new, then at most every 15 minutes", () => {
  const at = new Date("2026-09-24T12:00:00.000Z");
  expect(providerSeedRetryWaitMs({ provider_install_stopped_at: "2026-09-24T11:50:00.000Z" }, at)).toBe(PROVIDER_SEED_RETRY_MS);
  expect(providerSeedRetryWaitMs({ provider_install_stopped_at: "2026-09-24T11:00:00.000Z" }, at)).toBe(PROVIDER_SEED_SETTLED_RETRY_MS);
  expect(providerSeedRetryWaitMs({ provider_install_stopped_at: null }, at)).toBe(PROVIDER_SEED_SETTLED_RETRY_MS);
});
