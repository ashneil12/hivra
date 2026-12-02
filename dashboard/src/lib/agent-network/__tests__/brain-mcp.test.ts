import type { AuthzStore } from "../authorize";
import type { BrainBackendAdapter } from "../brain-adapter";
import {
  BRAIN_MCP_TOOLS,
  BRIEF_MAX_CHARS,
  handleBrainMcpRequest,
  RECALL_MAX_CHARS,
  UNTRUSTED_MEMORY_BANNER,
  type BrainAuditEntry,
} from "../brain-mcp";
import type { BrainPage } from "../brain-types";
import { AgentNetworkError } from "../store";
import type { PolicySnapshot, PrincipalFacts } from "../types";
import { ALICE, grant, ORG, policy, principal, uuid } from "./fixtures";

const ENABLED_ENV = { HERMES_DEPLOY_CHANNEL: "canary" };

function makeAuthzStore(snapshot: PolicySnapshot, subject: PrincipalFacts | null): AuthzStore {
  return {
    async getContext() {
      return {
        orgFound: true,
        currentRevision: snapshot.revision,
        requestedRevision: snapshot.revision,
        policy: snapshot,
        subject,
        peer: null,
      };
    },
  };
}

function makeMockAdapter(pages: BrainPage[] = []) {
  const calls: string[] = [];
  const adapter: BrainBackendAdapter = {
    backend: "hivra_pg",
    async brief({ sources }) {
      calls.push(`brief:${sources.join(",")}`);
      const matching = pages.filter((p) => sources.includes(p.source));
      return {
        pinned: matching.filter((p) => p.pinned),
        handoffs: matching.filter(
          (p) =>
            p.pageType === "handoff" &&
            ["open", "in_progress", "blocked"].includes(
              typeof p.metadata?.workflowStatus === "string" ? p.metadata.workflowStatus : "open"
            )
        ),
        apps: matching.filter((p) => p.pageType === "app_context" || p.slug.startsWith("apps/")),
        recent: matching.filter((p) => !p.pinned),
      };
    },
    async recall({ sources }) {
      calls.push(`recall:${sources.join(",")}`);
      return pages
        .filter((p) => sources.includes(p.source))
        .map((p) => ({
          id: p.id,
          source: p.source,
          slug: p.slug,
          title: p.title,
          pageType: p.pageType,
          tags: p.tags,
          bodyMd: p.bodyMd,
          pinned: p.pinned,
          revision: p.revision,
          updatedByPrincipalId: p.updatedByPrincipalId,
          updatedByUserId: p.updatedByUserId,
          updatedAt: p.updatedAt,
          rank: 0.9,
        }));
    },
    async remember(input) {
      calls.push(`remember:${input.source}/${input.slug}`);
      const existing = pages.find((p) => p.source === input.source && p.slug === input.slug);
      if (input.expectedRevision !== null && input.expectedRevision !== undefined) {
        const currentRev = existing?.revision ?? 0;
        if (currentRev !== input.expectedRevision) {
          throw new AgentNetworkError(
            `revision conflict (expected ${input.expectedRevision}, current ${currentRev})`,
            409,
            "HN409"
          );
        }
      }
      return {
        id: existing?.id ?? uuid(900),
        orgId: input.orgId,
        source: input.source,
        slug: input.slug,
        title: input.title,
        pageType: input.pageType ?? "note",
        tags: input.tags ?? [],
        bodyMd: input.content,
        pinned: input.pinned ?? false,
        status: "active",
        revision: (existing?.revision ?? 0) + 1,
        createdByPrincipalId: input.actorPrincipalId ?? null,
        createdByUserId: input.actorUserId ?? null,
        updatedByPrincipalId: input.actorPrincipalId ?? null,
        updatedByUserId: input.actorUserId ?? null,
        metadata: input.metadata ?? existing?.metadata ?? {},
        actorLabel: input.actorLabel ?? null,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      };
    },
    async claimHandoff(input) {
      calls.push(`claim:${input.source}/${input.slug}@${input.expectedRevision}->${input.status}`);
      const existing = pages.find((p) => p.source === input.source && p.slug === input.slug);
      if (!existing) {
        throw new AgentNetworkError("handoff page not found", 404, "HN404");
      }
      if (existing.revision !== input.expectedRevision) {
        throw new AgentNetworkError(
          `revision conflict (expected ${input.expectedRevision}, current ${existing.revision})`,
          409,
          "HN409"
        );
      }
      return {
        ...existing,
        revision: existing.revision + 1,
        metadata: {
          ...(existing.metadata ?? {}),
          workflowStatus: input.status,
          claimedByPrincipalId: input.actorPrincipalId ?? null,
          claimedByLabel: input.actorLabel ?? null,
        },
        actorLabel: input.actorLabel ?? null,
      };
    },
    async read({ source, slug }) {
      calls.push(`read:${source}/${slug}`);
      return pages.find((p) => p.source === source && p.slug === slug) ?? null;
    },
    async forget({ source, slug }) {
      calls.push(`forget:${source}/${slug}`);
      const found = pages.find((p) => p.source === source && p.slug === slug);
      return found ? { ...found, status: "archived", revision: found.revision + 1 } : null;
    },
    async list({ sources }) {
      calls.push(`list:${sources.join(",")}`);
      return pages.filter((p) => sources.includes(p.source));
    },
  };
  return { adapter, calls };
}

describe("brain-mcp", () => {
  const samplePage: BrainPage = {
    id: uuid(601),
    orgId: ORG,
    source: "org",
    slug: "deploy-rules",
    title: "Deploy Rules",
    pageType: "decision",
    tags: ["release"],
    bodyMd: "Always merge to canary first and verify the commit SHA.",
    pinned: true,
    status: "active",
    revision: 3,
    createdByPrincipalId: ALICE,
    createdByUserId: null,
    updatedByPrincipalId: ALICE,
    updatedByUserId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };

  it("handles initialize, ping, tools/list, and unknown tool (-32601)", async () => {
    const { adapter } = makeMockAdapter();
    const authzStore = makeAuthzStore(policy(), principal(ALICE));
    const ctx = {
      orgId: ORG,
      principalId: ALICE,
      authzStore,
      adapter,
      appendAudit: () => {},
      env: ENABLED_ENV,
    };

    const init = await handleBrainMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, ctx);
    expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe("hivra-brain-gateway");

    const ping = await handleBrainMcpRequest({ jsonrpc: "2.0", id: 2, method: "ping" }, ctx);
    expect(ping.result).toEqual({});

    const list = await handleBrainMcpRequest({ jsonrpc: "2.0", id: 3, method: "tools/list" }, ctx);
    expect((list.result as { tools: typeof BRAIN_MCP_TOOLS }).tools.map((t) => t.name)).toEqual([
      "memory_brief",
      "memory_recall",
      "memory_remember",
      "memory_read",
      "memory_forget",
      "memory_list",
      "memory_handoff",
      "memory_claim",
      "memory_log_episode",
      "memory_zoom",
      "memory_propose_lesson",
      "memory_upgrade_episode_summary",
    ]);

    const unknown = await handleBrainMcpRequest(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "memory_drop_db", arguments: {} } },
      ctx
    );
    expect(unknown.error?.code).toBe(-32601);
  });

  it("enforces live B1 authorization before touching adapter (revoked principal denied immediately, SM-T3)", async () => {
    const { adapter, calls } = makeMockAdapter([samplePage]);
    const audits: BrainAuditEntry[] = [];
    const suspendedAuthz = makeAuthzStore(
      policy({ grants: [grant({ source: "org", mode: "write" })] }),
      principal(ALICE, { state: "suspended" })
    );

    const res = await handleBrainMcpRequest(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "memory_read", arguments: { slug: "deploy-rules", source: "org" } },
      },
      {
        orgId: ORG,
        principalId: ALICE,
        authzStore: suspendedAuthz,
        adapter,
        appendAudit: (e) => {
          audits.push(e);
        },
        env: ENABLED_ENV,
      }
    );

    expect(calls).toEqual([]);
    const result = res.result as { isError: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("principal_not_joined");
    expect(audits).toHaveLength(1);
    expect(audits[0].allowed).toBe(false);
    expect(audits[0].reason).toBe("principal_not_joined");
  });

  it("queries only allowed sources on multi-source reads when source is omitted", async () => {
    const privatePage: BrainPage = {
      ...samplePage,
      id: uuid(602),
      source: `agent/${ALICE}`,
      slug: "private-scratch",
      title: "Private Scratch",
      bodyMd: "Only for Alice.",
    };
    const { adapter, calls } = makeMockAdapter([samplePage, privatePage]);
    // No org grant -> only agent/<ALICE> own source is allowed!
    const authzStore = makeAuthzStore(policy({ grants: [] }), principal(ALICE));

    const res = await handleBrainMcpRequest(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "memory_brief", arguments: {} },
      },
      {
        orgId: ORG,
        principalId: ALICE,
        authzStore,
        adapter,
        appendAudit: () => {},
        env: ENABLED_ENV,
      }
    );

    expect(calls).toEqual([`brief:agent/${ALICE}`]);
    const text = (res.result as { content: Array<{ text: string }> }).content[0].text;
    expect(text).toContain(UNTRUSTED_MEMORY_BANNER);
    expect(text).toContain("Private Scratch");
    expect(text).not.toContain("Deploy Rules");
  });

  it("wraps reads with untrusted-data banner + provenance and enforces BRIEF_MAX_CHARS / RECALL_MAX_CHARS caps (SM-T5)", async () => {
    const hugePages: BrainPage[] = Array.from({ length: 30 }, (_, i) => ({
      ...samplePage,
      id: uuid(700 + i),
      slug: `page-${i}`,
      title: `Page ${i}`,
      bodyMd: "X".repeat(500),
      pinned: true,
    }));
    const { adapter } = makeMockAdapter(hugePages);
    const authzStore = makeAuthzStore(
      policy({ grants: [grant({ source: "org", mode: "read" })] }),
      principal(ALICE)
    );
    const ctx = {
      orgId: ORG,
      principalId: ALICE,
      authzStore,
      adapter,
      appendAudit: () => {},
      env: ENABLED_ENV,
    };

    const briefRes = await handleBrainMcpRequest(
      { jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "memory_brief", arguments: {} } },
      ctx
    );
    const briefText = (briefRes.result as { content: Array<{ text: string }> }).content[0].text;
    expect(briefText.startsWith(UNTRUSTED_MEMORY_BANNER)).toBe(true);
    expect(briefText).toContain(`source=org slug=page-0 revision=3 updatedBy=${ALICE}`);
    expect(briefText.length).toBeLessThanOrEqual(BRIEF_MAX_CHARS);

    const recallRes = await handleBrainMcpRequest(
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "memory_recall", arguments: { query: "X" } },
      },
      ctx
    );
    const recallText = (recallRes.result as { content: Array<{ text: string }> }).content[0].text;
    expect(recallText.startsWith(UNTRUSTED_MEMORY_BANNER)).toBe(true);
    expect(recallText.length).toBeLessThanOrEqual(RECALL_MAX_CHARS);
  });

  it("blocks secrets in memory_remember and keeps audit entries strictly content-free (SM-T4)", async () => {
    const { adapter, calls } = makeMockAdapter();
    const audits: BrainAuditEntry[] = [];
    const authzStore = makeAuthzStore(
      policy({ grants: [grant({ source: "org", mode: "write" })] }),
      principal(ALICE)
    );
    const ctx = {
      orgId: ORG,
      principalId: ALICE,
      authzStore,
      adapter,
      appendAudit: (e: BrainAuditEntry) => {
        audits.push(e);
      },
      env: ENABLED_ENV,
    };

    const secretContent = "token = " + ["sk_live_", "51H1234567890abcdef1234"].join("");
    const blocked = await handleBrainMcpRequest(
      {
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: {
          name: "memory_remember",
          arguments: { title: "Stripe Secret", content: secretContent, source: "org" },
        },
      },
      ctx
    );

    expect(calls).toEqual([]);
    const blockedResult = blocked.result as { isError: boolean; content: Array<{ text: string }> };
    expect(blockedResult.isError).toBe(true);
    expect(blockedResult.content[0].text).toMatch(/sensitive content/i);
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits[0])).not.toContain("sk_live_");
    expect(audits[0].payloadSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(audits[0].payloadBytes).toBeGreaterThan(0);

    // Safe write succeeds and audit still never contains body text
    const safeContent = "Super-unique-body-phrase-never-in-audit";
    const ok = await handleBrainMcpRequest(
      {
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: {
          name: "memory_remember",
          arguments: { title: "Safe Note", content: safeContent, source: "org" },
        },
      },
      ctx
    );

    expect(calls).toEqual(["remember:org/safe-note"]);
    expect((ok.result as { isError?: boolean }).isError).toBeUndefined();
    expect(audits).toHaveLength(2);
    expect(audits[1].allowed).toBe(true);
    expect(JSON.stringify(audits[1])).not.toContain(safeContent);
  });

  it("handles optimistic concurrency conflicts, memory_handoff, memory_claim, and 4-section brief", async () => {
    const handoffPage: BrainPage = {
      ...samplePage,
      id: uuid(610),
      slug: "workflows/canary-qa",
      title: "Canary QA",
      pageType: "handoff",
      pinned: false,
      revision: 2,
      metadata: { workflowStatus: "open", assignedTo: "qa-bot" },
    };
    const appPage: BrainPage = {
      ...samplePage,
      id: uuid(611),
      slug: "apps/github",
      title: "GitHub Conventions",
      pageType: "app_context",
      pinned: false,
      revision: 1,
    };
    const { adapter, calls } = makeMockAdapter([samplePage, handoffPage, appPage]);
    const audits: BrainAuditEntry[] = [];
    const authzStore = makeAuthzStore(
      policy({ grants: [grant({ source: "org", mode: "write" })] }),
      principal(ALICE)
    );
    const ctx = {
      orgId: ORG,
      principalId: ALICE,
      actorLabel: "QA Bot",
      authzStore,
      adapter,
      appendAudit: (e: BrainAuditEntry) => {
        audits.push(e);
      },
      env: ENABLED_ENV,
    };

    // 4-section brief renders Pinned Core, Active Handoffs, Connected Apps, Recent Pages
    const briefRes = await handleBrainMcpRequest(
      { jsonrpc: "2.0", id: 40, method: "tools/call", params: { name: "memory_brief", arguments: {} } },
      ctx
    );
    const briefText = (briefRes.result as { content: Array<{ text: string }> }).content[0].text;
    expect(briefText).toContain("## Pinned Core");
    expect(briefText).toContain("## Active Handoffs");
    expect(briefText).toContain("[open] **Canary QA** assigned=qa-bot");
    expect(briefText).toContain("## Connected Apps");
    expect(briefText).toContain("GitHub Conventions");
    expect(briefText).toContain("## Recent Pages");

    // memory_remember with stale expected_revision returns structured 409 conflict advice
    const conflictRes = await handleBrainMcpRequest(
      {
        jsonrpc: "2.0",
        id: 41,
        method: "tools/call",
        params: {
          name: "memory_remember",
          arguments: {
            title: "Deploy Rules",
            slug: "deploy-rules",
            content: "Stale edit",
            expected_revision: 1,
          },
        },
      },
      ctx
    );
    const conflictResult = conflictRes.result as {
      isError: boolean;
      content: Array<{ text: string }>;
      structuredContent: { conflict: boolean };
    };
    expect(conflictResult.isError).toBe(true);
    expect(conflictResult.structuredContent.conflict).toBe(true);
    expect(conflictResult.content[0].text).toMatch(/memory_read/);
    expect(conflictResult.content[0].text).toMatch(/mode: "append"/);

    // memory_handoff creates workflows/<slug>
    const handoffRes = await handleBrainMcpRequest(
      {
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: {
          name: "memory_handoff",
          arguments: {
            title: "Ship Migrations",
            content: "Run schema tests before merge.",
            assigned_to: "db-worker",
            artifacts: ["dashboard/supabase/migrations/20261201110000_shared_memory_workflows_and_apps.sql"],
          },
        },
      },
      ctx
    );
    const handoffResult = handoffRes.result as {
      isError?: boolean;
      structuredContent: { slug: string; workflowStatus: string };
    };
    expect(handoffResult.isError).toBeUndefined();
    expect(handoffResult.structuredContent.slug).toBe("workflows/ship-migrations");
    expect(handoffResult.structuredContent.workflowStatus).toBe("open");

    // memory_claim succeeds on matching revision and returns conflict on stale revision
    const claimOk = await handleBrainMcpRequest(
      {
        jsonrpc: "2.0",
        id: 43,
        method: "tools/call",
        params: {
          name: "memory_claim",
          arguments: {
            slug: "workflows/canary-qa",
            expected_revision: 2,
            status: "in_progress",
            note: "Running smoke suite",
          },
        },
      },
      ctx
    );
    expect((claimOk.result as { isError?: boolean }).isError).toBeUndefined();
    expect((claimOk.result as { structuredContent: { revision: number } }).structuredContent.revision).toBe(3);

    const claimConflict = await handleBrainMcpRequest(
      {
        jsonrpc: "2.0",
        id: 44,
        method: "tools/call",
        params: {
          name: "memory_claim",
          arguments: {
            slug: "workflows/canary-qa",
            expected_revision: 1,
            status: "done",
          },
        },
      },
      ctx
    );
    expect((claimConflict.result as { isError: boolean; structuredContent: { conflict: boolean } }).isError).toBe(true);
    expect((claimConflict.result as { structuredContent: { conflict: boolean } }).structuredContent.conflict).toBe(true);

    expect(calls).toContain("remember:org/workflows/ship-migrations");
    expect(calls).toContain("claim:org/workflows/canary-qa@2->in_progress");
  });

  it("auto-includes the agent OptMem episodic timeline in memory_brief without extra tool calls", async () => {
    const { adapter } = makeMockAdapter();
    adapter.getEpisodeView = async () => [
      {
        id: "ep-node-1",
        orgId: ORG,
        principalId: ALICE,
        parentId: null,
        level: 1,
        seq: 1,
        summaryLine: "Shipped proactive catalog classifier and verified live launch UI",
        rawContent: null,
        childCount: 2,
        tags: ["auto-capture", "claude-code"],
        metadata: {},
        createdAt: "2026-12-01T20:00:00Z",
      },
    ];
    const p = policy({
      grants: [grant({ source: "org", mode: "read" })],
    });
    const ctx = {
      orgId: ORG,
      principalId: ALICE,
      authzStore: makeAuthzStore(p, principal(ALICE)),
      adapter,
      appendAudit: () => {},
      env: ENABLED_ENV,
    };
    const res = await handleBrainMcpRequest(
      { jsonrpc: "2.0", id: 90, method: "tools/call", params: { name: "memory_brief", arguments: {} } },
      ctx
    );
    const result = res.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent: { episodes: Array<{ id: string; level: number; summaryLine: string }> };
    };
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain("## Recent Episodic Timeline (OptMem)");
    expect(result.content[0].text).toContain("[L1 #1 | ep-node-1]");
    expect(result.content[0].text).toContain("memory_zoom(node_id)");
    expect(result.structuredContent.episodes).toHaveLength(1);
    expect(result.structuredContent.episodes[0].id).toBe("ep-node-1");

    // Degrades gracefully if getEpisodeView throws
    adapter.getEpisodeView = async () => {
      throw new Error("transient episode view error");
    };
    const degraded = await handleBrainMcpRequest(
      { jsonrpc: "2.0", id: 91, method: "tools/call", params: { name: "memory_brief", arguments: {} } },
      ctx
    );
    const degResult = degraded.result as { isError?: boolean; structuredContent: { episodes: unknown[] } };
    expect(degResult.isError).toBeFalsy();
    expect(degResult.structuredContent.episodes).toEqual([]);
  });

  it("hands off pending local_cli summaries from memory_log_episode and upgrades via memory_upgrade_episode_summary", async () => {
    const { adapter } = makeMockAdapter();
    adapter.logEpisode = async () => ({
      id: "ep-leaf-4",
      orgId: ORG,
      principalId: ALICE,
      parentId: null,
      level: 0,
      seq: 4,
      summaryLine: "Leaf 4",
      rawContent: "Raw 4",
      childCount: 0,
      tags: ["auto-capture"],
      metadata: {},
      createdAt: "2026-12-02T00:00:00Z",
    });
    adapter.getPendingLocalCliSummaries = async () => ({
      enabled: true,
      preferredCli: "claude",
      model: "haiku",
      pendingParents: [
        {
          id: "ep-parent-1",
          level: 1,
          tags: ["auto-capture", "mistake"],
          child1Summary: "Broke proxy regex",
          child2Summary: "Fixed proxy regex and added test",
        },
      ],
    });
    adapter.upgradeEpisodeSummary = async (input) => ({
      id: input.episodeId,
      orgId: input.orgId,
      principalId: input.principalId,
      parentId: null,
      level: 1,
      seq: 1,
      summaryLine: input.summaryLine,
      rawContent: null,
      childCount: 2,
      tags: ["auto-capture", ...(input.tags ?? [])],
      metadata: input.metadataPatch ?? {},
      createdAt: "2026-12-02T00:00:00Z",
    });

    const p = policy({ grants: [grant({ source: "org", mode: "write" })] });
    const ctx = {
      orgId: ORG,
      principalId: ALICE,
      authzStore: makeAuthzStore(p, principal(ALICE)),
      adapter,
      appendAudit: () => {},
      env: ENABLED_ENV,
    };

    const logged = await handleBrainMcpRequest(
      {
        jsonrpc: "2.0",
        id: 101,
        method: "tools/call",
        params: { name: "memory_log_episode", arguments: { content: "Fixed proxy regex and verified tests." } },
      },
      ctx
    );
    const loggedSc = (logged.result as { structuredContent: { localCliSummarizer?: { preferredCli: string; pendingParents: unknown[] } } }).structuredContent;
    expect(loggedSc.localCliSummarizer?.preferredCli).toBe("claude");
    expect(loggedSc.localCliSummarizer?.pendingParents).toHaveLength(1);

    const upgraded = await handleBrainMcpRequest(
      {
        jsonrpc: "2.0",
        id: 102,
        method: "tools/call",
        params: {
          name: "memory_upgrade_episode_summary",
          arguments: {
            episode_id: "ep-parent-1",
            summary: "Fixed proxy.ts auth matcher regression and added regression test.",
            tags: ["auth", "jwt", "middleware"],
            summarized_by: "claude:haiku",
          },
        },
      },
      ctx
    );
    const upgRes = upgraded.result as { isError?: boolean; structuredContent: { summaryLine: string; tags: string[] } };
    expect(upgRes.isError).toBeFalsy();
    expect(upgRes.structuredContent.summaryLine).toContain("proxy.ts");
    expect(upgRes.structuredContent.tags).toContain("jwt");
  });
});
