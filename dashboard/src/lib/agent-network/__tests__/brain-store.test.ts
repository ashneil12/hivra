import type { SupabaseClient } from "@supabase/supabase-js";

import {
  SHARED_MEMORY_CONSENT_VERSION,
  grantPersonalAgentOrgWrite,
  optInPersonalSharedMemory,
  optOutPersonalSharedMemory,
} from "../brain-consent";
import {
  claimBrainHandoff,
  consumeBrainNonce,
  eraseAllBrainPages,
  forgetBrainPage,
  getBrainBrief,
  getBrainPage,
  getBrainPageById,
  getBrainPageRevisions,
  getOrgBrainConfig,
  issueBrainNonce,
  listBrainPages,
  listExternalBrainClients,
  mapBrainEnrollmentRow,
  mapBrainExternalClientRow,
  mapBrainPageRevisionRow,
  mapBrainPageRow,
  mapBrainSearchHitRow,
  mapOrgBrainConfigRow,
  putBrainPage,
  recordBrainEnrollment,
  registerExternalBrainClient,
  restoreBrainPageRevision,
  searchBrainPages,
  setOrgBrainBackend,
} from "../brain-store";
import { AgentNetworkError } from "../store";
import { ALICE, ORG } from "./fixtures";

jest.mock("@/lib/logger", () => ({ log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const PAGE_ID = "00000000-0000-4000-8000-000000000501";
const REV_ID = "00000000-0000-4000-8000-000000000502";
const NOW = "2026-12-01T01:00:00.000Z";

function rpcDb(result: { data?: unknown; error?: { code?: string; message?: string } | null }) {
  const rpc = jest.fn(async () => ({ data: result.data ?? null, error: result.error ?? null }));
  return { db: { rpc } as unknown as SupabaseClient, rpc };
}

function tableDb(result: { data?: unknown; error?: { code?: string; message?: string } | null }) {
  const calls: Array<[string, unknown?]> = [];
  const chain: Record<string, unknown> = {};
  const final = { data: result.data ?? null, error: result.error ?? null };
  for (const method of ["select", "eq", "order", "limit", "maybeSingle"]) {
    chain[method] = (...args: unknown[]) => {
      calls.push([method, args.length === 1 ? args[0] : args]);
      return chain;
    };
  }
  (chain as { then: unknown }).then = (resolve: (value: unknown) => void) => resolve(final);
  return { db: { from: jest.fn(() => chain) } as unknown as SupabaseClient, calls };
}

const SAMPLE_PAGE_ROW = {
  id: PAGE_ID,
  org_id: ORG,
  source: "org",
  slug: "prefs/editor",
  title: "Editor Preferences",
  page_type: "preference",
  tags: ["ide", "tooling"],
  body_md: "Prefer Neovim.",
  pinned: true,
  status: "active" as const,
  revision: "2",
  created_by_principal_id: ALICE,
  created_by_user_id: "user_1",
  updated_by_principal_id: ALICE,
  updated_by_user_id: "user_1",
  created_at: NOW,
  updated_at: NOW,
};

describe("brain-store mappers", () => {
  it("maps org brain config rows", () => {
    expect(
      mapOrgBrainConfigRow({
        org_id: ORG,
        backend: "hivra_pg",
        migration_state: "idle",
        shared_memory_opted_in_at: NOW,
        shared_memory_consent_version: SHARED_MEMORY_CONSENT_VERSION,
        shared_memory_opted_out_at: null,
        auto_join_personal_default: true,
        gbrain_endpoint: null,
        gbrain_instance_id: null,
        gbrain_pool_profile: null,
        max_pages: "2000",
        updated_at: NOW,
      })
    ).toEqual({
      orgId: ORG,
      backend: "hivra_pg",
      migrationState: "idle",
      sharedMemoryOptedInAt: NOW,
      sharedMemoryConsentVersion: SHARED_MEMORY_CONSENT_VERSION,
      sharedMemoryOptedOutAt: null,
      autoJoinPersonalDefault: true,
      gbrainEndpoint: null,
      gbrainInstanceId: null,
      gbrainPoolProfile: {},
      maxPages: 2000,
      summarizer: {
        provider: "local_cli",
        model: "auto",
        baseUrl: null,
        hasApiKey: false,
        updatedAt: null,
      },
      embedding: {
        provider: "local",
        model: null,
        baseUrl: null,
        hasApiKey: false,
        updatedAt: null,
      },
      updatedAt: NOW,
    });
  });

  it("maps page, revision, search hit, and enrollment rows", () => {
    const page = mapBrainPageRow(SAMPLE_PAGE_ROW);
    expect(page.revision).toBe(2);
    expect(page.tags).toEqual(["ide", "tooling"]);

    const rev = mapBrainPageRevisionRow({
      ...SAMPLE_PAGE_ROW,
      id: REV_ID,
      page_id: PAGE_ID,
      change_reason: "updated",
      actor_principal_id: ALICE,
      actor_user_id: "user_1",
    });
    expect(rev).toMatchObject({ id: REV_ID, pageId: PAGE_ID, revision: 2, changeReason: "updated" });

    const hit = mapBrainSearchHitRow({
      id: PAGE_ID,
      source: "org",
      slug: "prefs/editor",
      title: "Editor Preferences",
      page_type: "preference",
      tags: null,
      body_md: "Prefer Neovim.",
      pinned: true,
      revision: "2",
      updated_by_principal_id: ALICE,
      updated_by_user_id: "user_1",
      updated_at: NOW,
      rank: "0.85",
    });
    expect(hit.tags).toEqual([]);
    expect(hit.rank).toBeCloseTo(0.85);

    const enr = mapBrainEnrollmentRow({
      agent_identity_id: ALICE,
      org_id: ORG,
      user_id: "user_1",
      principal_id: ALICE,
      opted_out: false,
      status: "enrolled",
      link_seeded_at: NOW,
      updated_at: NOW,
    });
    expect(enr).toMatchObject({ agentIdentityId: ALICE, status: "enrolled", linkSeededAt: NOW });
  });
});

describe("brain-store RPCs and table reads", () => {
  it("puts, gets, searches, briefs, lists, forgets, restores, and erases pages", async () => {
    const putMock = rpcDb({ data: SAMPLE_PAGE_ROW });
    const put = await putBrainPage(putMock.db, {
      orgId: ORG,
      source: "org",
      slug: "prefs/editor",
      title: "Editor Preferences",
      bodyMd: "Prefer Neovim.",
      tags: ["ide"],
      pinned: true,
      mode: "append",
      actorPrincipalId: ALICE,
    });
    expect(put.id).toBe(PAGE_ID);
    expect(putMock.rpc).toHaveBeenCalledWith(
      "hivra_brain_put_page",
      expect.objectContaining({ p_org_id: ORG, p_mode: "append", p_pinned: true })
    );

    // getBrainPage returns null when composite row has null id
    expect(await getBrainPage(rpcDb({ data: { id: null } }).db, { orgId: ORG, source: "org", slug: "missing" })).toBeNull();
    expect((await getBrainPage(rpcDb({ data: SAMPLE_PAGE_ROW }).db, { orgId: ORG, source: "org", slug: "prefs/editor" }))?.id).toBe(PAGE_ID);

    const searchMock = rpcDb({
      data: [{ ...SAMPLE_PAGE_ROW, rank: "0.75" }],
    });
    const hits = await searchBrainPages(searchMock.db, { orgId: ORG, sources: ["org"], query: "Neovim", limit: 5 });
    expect(hits).toHaveLength(1);
    expect(hits[0].rank).toBe(0.75);

    const brief = await getBrainBrief(
      rpcDb({
        data: {
          pinned: [SAMPLE_PAGE_ROW],
          handoffs: [
            {
              ...SAMPLE_PAGE_ROW,
              slug: "workflows/check",
              page_type: "handoff",
              metadata: { workflowStatus: "open", assignedTo: "worker-1" },
              actor_label: "Planner",
            },
          ],
          apps: [
            {
              ...SAMPLE_PAGE_ROW,
              slug: "apps/github",
              page_type: "app_context",
            },
          ],
          recent: [],
        },
      }).db,
      {
        orgId: ORG,
        sources: ["org"],
      }
    );
    expect(brief.pinned).toHaveLength(1);
    expect(brief.handoffs).toHaveLength(1);
    expect(brief.handoffs?.[0].metadata).toEqual({ workflowStatus: "open", assignedTo: "worker-1" });
    expect(brief.handoffs?.[0].actorLabel).toBe("Planner");
    expect(brief.apps).toHaveLength(1);
    expect(brief.recent).toHaveLength(0);

    const listed = await listBrainPages(rpcDb({ data: [SAMPLE_PAGE_ROW] }).db, {
      orgId: ORG,
      sources: ["org"],
      tag: "ide",
      pinnedOnly: true,
    });
    expect(listed).toHaveLength(1);

    const forgotten = await forgetBrainPage(rpcDb({ data: { ...SAMPLE_PAGE_ROW, status: "archived" } }).db, {
      orgId: ORG,
      source: "org",
      slug: "prefs/editor",
      reason: "stale",
    });
    expect(forgotten.status).toBe("archived");

    const restored = await restoreBrainPageRevision(rpcDb({ data: { ...SAMPLE_PAGE_ROW, revision: 4 } }).db, {
      orgId: ORG,
      pageId: PAGE_ID,
      targetRevision: 1,
      actorUserId: "user_1",
    });
    expect(restored.revision).toBe(4);

    expect(await eraseAllBrainPages(rpcDb({ data: "3" }).db, { orgId: ORG, actorUserId: "user_1" })).toBe(3);
  });

  it("supports expectedRevision/metadata/actorLabel in putBrainPage, claimBrainHandoff, and external client RPCs", async () => {
    const putMock = rpcDb({
      data: {
        ...SAMPLE_PAGE_ROW,
        metadata: { workflowStatus: "open" },
        actor_label: "Planner",
      },
    });
    const page = await putBrainPage(putMock.db, {
      orgId: ORG,
      source: "org",
      slug: "workflows/task-1",
      title: "Task 1",
      bodyMd: "Run checks.",
      pageType: "handoff",
      expectedRevision: 0,
      metadata: { workflowStatus: "open" },
      actorLabel: "Planner",
    });
    expect(page.metadata).toEqual({ workflowStatus: "open" });
    expect(page.actorLabel).toBe("Planner");
    expect(putMock.rpc).toHaveBeenCalledWith(
      "hivra_brain_put_page",
      expect.objectContaining({
        p_expected_revision: 0,
        p_metadata: { workflowStatus: "open" },
        p_actor_label: "Planner",
      })
    );

    const claimMock = rpcDb({
      data: {
        ...SAMPLE_PAGE_ROW,
        slug: "workflows/task-1",
        revision: 2,
        metadata: { workflowStatus: "in_progress", claimedByLabel: "Worker A" },
        actor_label: "Worker A",
      },
    });
    const claimed = await claimBrainHandoff(claimMock.db, {
      orgId: ORG,
      source: "org",
      slug: "workflows/task-1",
      expectedRevision: 1,
      status: "in_progress",
      note: "Starting work",
      actorPrincipalId: ALICE,
      actorLabel: "Worker A",
    });
    expect(claimed.revision).toBe(2);
    expect(claimed.metadata).toEqual({ workflowStatus: "in_progress", claimedByLabel: "Worker A" });
    expect(claimMock.rpc).toHaveBeenCalledWith("hivra_brain_claim_handoff", {
      p_org_id: ORG,
      p_source: "org",
      p_slug: "workflows/task-1",
      p_expected_revision: 1,
      p_status: "in_progress",
      p_note: "Starting work",
      p_actor_principal_id: ALICE,
      p_actor_user_id: null,
      p_actor_label: "Worker A",
    });

    const regMock = rpcDb({
      data: [
        {
          client_id: PAGE_ID,
          principal_id: ALICE,
          nonce: "b".repeat(64),
          expires_at: NOW,
        },
      ],
    });
    const registered = await registerExternalBrainClient(regMock.db, {
      orgId: ORG,
      ownerUserId: "user_1",
      label: "Cursor IDE",
      clientKind: "cursor",
    });
    expect(registered).toEqual({
      clientId: PAGE_ID,
      principalId: ALICE,
      nonce: "b".repeat(64),
      expiresAt: NOW,
    });

    const listClients = await listExternalBrainClients(
      tableDb({
        data: [
          {
            id: PAGE_ID,
            org_id: ORG,
            principal_id: ALICE,
            user_id: "user_1",
            label: "Cursor IDE",
            client_kind: "cursor",
            created_at: NOW,
          },
        ],
      }).db,
      { orgId: ORG, userId: "user_1" }
    );
    expect(listClients).toEqual([
      mapBrainExternalClientRow({
        id: PAGE_ID,
        org_id: ORG,
        principal_id: ALICE,
        user_id: "user_1",
        label: "Cursor IDE",
        client_kind: "cursor",
        created_at: NOW,
      }),
    ]);
  });

  it("handles nonces, backend config, enrollments, and table queries", async () => {
    const issued = await issueBrainNonce(
      rpcDb({ data: [{ nonce: "a".repeat(64), expires_at: NOW }] }).db,
      { orgId: ORG, principalId: ALICE, purpose: "join" }
    );
    expect(issued).toEqual({ nonce: "a".repeat(64), expiresAt: NOW });

    expect(
      await consumeBrainNonce(rpcDb({ data: true }).db, {
        orgId: ORG,
        principalId: ALICE,
        purpose: "join",
        nonce: "a".repeat(64),
      })
    ).toBe(true);

    const cfg = await setOrgBrainBackend(
      rpcDb({
        data: {
          org_id: ORG,
          backend: "gbrain",
          migration_state: "idle",
          shared_memory_opted_in_at: NOW,
          shared_memory_consent_version: SHARED_MEMORY_CONSENT_VERSION,
          shared_memory_opted_out_at: null,
          auto_join_personal_default: true,
          gbrain_endpoint: "https://gbrain.local",
          gbrain_instance_id: PAGE_ID,
          gbrain_pool_profile: { reservedCpu: 0.25 },
          max_pages: 2000,
          updated_at: NOW,
        },
      }).db,
      { orgId: ORG, backend: "gbrain", migrationState: "idle", gbrainEndpoint: "https://gbrain.local" }
    );
    expect(cfg.backend).toBe("gbrain");

    const enr = await recordBrainEnrollment(
      rpcDb({
        data: {
          agent_identity_id: ALICE,
          org_id: ORG,
          user_id: "user_1",
          principal_id: ALICE,
          opted_out: false,
          status: "enrolled",
          link_seeded_at: NOW,
          updated_at: NOW,
        },
      }).db,
      { agentIdentityId: ALICE, orgId: ORG, userId: "user_1", principalId: ALICE, status: "enrolled", linkSeeded: true }
    );
    expect(enr.status).toBe("enrolled");

    expect(await getOrgBrainConfig(tableDb({ data: null }).db, ORG)).toBeNull();
    expect((await getBrainPageById(tableDb({ data: SAMPLE_PAGE_ROW }).db, { orgId: ORG, pageId: PAGE_ID }))?.slug).toBe(
      "prefs/editor"
    );
    expect(
      await getBrainPageRevisions(
        tableDb({
          data: [
            {
              ...SAMPLE_PAGE_ROW,
              id: REV_ID,
              page_id: PAGE_ID,
              change_reason: "init",
              actor_principal_id: ALICE,
              actor_user_id: "user_1",
            },
          ],
        }).db,
        { orgId: ORG, pageId: PAGE_ID }
      )
    ).toHaveLength(1);
  });

  it.each([
    ["HN403", 403],
    ["HN404", 404],
    ["HN405", 405],
    ["HN409", 409],
    ["23505", 409],
    ["HN422", 422],
    ["XX000", 500],
  ])("maps database error %s to HTTP %s and strips prefix", async (code, status) => {
    const { db } = rpcDb({ error: { code, message: "hivra_brain: organization page limit reached" } });
    const err = await putBrainPage(db, {
      orgId: ORG,
      source: "org",
      slug: "a",
      title: "A",
      bodyMd: "body",
    }).catch((e) => e);
    expect(err).toBeInstanceOf(AgentNetworkError);
    expect(err.status).toBe(status);
    if (status === 500) expect(err.message).not.toMatch(/page limit/);
    else expect(err.message).toBe("organization page limit reached");
  });
});

describe("brain-consent helpers", () => {
  it("calls opt-in, opt-out, and personal org write grant RPCs", async () => {
    expect(SHARED_MEMORY_CONSENT_VERSION).toBe("2026-12-01-v1");

    const optInMock = rpcDb({ data: ORG });
    expect(await optInPersonalSharedMemory(optInMock.db, { userId: "user_1" })).toBe(ORG);
    expect(optInMock.rpc).toHaveBeenCalledWith("hivra_brain_opt_in_personal", {
      p_user_id: "user_1",
      p_consent_version: SHARED_MEMORY_CONSENT_VERSION,
      p_auto_join: true,
    });

    const optOutMock = rpcDb({ data: ORG });
    expect(await optOutPersonalSharedMemory(optOutMock.db, { userId: "user_1", pauseOnly: true })).toBe(ORG);
    expect(optOutMock.rpc).toHaveBeenCalledWith("hivra_brain_opt_out_personal", {
      p_user_id: "user_1",
      p_pause_only: true,
    });

    const grantMock = rpcDb({ data: "4" });
    expect(await grantPersonalAgentOrgWrite(grantMock.db, { orgId: ORG, principalId: ALICE, actorUserId: "user_1" })).toBe(4);
    expect(grantMock.rpc).toHaveBeenCalledWith("hivra_brain_grant_personal_agent_org_write", {
      p_org_id: ORG,
      p_principal_id: ALICE,
      p_actor_user_id: "user_1",
    });
  });

  it("maps consent RPC errors to AgentNetworkError", async () => {
    const { db } = rpcDb({ error: { code: "HN403", message: "hivra_brain: personal only" } });
    await expect(
      grantPersonalAgentOrgWrite(db, { orgId: ORG, principalId: ALICE, actorUserId: "user_1" })
    ).rejects.toMatchObject({ status: 403, message: "personal only" });
  });
});
