import fs from "fs";
import path from "path";

import { BLOG_ARTICLES, BLOG_ARTICLES_LIST } from "@/lib/blog-data";
import { DOCS } from "@/lib/docs/registry";
import { generateStaticParams as featureParams } from "@/app/features/[slug]/page";
import { generateStaticParams as compareParams } from "@/app/compare/[slug]/page";

import { CUTOVER_BLOG_SLUGS } from "./cutover-slugs";

// Routes other cutover work adds. Blog links may point at these; anything else
// must already exist in this app.
const PORTED_AGENT_SLUGS = ["hermes", "claude-code", "codex", "aeon", "openclaw", "agent-zero"];
const PORTED_TOOL_SLUGS = [
  "agent-preflight",
  "agent-survival-check",
  "agent-webhook-debugger",
  "agents-md-generator",
  "ai-agent-hosting-cost-calculator",
  "claude-code-limit-reset-calculator",
  "claude-code-permissions-check",
  "claude-code-plan-calculator",
  "codex-pricing-calculator",
  "headless-agent-daemon-builder",
  "keep-mac-awake",
  "mac-mini-vs-cloud-cost",
  "prompt-cache-auditor",
  "subagent-cost-simulator",
  "tmux-cheat-sheet",
];

const APP_ROOT = path.join(__dirname, "..", "..", "..", "app");

function staticRouteExists(pathname: string): boolean {
  if (pathname === "/") return true;
  const dir = path.join(APP_ROOT, ...pathname.split("/").filter(Boolean));
  return fs.existsSync(path.join(dir, "page.tsx")) || fs.existsSync(path.join(dir, "route.ts"));
}

function internalLinks(copy: string): string[] {
  return [...copy.matchAll(/\]\((\/[^)\s]*)\)/g)].map((match) => match[1]);
}

function resolvesInternally(href: string, featureSlugs: Set<string>, compareSlugs: Set<string>): boolean {
  const [pathname] = href.split(/[?#]/);
  const segments = pathname.split("/").filter(Boolean);
  if (segments[0] === "blog" && segments.length === 2) return segments[1] in BLOG_ARTICLES;
  if (segments[0] === "features" && segments.length === 2) return featureSlugs.has(segments[1]);
  if (segments[0] === "compare" && segments.length === 2) return compareSlugs.has(segments[1]);
  if (segments[0] === "agents" && segments.length === 2) return PORTED_AGENT_SLUGS.includes(segments[1]);
  if (segments[0] === "tools" && segments.length === 2) return PORTED_TOOL_SLUGS.includes(segments[1]);
  if (segments[0] === "docs" && segments.length === 1) return true;
  if (segments[0] === "docs" && segments.length === 2) return segments[1] in DOCS;
  if (pathname === "/pricing") return true;
  return staticRouteExists(pathname);
}

describe("blog registry", () => {
  it("registers every cutover post under its own slug", () => {
    for (const slug of CUTOVER_BLOG_SLUGS) {
      expect(BLOG_ARTICLES[slug]).toBeDefined();
      expect(BLOG_ARTICLES[slug].slug).toBe(slug);
    }
  });

  it("keys every article by its own slug, with unique slugs and titles", () => {
    for (const [key, article] of Object.entries(BLOG_ARTICLES)) {
      expect(article.slug).toBe(key);
    }
    const slugs = BLOG_ARTICLES_LIST.map((article) => article.slug);
    const titles = BLOG_ARTICLES_LIST.map((article) => article.title);
    const metaTitles = BLOG_ARTICLES_LIST.map((article) => article.metaTitle ?? article.title);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(new Set(titles).size).toBe(titles.length);
    expect(new Set(metaTitles).size).toBe(metaTitles.length);
    expect(BLOG_ARTICLES_LIST).toHaveLength(Object.keys(BLOG_ARTICLES).length);
  });

  it("keeps an article module file for every registered slug", () => {
    for (const slug of Object.keys(BLOG_ARTICLES)) {
      expect(fs.existsSync(path.join(__dirname, "..", "articles", `${slug}.ts`))).toBe(true);
    }
  });

  it("carries real ISO dates, modified on or after publication and not in the future", () => {
    const now = Date.now();
    for (const article of BLOG_ARTICLES_LIST) {
      expect(article.publishedDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(article.lastModified).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      const published = new Date(article.publishedDate).getTime();
      const modified = new Date(article.lastModified).getTime();
      expect(modified).toBeGreaterThanOrEqual(published);
      expect(modified).toBeLessThanOrEqual(now);
    }
  });

  it("never puts the brand suffix in a title: the root title template adds it", () => {
    for (const article of BLOG_ARTICLES_LIST) {
      expect(article.title).not.toMatch(/\|\s*Hivra/);
      expect(article.metaTitle ?? "").not.toMatch(/\|\s*Hivra/);
    }
  });

  it("gives the cutover posts search titles and descriptions that fit a results page", () => {
    for (const slug of CUTOVER_BLOG_SLUGS) {
      const article = BLOG_ARTICLES[slug];
      expect((article.metaTitle ?? article.title).length).toBeLessThanOrEqual(55);
      expect(article.metaDescription.length).toBeLessThanOrEqual(155);
      expect(article.faqs.length).toBeGreaterThan(0);
    }
  });

  // Every article, not only the cutover set: a short answer that stands alone,
  // a search title and description that fit a results page, and no dashes.
  it("gives every article a 40 to 60 word short answer, a search title within 58 characters and a description within 155", () => {
    const wrong: string[] = [];
    for (const article of BLOG_ARTICLES_LIST) {
      const words = (article.shortAnswer ?? "").trim().split(/\s+/).filter(Boolean).length;
      if (words < 40 || words > 60) wrong.push(`${article.slug}: short answer is ${words} words`);
      if ((article.metaTitle ?? article.title).length > 58) wrong.push(`${article.slug}: metaTitle over 58`);
      if (article.metaDescription.length > 155) wrong.push(`${article.slug}: metaDescription over 155`);
      if (article.metaDescription.length < 70) wrong.push(`${article.slug}: metaDescription under 70`);
    }
    expect(wrong).toEqual([]);
  });

  it("writes every article without em or en dashes", () => {
    const withDashes = BLOG_ARTICLES_LIST.filter((article) => /[\u2013\u2014]/.test(JSON.stringify(article))).map((article) => article.slug);
    expect(withDashes).toEqual([]);
  });

  // cursor-vs-claude-code shipped "${ENTRY_PLAN_PRICE}" as literal text from a plain-quoted string.
  // Shell expansions with an operator inside code blocks (for example "${ANTHROPIC_API_KEY:+set}") are fine.
  it("never stamps a read-on or checked-on date into article copy (Ash voice rule, 2026-10-06)", () => {
    // Default is no date. Where freshness matters (prices), say "as of October 2026" in plain words.
    const MONTH = "(?:January|February|March|April|May|June|July|August|September|October|November|December)";
    const stamp = new RegExp(`\\((?:read|checked)\\b|\\b(?:read|re-read|checked|last checked)(?: \\w+){0,3} (?:on )?\\d{1,2} ${MONTH} 20\\d\\d|(?<!when we )\\blast checked\\b`, "i");
    const stamped = BLOG_ARTICLES_LIST.filter((article) => stamp.test(JSON.stringify(article))).map((article) => article.slug);
    expect(stamped).toEqual([]);
  });

  it("never prints a raw template placeholder in article copy", () => {
    // Code spans and fenced blocks are skipped: guides quote shell and .mcp.json variable syntax such as ${VAR} on purpose.
    const withoutCode = (article: unknown) =>
      JSON.stringify(article).replace(/```[\s\S]*?```/g, "").replace(/`[^`]*`/g, "");
    const leaky = BLOG_ARTICLES_LIST.filter((article) => /\$\{[A-Za-z_][\w.]*\}/.test(withoutCode(article))).map((article) => article.slug);
    expect(leaky).toEqual([]);
  });

  it("writes the cutover posts without em or en dashes", () => {
    for (const slug of CUTOVER_BLOG_SLUGS) {
      expect(JSON.stringify(BLOG_ARTICLES[slug])).not.toMatch(/[\u2013\u2014]/);
    }
  });

  // Headings render as plain text in the page and its contents list, so markdown there shows up literally.
  it("writes section headings as plain text, without inline markdown", () => {
    const marked = BLOG_ARTICLES_LIST.flatMap((article) =>
      article.sections
        .filter(({ heading }) => /[`*_]|\]\(/.test(heading))
        .map(({ heading }) => `${article.slug}: ${heading}`),
    );
    expect(marked).toEqual([]);
  });

  it("numbers route headings to match the count the short answer gives", () => {
    const COUNTS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7 };
    const mismatched: string[] = [];
    for (const article of BLOG_ARTICLES_LIST) {
      const routes = article.sections.map(({ heading }) => /^Route (\d+):/.exec(heading)?.[1]).filter(Boolean).map(Number);
      if (routes.length === 0) continue;
      const word = /\b(two|three|four|five|six|seven) (?:ways|routes)\b/i.exec(article.shortAnswer ?? "")?.[1]?.toLowerCase();
      const expected = routes.map((_, index) => index + 1);
      if (!word || COUNTS[word] !== routes.length || routes.join() !== expected.join()) {
        mismatched.push(`${article.slug}: short answer says ${word ?? "no count"}, headings number ${routes.join(", ")}`);
      }
    }
    expect(mismatched).toEqual([]);
  });

  it("links only to routes that exist or that the cutover adds", () => {
    const featureSlugs = new Set(featureParams().map(({ slug }) => slug));
    const compareSlugs = new Set(compareParams().map(({ slug }) => slug));
    const broken: string[] = [];
    for (const article of BLOG_ARTICLES_LIST) {
      const hrefs = [
        ...article.sections.flatMap((section) => section.paragraphs.flatMap(internalLinks)),
        ...article.relatedArticles.map(({ slug }) => `/blog/${slug}`),
        ...(article.relatedFeatures ?? []).map(({ slug }) => `/features/${slug}`),
        ...(article.relatedComparisons ?? []).map(({ slug }) => `/compare/${slug}`),
      ];
      for (const href of hrefs) {
        if (!resolvesInternally(href, featureSlugs, compareSlugs)) broken.push(`${article.slug} -> ${href}`);
      }
      expect(article.relatedArticles.map(({ slug }) => slug)).not.toContain(article.slug);
    }
    expect(broken).toEqual([]);
  });
});
