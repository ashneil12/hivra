import {
  detectSensitiveMemoryContent,
  exportBrainToMarkdownBundle,
  extractWikilinks,
  importMarkdownBundleToPages,
  parseBrainPageFromMarkdown,
  serializeBrainPageToMarkdown,
  slugifyMemoryTitle,
} from "../brain-markdown";
import { ALICE } from "./fixtures";

describe("brain-markdown", () => {
  describe("slugifyMemoryTitle", () => {
    it("normalizes titles to lowercase [a-z0-9/_-] and prevents traversal", () => {
      expect(slugifyMemoryTitle("Architecture / Auth & Tokens!")).toBe("architecture/auth-tokens");
      expect(slugifyMemoryTitle("../../../etc/passwd")).toBe("etc/passwd");
      expect(slugifyMemoryTitle("   ---   ")).toBe("note");
      expect(slugifyMemoryTitle("a".repeat(200))).toHaveLength(128);
    });
  });

  describe("extractWikilinks", () => {
    it("extracts unique [[target]] links including aliased links", () => {
      const md = "See [[architecture/auth]], [[project-plan|the plan]], and [[architecture/auth]] again.";
      expect(extractWikilinks(md)).toEqual(["architecture/auth", "project-plan"]);
    });
  });

  describe("serializeBrainPageToMarkdown & parseBrainPageFromMarkdown", () => {
    it("round-trips deterministically with gbrain-compatible YAML frontmatter", () => {
      const page = {
        slug: "architecture/shared-memory",
        title: "Shared Memory: Tier A & B",
        source: "org",
        pageType: "decision",
        tags: ["memory", "architecture"],
        pinned: true,
        status: "active" as const,
        revision: 4,
        updatedAt: "2026-12-01T10:00:00.000Z",
        updatedByPrincipalId: ALICE,
        bodyMd: "# Shared Memory\n\nUses [[tier-a]] and [[gbrain]].\n\n- Zero marginal token cost",
      };

      const md1 = serializeBrainPageToMarkdown(page);
      const md2 = serializeBrainPageToMarkdown(page);
      expect(md1).toBe(md2);
      expect(md1).toContain("slug: \"architecture/shared-memory\"");
      expect(md1).toContain("updated_by: \"00000000-0000-4000-8000-000000000010\"");

      const parsed = parseBrainPageFromMarkdown(md1);
      expect(parsed).toEqual({
        slug: "architecture/shared-memory",
        title: "Shared Memory: Tier A & B",
        source: "org",
        pageType: "decision",
        tags: ["memory", "architecture"],
        pinned: true,
        status: "active",
        revision: 4,
        updatedAt: "2026-12-01T10:00:00.000Z",
        updatedBy: ALICE,
        bodyMd: page.bodyMd,
        wikilinks: ["tier-a", "gbrain"],
      });

      // Re-serializing parsed page produces byte-identical Markdown
      expect(serializeBrainPageToMarkdown(parsed)).toBe(md1);
    });

    it("parses hand-written gbrain YAML frontmatter with multi-line tag lists", () => {
      const raw = [
        "---",
        "title: User Preferences",
        "source: org",
        "type: preference",
        "tags:",
        "  - style",
        "  - workflow",
        "pinned: true",
        "---",
        "",
        "Prefer concise bullet lists.",
      ].join("\n");

      const parsed = parseBrainPageFromMarkdown(raw);
      expect(parsed.slug).toBe("user-preferences");
      expect(parsed.tags).toEqual(["style", "workflow"]);
      expect(parsed.pinned).toBe(true);
      expect(parsed.bodyMd).toBe("Prefer concise bullet lists.");
    });
  });

  describe("exportBrainToMarkdownBundle & importMarkdownBundleToPages", () => {
    it("exports deterministic bundles and verifies digests on import", () => {
      const pages = [
        {
          slug: "prefs",
          title: "Agent Prefs",
          source: `agent/${ALICE}`,
          bodyMd: "Private notes.",
          revision: 2,
        },
        {
          slug: "architecture/overview",
          title: "Overview",
          source: "org",
          tags: ["core"],
          pinned: true,
          bodyMd: "Org overview linking [[prefs]].",
          revision: 1,
        },
      ];

      const bundleA = exportBrainToMarkdownBundle(pages, { exportedAt: "2026-12-01T00:00:00.000Z" });
      const bundleB = exportBrainToMarkdownBundle([...pages].reverse(), { exportedAt: "2026-12-01T00:00:00.000Z" });

      expect(bundleA.version).toBe(1);
      expect(bundleA.pageCount).toBe(2);
      expect(bundleA.digestSha256).toBe(bundleB.digestSha256);
      expect(bundleA.files.map((f) => f.path)).toEqual([
        `agent/${ALICE}/prefs.md`,
        "org/architecture/overview.md",
      ]);

      const imported = importMarkdownBundleToPages(bundleA);
      expect(imported).toHaveLength(2);
      expect(imported[0].source).toBe(`agent/${ALICE}`);
      expect(imported[1].source).toBe("org");
      expect(imported[1].pinned).toBe(true);
    });

    it("rejects tampered file sha256 or bundle digestSha256", () => {
      const bundle = exportBrainToMarkdownBundle([
        { slug: "note-a", title: "Note A", source: "org", bodyMd: "Original" },
      ]);
      const tamperedFile = {
        ...bundle,
        files: [{ ...bundle.files[0], content: bundle.files[0].content + "\nTampered" }],
      };
      expect(() => importMarkdownBundleToPages(tamperedFile)).toThrow(/SHA-256 mismatch/i);

      const tamperedBundleDigest = { ...bundle, digestSha256: "0".repeat(64) };
      expect(() => importMarkdownBundleToPages(tamperedBundleDigest)).toThrow(/digestSha256 mismatch/i);
    });
  });

  describe("detectSensitiveMemoryContent", () => {
    it("rejects private keys and known secret token prefixes", () => {
      const samples = [
        [["-----BEGIN ", "PRIVATE KEY-----\nMIIE...\n-----END ", "PRIVATE KEY-----"].join(""), "private_key"],
        [["-----BEGIN RSA ", "PRIVATE KEY-----\nabc"].join(""), "private_key"],
        ["aws_access_key_id = " + ["AKIA", "IOSFODNN7EXAMPLE"].join(""), "aws_access_key"],
        ["stripe=" + ["sk_live_", "51H1234567890abcdef1234"].join(""), "stripe_or_clerk_key"],
        ["clerk=" + ["sk_test_", "51H1234567890abcdef1234"].join(""), "stripe_or_clerk_key"],
        ["openai=" + ["sk-proj-", "abcdefghijklmnopqrstuvwxyz1234"].join(""), "openai_api_key"],
        ["openai2=" + ["sk-", "abcdefghijklmnopqrstuvwxyz1234"].join(""), "openai_api_key"],
        ["gh=" + ["ghp_", "1234567890abcdefghij1234567890abcdef"].join(""), "github_token"],
        ["gh2=" + ["github_pat_", "11ABCDEFG_0123456789abcdef0123456789"].join(""), "github_token"],
        ["slack=" + ["xoxb-", "123456789012-123456789012-abcdef"].join(""), "slack_token"],
        ["slack2=" + ["xoxp-", "123456789012-123456789012-abcdef"].join(""), "slack_token"],
        ["hivra1=" + ["hvra_otlp_v1", "eyJ2IjoxfQ", "c2ln"].join("."), "hivra_token"],
        ["hivra2=" + ["hvra_brain_v1", "eyJ2IjoxfQ", "c2ln"].join("."), "hivra_token"],
      ] as const;

      for (const [sample, expectedKind] of samples) {
        const res = detectSensitiveMemoryContent(sample);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.kind).toBe(expectedKind);
        }
      }
    });

    it("allows normal architecture notes and prose", () => {
      expect(
        detectSensitiveMemoryContent(
          "We use PostgreSQL full-text search with tsvector + GIN and Ed25519 keys stored on the agent box."
        )
      ).toEqual({ ok: true });
    });
  });
});
