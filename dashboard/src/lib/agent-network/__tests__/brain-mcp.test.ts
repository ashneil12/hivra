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
      return {
        id: uuid(900),
        orgId: input.orgId,
        source: input.source,
        slug: input.slug,
        title: input.title,
        pageType: input.pageType ?? "note",
        tags: input.tags ?? [],
        bodyMd: input.content,
        pinned: input.pinned ?? false,
        status: "active",
        revision: 1,
        createdByPrincipalId: input.actorPrincipalId ?? null,
        createdByUserId: input.actorUserId ?? null,
        updatedByPrincipalId: input.actorPrincipalId ?? null,
        updatedByUserId: input.actorUserId ?? null,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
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
});
