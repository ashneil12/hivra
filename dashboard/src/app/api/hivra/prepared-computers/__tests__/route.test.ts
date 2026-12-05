/** @jest-environment node */

import { NextRequest } from "next/server";

const claimMock = jest.fn();

let mockOperator = true;
jest.mock("@clerk/nextjs/server", () => ({ auth: async () => ({ userId: "user_123" }), currentUser: async () => null }));
jest.mock("@/lib/ops-access", () => ({ isOpsAdminUser: () => mockOperator, verifiedPrimaryEmailOf: () => null }));
jest.mock("@/lib/authenticated-rate-limit", () => ({ enforceAuthenticatedRouteRateLimit: () => null }));
jest.mock("@/lib/hivra/prepared-canary-computers", () => ({
  claimPreparedCanaryComputer: (...args: unknown[]) => claimMock(...args),
}));
jest.mock("@/lib/hivra/agent-llm", () => ({ sanitizeHivraAgentRow: (value: unknown) => value }));

import { POST } from "../route";

function request(body: unknown) {
  return new NextRequest("https://canary.example.test/api/hivra/prepared-computers", {
    method: "POST",
    headers: {
      host: "canary.example.test",
      origin: "https://canary.example.test",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  claimMock.mockReset();
  mockOperator = true;
});

it("rejects new Windows prepared-computer claims before lifecycle code", async () => {
  const response = await POST(request({ profile: "windows", name: "WINDOWS" }));
  expect(response.status).toBe(400);
  expect(claimMock).not.toHaveBeenCalled();
});

it("claims or resumes an Omarchy prepared computer and returns 202 while provisioning", async () => {
  mockOperator = false;
  claimMock.mockResolvedValue({ id: "agent_123", name: "OMARCHY", status: "provisioning" });
  const response = await POST(request({ profile: "omarchy", name: "OMARCHY" }));
  expect(response.status).toBe(202);
  expect(claimMock).toHaveBeenCalledWith({
    userId: "user_123",
    profile: "omarchy",
    name: "OMARCHY",
    operator: false,
  });
});

it("returns 200 when resuming an already-running Omarchy claim", async () => {
  claimMock.mockResolvedValue({ id: "agent_123", name: "OMARCHY", status: "running" });
  const response = await POST(request({ profile: "omarchy", name: "OMARCHY" }));
  expect(response.status).toBe(200);
});

it("returns 403 when a paid plan is required or the plan limit is reached", async () => {
  claimMock.mockRejectedValue(new Error("hosted_compute_requires_plan"));
  const freeRes = await POST(request({ profile: "omarchy", name: "OMARCHY" }));
  expect(freeRes.status).toBe(403);
  expect(await freeRes.json()).toMatchObject({ code: "hosted_compute_requires_plan" });

  claimMock.mockRejectedValue(new Error("plan_agent_limit"));
  const limitRes = await POST(request({ profile: "omarchy", name: "OMARCHY" }));
  expect(limitRes.status).toBe(403);
  expect(await limitRes.json()).toMatchObject({ code: "plan_agent_limit" });
});

it("returns 409 when another account holds the prepared slot", async () => {
  claimMock.mockRejectedValue(new Error("prepared_slot_claimed"));
  const response = await POST(request({ profile: "omarchy", name: "OMARCHY" }));
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "prepared_slot_claimed" });
});

it("returns 503 when clean-snapshot reset cannot be verified", async () => {
  claimMock.mockRejectedValue(new Error("prepared_guest_reset_unverified"));
  const response = await POST(request({ profile: "omarchy", name: "OMARCHY" }));
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: "prepared_guest_reset_unverified" });
});

it("returns a definite refusal when the prepared profile is unavailable", async () => {
  claimMock.mockRejectedValue(new Error("prepared_profile_unavailable"));
  const response = await POST(request({ profile: "omarchy", name: "OMARCHY" }));
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: "prepared_profile_unavailable" });
});

it("never echoes an internal claim error message to the client", async () => {
  claimMock.mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:8006 proxmox_host=internal-node-7"));
  const response = await POST(request({ profile: "omarchy", name: "OMARCHY" }));
  const text = await response.text();
  expect(response.status).toBe(503);
  expect(text).toContain("prepared_guest_unavailable");
  expect(text).not.toContain("ECONNREFUSED");
  expect(text).not.toContain("internal-node-7");
});
