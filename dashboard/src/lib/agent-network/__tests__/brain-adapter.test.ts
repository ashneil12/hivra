import type { SupabaseClient } from "@supabase/supabase-js";

import {
  createGbrainHttpBrainAdapter,
  createHivraPostgresBrainAdapter,
  evaluateGbrainPlanEligibility,
  GBRAIN_UPGRADE_REASON,
  migrateBrainBackend,
  type BrainBackendAdapter,
} from "../brain-adapter";
import type { BrainMigrationState, BrainPage } from "../brain-types";
import { ALICE, ORG, uuid } from "./fixtures";

function makeInMemoryAdapter(backend: "hivra_pg" | "gbrain", initial: BrainPage[] = []): BrainBackendAdapter {
  const store = new Map<string, BrainPage>();
  for (const page of initial) {
    store.set(`${page.source}\0${page.slug}`, { ...page });
  }

  return {
    backend,
    async brief({ sources }) {
      const active = [...store.values()].filter((p) => p.status === "active" && sources.includes(p.source));
      return {
        pinned: active.filter((p) => p.pinned),
        recent: active.filter((p) => !p.pinned),
      };
    },
    async recall({ sources, query }) {
      const q = query.toLowerCase();
      return [...store.values()]
        .filter(
          (p) =>
            p.status === "active" &&
            sources.includes(p.source) &&
            (p.title.toLowerCase().includes(q) || p.bodyMd.toLowerCase().includes(q))
        )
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
          rank: 1,
        }));
    },
    async remember(input) {
      const key = `${input.source}\0${input.slug}`;
      const existing = store.get(key);
      const now = new Date().toISOString();
      const page: BrainPage = {
        id: existing?.id ?? uuid(store.size + 500),
        orgId: input.orgId,
        source: input.source,
        slug: input.slug,
        title: input.title,
        pageType: input.pageType ?? "note",
        tags: input.tags ?? [],
        bodyMd:
          input.mode === "append" && existing
            ? `${existing.bodyMd}\n\n${input.content}`
            : input.content,
        pinned: input.pinned ?? false,
        status: "active",
        revision: (existing?.revision ?? 0) + 1,
        createdByPrincipalId: existing?.createdByPrincipalId ?? input.actorPrincipalId ?? null,
        createdByUserId: existing?.createdByUserId ?? input.actorUserId ?? null,
        updatedByPrincipalId: input.actorPrincipalId ?? null,
        updatedByUserId: input.actorUserId ?? null,
        ...(input.memoryScope ? { memoryScope: input.memoryScope } : {}),
        ...(input.projectSlug !== undefined ? { projectSlug: input.projectSlug } : {}),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      store.set(key, page);
      return page;
    },
    async read({ source, slug }) {
      return store.get(`${source}\0${slug}`) ?? null;
    },
    async forget({ source, slug }) {
      const key = `${source}\0${slug}`;
      const existing = store.get(key);
      if (!existing) return null;
      const archived: BrainPage = { ...existing, status: "archived", revision: existing.revision + 1 };
      store.set(key, archived);
      return archived;
    },
    async list({ sources, includeArchived }) {
      return [...store.values()].filter(
        (p) => sources.includes(p.source) && (includeArchived ? true : p.status === "active")
      );
    },
  };
}

describe("brain-adapter", () => {
  describe("evaluateGbrainPlanEligibility", () => {
    it("allows fleet (Power), command, and self-hosted with pool oversubscription profile", () => {
      for (const input of [
        { planKey: "fleet", isSelfHosted: false, poolCpuTotal: 4, poolRamMbTotal: 8192, activeCpuAllocated: 3, activeRamMbAllocated: 7000 },
        { planKey: "command", isSelfHosted: false },
        { planKey: "free", isSelfHosted: true },
      ]) {
        const result = evaluateGbrainPlanEligibility(input);
        expect(result.eligible).toBe(true);
        expect(result.reason).toBeNull();
        expect(result.poolProfile).toEqual({
          reservedCpu: 0.25,
          burstCpu: 1,
          reservedRamMb: 512,
          scaleToZeroIdleMinutes: 15,
          oversubscriptionEligible: true,
        });
      }
    });

    it("rejects free and operator plans on managed cloud with clear upgrade guidance", () => {
      for (const planKey of ["free", "operator"] as const) {
        const result = evaluateGbrainPlanEligibility({ planKey, isSelfHosted: false });
        expect(result.eligible).toBe(false);
        expect(result.reason).toBe(GBRAIN_UPGRADE_REASON);
        expect(result.poolProfile.scaleToZeroIdleMinutes).toBe(15);
      }
    });
  });

  describe("createGbrainHttpBrainAdapter", () => {
    it("rejects invalid, non-HTTP(S), or unconfigured endpoints and missing tokens", () => {
      expect(() => createGbrainHttpBrainAdapter({ endpoint: "", bearerToken: "tok" })).toThrow(/not configured/i);
      expect(() => createGbrainHttpBrainAdapter({ endpoint: "javascript:alert(1)", bearerToken: "tok" })).toThrow(/not allowed/i);
      expect(() => createGbrainHttpBrainAdapter({ endpoint: "file:///etc/passwd", bearerToken: "tok" })).toThrow(/not allowed/i);
      expect(() => createGbrainHttpBrainAdapter({ endpoint: "https://gbrain.internal/mcp", bearerToken: "   " })).toThrow(/bearerToken/i);
      const metadataIp = ["169", "254", "169", "254"].join(".");
      expect(() => createGbrainHttpBrainAdapter({ endpoint: `http://${metadataIp}/latest/meta-data`, bearerToken: "tok" })).toThrow(/https|not allowed/i);
      expect(() => createGbrainHttpBrainAdapter({ endpoint: `https://${metadataIp}/mcp`, bearerToken: "tok" })).toThrow(/not allowed/i);
      expect(() => createGbrainHttpBrainAdapter({ endpoint: "https://127.0.0.1/mcp", bearerToken: "tok" })).toThrow(/not allowed/i);
      expect(() => createGbrainHttpBrainAdapter({ endpoint: "https://localhost/mcp", bearerToken: "tok" })).toThrow(/not allowed/i);
      const rfc1918Ip = ["10", "0", "0", "5"].join(".");
      expect(() => createGbrainHttpBrainAdapter({ endpoint: `https://${rfc1918Ip}/mcp`, bearerToken: "tok" })).toThrow(/not allowed/i);
    });

    it("calls gbrain MCP HTTP endpoint with server-held bearer token and maps results", async () => {
      const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
      const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        fetchCalls.push({ url: String(url), init });
        const body = JSON.parse(String(init?.body ?? "{}"));
        const toolName = body.params?.name;
        if (toolName === "memory_recall") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                structuredContent: {
                  hits: [
                    {
                      source: "org",
                      slug: "deploy",
                      title: "Deploy Guide",
                      bodyMd: "Always merge to canary first.",
                      rank: 0.9,
                      revision: 2,
                    },
                  ],
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: {
                page: {
                  source: "org",
                  slug: "deploy",
                  title: "Deploy Guide",
                  bodyMd: "Always merge to canary first.",
                  revision: 2,
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof fetch;

      const adapter = createGbrainHttpBrainAdapter({
        endpoint: "https://gbrain.internal.hivra/mcp",
        bearerToken: "org-server-secret",
        fetchImpl: mockFetch,
      });

      const hits = await adapter.recall({ orgId: ORG, sources: ["org"], query: "canary" });
      expect(hits).toHaveLength(1);
      expect(hits[0].slug).toBe("deploy");
      expect(hits[0].bodyMd).toContain("canary");

      const page = await adapter.read({ orgId: ORG, source: "org", slug: "deploy" });
      expect(page?.title).toBe("Deploy Guide");

      // Verify server-held org credential was sent
      expect(fetchCalls[0].init?.headers).toEqual({
        "Content-Type": "application/json",
        Authorization: "Bearer org-server-secret",
      });
    });

    it("keeps episodic zoom trees and review lesson proposals active via overlayDb when on gbrain", async () => {
      const rpcCalls: string[] = [];
      const mockOverlayDb = {
        rpc: async (fn: string) => {
          rpcCalls.push(fn);
          if (fn === "hivra_brain_append_episode") {
            return {
              data: {
                id: uuid(710),
                org_id: ORG,
                principal_id: ALICE,
                parent_id: null,
                level: 0,
                seq: 1,
                summary_line: "Checked cold start",
                raw_content: "Checked cold start verbatim",
                child_count: 0,
                tags: ["ops"],
                metadata: {},
                created_at: "2026-12-01T00:00:00.000Z",
              },
              error: null,
            };
          }
          if (fn === "hivra_brain_create_proposal") {
            return {
              data: {
                id: uuid(711),
                org_id: ORG,
                kind: "lesson_from_mistake",
                status: "pending",
                title: "Verify schema twice",
                rationale: "Avoid drift",
                target_page_ids: [],
                proposed_payload: { slug: "lessons/verify-schema" },
                undo_snapshot: null,
                evidence_episode_ids: [],
                eval_passed: true,
                source_principal_id: ALICE,
                resolved_by_user_id: null,
                resolved_at: null,
                created_at: "2026-12-01T00:00:00.000Z",
              },
              error: null,
            };
          }
          return { data: [], error: null };
        },
      } as unknown as SupabaseClient;

      const adapter = createGbrainHttpBrainAdapter({
        endpoint: "https://gbrain.example.com/mcp",
        bearerToken: "org-server-secret",
        fetchImpl: async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })),
        overlayDb: mockOverlayDb,
      });

      const ep = await adapter.logEpisode!({
        orgId: ORG,
        principalId: ALICE,
        rawContent: "Checked cold start verbatim",
      });
      expect(ep.id).toBe(uuid(710));

      const prop = await adapter.proposeLesson!({
        orgId: ORG,
        principalId: ALICE,
        title: "Verify schema twice",
        lesson: "Always run double-apply.",
        rationale: "Avoid drift",
        slug: "lessons/verify-schema",
      });
      expect(prop.status).toBe("pending");
      expect(rpcCalls).toEqual(["hivra_brain_append_episode", "hivra_brain_create_proposal"]);
    });

    it("forwards Wave 5 project scoping on brief/recall/remember and applies defensive client-side filtering", async () => {
      const seenCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const adapter = createGbrainHttpBrainAdapter({
        endpoint: "https://gbrain.example.com/mcp",
        bearerToken: "org-server-secret",
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            id: number;
            params: { name: string; arguments: Record<string, unknown> };
          };
          seenCalls.push({ name: body.params.name, args: body.params.arguments });
          if (body.params.name === "memory_brief") {
            // Simulate an unmodified upstream gbrain that ignores `project` and returns mixed pages
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  structuredContent: {
                    pinned: [
                      {
                        slug: "hivra/arch",
                        title: "Hivra Arch",
                        memoryScope: "project",
                        projectSlug: "hivra",
                        updatedAt: "2026-12-10T10:00:00.000Z",
                      },
                      {
                        slug: "dropwave/billing",
                        title: "Dropwave Billing",
                        memoryScope: "project",
                        projectSlug: "dropwave",
                        updatedAt: "2026-12-10T11:00:00.000Z",
                      },
                      {
                        slug: "prefs/style",
                        title: "Global Style",
                        memoryScope: "global",
                        updatedAt: "2026-12-10T09:00:00.000Z",
                      },
                      {
                        slug: "workflows/move-1",
                        title: "Temp Move",
                        memoryScope: "ephemeral",
                        projectSlug: "hivra",
                        updatedAt: "2026-12-10T12:00:00.000Z",
                      },
                    ],
                    recent: [],
                  },
                },
              }),
            );
          }
          if (body.params.name === "memory_recall") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  structuredContent: {
                    hits: [
                      {
                        slug: "dropwave/billing",
                        title: "Dropwave Billing",
                        bodyMd: "Dropwave Stripe setup",
                        memoryScope: "project",
                        projectSlug: "dropwave",
                        rank: 0.8,
                      },
                      {
                        slug: "hivra/billing",
                        title: "Hivra Billing",
                        bodyMd: "Hivra Stripe setup",
                        memoryScope: "project",
                        projectSlug: "hivra",
                        rank: 0.8,
                      },
                      {
                        slug: "workflows/move-temp",
                        title: "Move Temp",
                        bodyMd: "billing temp",
                        memoryScope: "ephemeral",
                        projectSlug: "hivra",
                        rank: 0.99,
                      },
                    ],
                  },
                },
              }),
            );
          }
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                structuredContent: {
                  page: {
                    slug: "hivra/decision",
                    title: "Decision",
                    bodyMd: "Use encrypted storage.",
                  },
                },
              },
            }),
          );
        },
      });

      const brief = await adapter.brief({ orgId: ORG, sources: ["org"], project: "hivra" });
      expect(seenCalls[0].args.project).toBe("hivra");
      expect(brief.pinned.map((p) => p.slug)).toEqual(["hivra/arch", "prefs/style"]);
      expect(brief.otherProjects).toEqual([
        { projectSlug: "dropwave", pageCount: 1, lastUpdatedAt: "2026-12-10T11:00:00.000Z" },
      ]);

      const defaultRecall = await adapter.recall({
        orgId: ORG,
        sources: ["org"],
        query: "billing",
        project: "hivra",
        scope: "auto",
      });
      expect(defaultRecall.map((h) => h.slug)).toEqual(["hivra/billing", "dropwave/billing"]);

      const explicitOtherRecall = await adapter.recall({
        orgId: ORG,
        sources: ["org"],
        query: "Dropwave billing",
        project: "hivra",
        scope: "auto",
      });
      expect(explicitOtherRecall[0].slug).toBe("dropwave/billing");

      const currentOnlyRecall = await adapter.recall({
        orgId: ORG,
        sources: ["org"],
        query: "billing",
        project: "hivra",
        scope: "current",
      });
      expect(currentOnlyRecall.map((h) => h.slug)).toEqual(["hivra/billing"]);

      const saved = await adapter.remember({
        orgId: ORG,
        source: "org",
        slug: "hivra/decision",
        title: "Decision",
        content: "Use encrypted storage.",
        memoryScope: "project",
        projectSlug: "hivra",
      });
      const rememberCall = seenCalls.find((c) => c.name === "memory_remember");
      expect(rememberCall?.args.memoryScope).toBe("project");
      expect(rememberCall?.args.projectSlug).toBe("hivra");
      expect((rememberCall?.args.metadata as Record<string, unknown>)?.projectSlug).toBe("hivra");
      expect(saved.memoryScope).toBe("project");
      expect(saved.projectSlug).toBe("hivra");
    });
  });

  describe("createHivraPostgresBrainAdapter", () => {
    it("delegates operations to brain-store RPCs", async () => {
      const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
      const mockDb = {
        rpc: async (fn: string, args: Record<string, unknown>) => {
          rpcCalls.push({ fn, args });
          if (fn === "hivra_brain_put_page") {
            return {
              data: {
                id: uuid(700),
                org_id: ORG,
                source: "org",
                slug: "hello",
                title: "Hello",
                page_type: "note",
                tags: ["intro"],
                body_md: "World",
                pinned: true,
                status: "active",
                revision: 1,
                created_by_principal_id: ALICE,
                created_by_user_id: null,
                updated_by_principal_id: ALICE,
                updated_by_user_id: null,
                created_at: "2026-12-01T00:00:00.000Z",
                updated_at: "2026-12-01T00:00:00.000Z",
              },
              error: null,
            };
          }
          return { data: { pinned: [], recent: [] }, error: null };
        },
      } as unknown as SupabaseClient;

      const adapter = createHivraPostgresBrainAdapter(mockDb);
      expect(adapter.backend).toBe("hivra_pg");
      const saved = await adapter.remember({
        orgId: ORG,
        source: "org",
        slug: "hello",
        title: "Hello",
        content: "World",
        tags: ["intro"],
        pinned: true,
        actorPrincipalId: ALICE,
      });
      expect(saved.slug).toBe("hello");
      expect(saved.pinned).toBe(true);
      expect(rpcCalls[0].fn).toBe("hivra_brain_put_page");
    });
  });

  describe("migrateBrainBackend", () => {
    it("migrates active pages losslessly between hivra_pg and gbrain with digest verification", async () => {
      const seedPages: BrainPage[] = [
        {
          id: uuid(801),
          orgId: ORG,
          source: "org",
          slug: "architecture/memory",
          title: "Memory Architecture",
          pageType: "decision",
          tags: ["core", "memory"],
          bodyMd: "Tier A uses Postgres FTS. Links to [[prefs]].",
          pinned: true,
          status: "active",
          revision: 5,
          createdByPrincipalId: ALICE,
          createdByUserId: null,
          updatedByPrincipalId: ALICE,
          updatedByUserId: null,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T01:00:00.000Z",
        },
        {
          id: uuid(802),
          orgId: ORG,
          source: `agent/${ALICE}`,
          slug: "prefs",
          title: "Agent Prefs",
          pageType: "preference",
          tags: [],
          bodyMd: "Short responses.",
          pinned: false,
          status: "active",
          revision: 2,
          createdByPrincipalId: ALICE,
          createdByUserId: null,
          updatedByPrincipalId: ALICE,
          updatedByUserId: null,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T01:00:00.000Z",
        },
        {
          id: uuid(803),
          orgId: ORG,
          source: "org",
          slug: "archived-note",
          title: "Old Note",
          pageType: "note",
          tags: [],
          bodyMd: "Should not be migrated.",
          pinned: false,
          status: "archived",
          revision: 1,
          createdByPrincipalId: ALICE,
          createdByUserId: null,
          updatedByPrincipalId: ALICE,
          updatedByUserId: null,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T01:00:00.000Z",
        },
      ];

      const tierA = makeInMemoryAdapter("hivra_pg", seedPages);
      const tierB = makeInMemoryAdapter("gbrain");
      const states: BrainMigrationState[] = [];

      const upgrade = await migrateBrainBackend({
        sourceAdapter: tierA,
        targetAdapter: tierB,
        orgId: ORG,
        sources: ["org", `agent/${ALICE}`],
        actorUserId: "user-1",
        onStateChange: (s) => {
          states.push(s);
        },
      });

      expect(upgrade.ok).toBe(true);
      expect(upgrade.migratedCount).toBe(2);
      expect(states).toEqual(["migrating_to_gbrain", "idle"]);

      // Downgrade back to a fresh Tier A and confirm exact digest parity!
      const freshTierA = makeInMemoryAdapter("hivra_pg");
      const downgradeStates: BrainMigrationState[] = [];
      const downgrade = await migrateBrainBackend({
        sourceAdapter: tierB,
        targetAdapter: freshTierA,
        orgId: ORG,
        sources: ["org", `agent/${ALICE}`],
        actorUserId: "user-1",
        onStateChange: (s) => {
          downgradeStates.push(s);
        },
      });

      expect(downgrade.ok).toBe(true);
      expect(downgrade.migratedCount).toBe(2);
      expect(downgrade.digestSha256).toBe(upgrade.digestSha256);
      expect(downgradeStates).toEqual(["migrating_to_hivra_pg", "idle"]);
    });

    it("marks migration failed if target drops or corrupts content", async () => {
      const source = makeInMemoryAdapter("hivra_pg", [
        {
          id: uuid(810),
          orgId: ORG,
          source: "org",
          slug: "fact",
          title: "Fact",
          pageType: "note",
          tags: [],
          bodyMd: "Important truth.",
          pinned: false,
          status: "active",
          revision: 1,
          createdByPrincipalId: ALICE,
          createdByUserId: null,
          updatedByPrincipalId: ALICE,
          updatedByUserId: null,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
      ]);
      const corruptTarget = makeInMemoryAdapter("gbrain");
      const origRemember = corruptTarget.remember.bind(corruptTarget);
      corruptTarget.remember = async (input) => origRemember({ ...input, content: "Corrupted!" });

      const states: BrainMigrationState[] = [];
      await expect(
        migrateBrainBackend({
          sourceAdapter: source,
          targetAdapter: corruptTarget,
          orgId: ORG,
          sources: ["org"],
          actorUserId: "user-1",
          onStateChange: (s) => {
            states.push(s);
          },
        })
      ).rejects.toThrow(/digest mismatch/i);
      expect(states).toEqual(["migrating_to_gbrain", "failed"]);
    });

    it("preserves memoryScope, projectSlug, and expiresAt losslessly across hivra_pg <-> gbrain migration", async () => {
      const seedPages: BrainPage[] = [
        {
          id: uuid(820),
          orgId: ORG,
          source: "org",
          slug: "hivra/mesh-spec",
          title: "Mesh Spec",
          pageType: "decision",
          tags: ["mesh"],
          bodyMd: "Permanent threads and 50GB TUS.",
          pinned: true,
          status: "active",
          revision: 3,
          memoryScope: "project",
          projectSlug: "hivra",
          expiresAt: null,
          createdByPrincipalId: ALICE,
          createdByUserId: null,
          updatedByPrincipalId: ALICE,
          updatedByUserId: null,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T01:00:00.000Z",
        },
        {
          id: uuid(821),
          orgId: ORG,
          source: "org",
          slug: "prefs/global-voice",
          title: "Global Voice",
          pageType: "preference",
          tags: ["global"],
          bodyMd: "Always concise.",
          pinned: false,
          status: "active",
          revision: 1,
          memoryScope: "global",
          projectSlug: null,
          expiresAt: null,
          createdByPrincipalId: ALICE,
          createdByUserId: null,
          updatedByPrincipalId: ALICE,
          updatedByUserId: null,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T01:00:00.000Z",
        },
      ];

      const tierA = makeInMemoryAdapter("hivra_pg", seedPages);
      const tierB = makeInMemoryAdapter("gbrain");

      const upgrade = await migrateBrainBackend({
        sourceAdapter: tierA,
        targetAdapter: tierB,
        orgId: ORG,
        sources: ["org"],
        actorUserId: "user-1",
      });
      expect(upgrade.ok).toBe(true);
      expect(upgrade.migratedCount).toBe(2);

      const migratedMesh = await tierB.read({ orgId: ORG, source: "org", slug: "hivra/mesh-spec" });
      const migratedGlobal = await tierB.read({ orgId: ORG, source: "org", slug: "prefs/global-voice" });
      expect(migratedMesh?.memoryScope).toBe("project");
      expect(migratedMesh?.projectSlug).toBe("hivra");
      expect(migratedGlobal?.memoryScope).toBe("global");
      expect(migratedGlobal?.projectSlug).toBeNull();

      // Verify digest fails if target mutates projectSlug
      const corruptScopeTarget = makeInMemoryAdapter("gbrain");
      const origRemember = corruptScopeTarget.remember.bind(corruptScopeTarget);
      corruptScopeTarget.remember = async (input) =>
        origRemember({ ...input, projectSlug: "wrong-project" });
      await expect(
        migrateBrainBackend({
          sourceAdapter: tierA,
          targetAdapter: corruptScopeTarget,
          orgId: ORG,
          sources: ["org"],
          actorUserId: "user-1",
        }),
      ).rejects.toThrow(/digest mismatch/i);
    });
  });
});
