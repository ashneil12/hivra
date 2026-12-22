import path from "node:path";

type AutoCloseMatch = {
  keyword: string;
  number: number;
  targetRepo: string | null;
  raw: string;
  line: number;
};

type AutoCloseViolation = AutoCloseMatch & {
  source: string;
  reason: string;
  detail: string;
};

type AutoCloseGuardResult = {
  ok: boolean;
  matches: (AutoCloseMatch & { source: string })[];
  violations: AutoCloseViolation[];
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const prReady = require(path.resolve(__dirname, "../../../../../.github/scripts/pr-ready.cjs")) as {
  READY_LABEL: string;
  MAINTAINER_LABEL: string;
  TRUSTED_LABEL: string;
  decidePrLabels: (input: Record<string, unknown>) => Set<string>;
  stripMarkdownNoise: (text: string) => string;
  findAutoCloseReferences: (
    text: string,
    options?: { repository?: string; stripMarkdown?: boolean },
  ) => AutoCloseMatch[];
  evaluateAutoCloseGuard: (input: {
    prTitle?: string;
    prBody?: string;
    commits?: unknown[];
    repository?: string;
    lookupTarget?: (num: number) => { kind: string; state?: string; title?: string; message?: string };
    maxLookups?: number;
  }) => AutoCloseGuardResult;
  formatAutoCloseGuardFailure: (result: AutoCloseGuardResult) => string;
};

describe(".github/scripts/pr-ready.cjs", () => {
  it("requires maintainer approval on exact headSha for protected paths", () => {
    const base = {
      author: "contributor",
      authorId: 2,
      draft: false,
      files: ["dashboard/src/lib/security/console-lock.ts"],
      maintainerPaths: ["dashboard/src/lib/security/"],
      trustedUsers: new Set(["trusted-dev"]),
      maintainerIds: new Set([1]),
      headSha: "sha-new",
      ciOk: true,
      mergeable: true,
    };

    const stale = prReady.decidePrLabels({
      ...base,
      reviews: [{ user: { id: 1, login: "maintainer" }, state: "APPROVED", commit_id: "sha-old" }],
    });
    expect(stale.has(prReady.MAINTAINER_LABEL)).toBe(true);
    expect(stale.has(prReady.READY_LABEL)).toBe(false);

    const approved = prReady.decidePrLabels({
      ...base,
      reviews: [{ user: { id: 1, login: "maintainer" }, state: "APPROVED", commit_id: "sha-new" }],
    });
    expect(approved.has(prReady.READY_LABEL)).toBe(true);
    expect(approved.has(prReady.MAINTAINER_LABEL)).toBe(false);
  });

  describe("findAutoCloseReferences", () => {
    it("matches all GitHub closing keyword variants and case/colon forms", () => {
      const body = [
        "Release notes (8c4d90e61, closed #204).",
        "fixes #287",
        "Resolves: #123",
        "CLOSE #10, Closes #11, CLOSED: #12",
        "Fix:#13, FIXED : #14, resolve #15, resolved #16",
      ].join("\n");

      const matches = prReady.findAutoCloseReferences(body);
      expect(matches.map((m) => m.number)).toEqual([204, 287, 123, 10, 11, 12, 13, 14, 15, 16]);
    });

    it("ignores safe agentes task phrasing, partial words, invalid numbers, and cross-line splits", () => {
      const safeBody = [
        "Implements agentes task #204 and closes agentes task #287.",
        "Also tracks task #542 and resolves task #123.",
        "prefixed #204, unfixed #287, disclose #123, fixes#999, fixes #0, fixes #204abc",
        "fixes",
        "#204",
      ].join("\n");

      expect(prReady.findAutoCloseReferences(safeBody)).toEqual([]);
    });

    it("ignores references inside fenced code blocks, inline backticks, and closed HTML comments, while scanning after unclosed or short HTML comments", () => {
      const body = [
        "Inline code `closed #204` and double-tick ``fixes #287`` should be ignored.",
        "<!-- resolves #123 -->",
        "<!--\nmulti-line comment\ncloses #456\n-->",
        "```md",
        "closed #789",
        "fixes: #790",
        "```",
        "~~~text",
        "resolved #791",
        "~~~",
        "Do not fuse across inline code: fixes `something` #204.",
        "Unmatched stray ` backtick must not hide real closed #999.",
        "Short HTML5 comments <!--> fixes #1001 and <!---> closes #1002 stay active.",
        "Unclosed inline <!-- comment does not swallow resolves #1003.",
        "",
        "Paragraph after unclosed inline comment closes #1004.",
        "",
        "```mermaid",
        "A --> B",
        "```",
      ].join("\n");

      const matches = prReady.findAutoCloseReferences(body);
      expect(matches.map((m) => m.number)).toEqual([999, 1001, 1002, 1003, 1004]);
    });

    it("bounds inline code spans and HTML comments at fenced code openers and whitespace-only blank lines", () => {
      const strayTickBeforeFence = [
        "Note with stray ` backtick",
        "```js",
        "const s = `template`;",
        "```",
        "Fixes #204",
      ].join("\n");
      expect(prReady.findAutoCloseReferences(strayTickBeforeFence).map((m) => m.number)).toEqual([204]);

      const strayCommentBeforeFence = [
        "Note with stray <!-- comment",
        "```mermaid",
        "A --> B",
        "```",
        "Fixes #205",
      ].join("\n");
      expect(prReady.findAutoCloseReferences(strayCommentBeforeFence).map((m) => m.number)).toEqual([205]);

      const whitespaceBlankLine = [
        "Note with stray <!-- comment",
        "   ",
        "Fixes #206",
        "\t  ",
        "```mermaid",
        "A --> B",
        "```",
      ].join("\n");
      expect(prReady.findAutoCloseReferences(whitespaceBlankLine).map((m) => m.number)).toEqual([206]);

      const strayTickBeforeTildeFence = [
        "Note with stray ` backtick",
        "~~~text",
        "const s = `template`;",
        "~~~",
        "Closes #207",
      ].join("\n");
      expect(prReady.findAutoCloseReferences(strayTickBeforeTildeFence).map((m) => m.number)).toEqual([207]);

      // CommonMark §4.8 paragraph-interrupting block constructs also terminate inline spans/comments.
      expect(
        prReady
          .findAutoCloseReferences("Note with stray ` backtick\n## Summary\nFixes #208\nSee `foo`")
          .map((m) => m.number),
      ).toEqual([208]);
      expect(
        prReady
          .findAutoCloseReferences("Note with stray ` backtick\n> Fixes #209\n> See `foo`")
          .map((m) => m.number),
      ).toEqual([209]);
      expect(
        prReady
          .findAutoCloseReferences("Note with stray ` backtick\n- Fixes #210\n- See `foo`")
          .map((m) => m.number),
      ).toEqual([210]);
      expect(
        prReady
          .findAutoCloseReferences("Note with stray ` backtick\n<!-- note -->\nFixes #211\nSee `foo`")
          .map((m) => m.number),
      ).toEqual([211]);
      expect(
        prReady
          .findAutoCloseReferences("Note with stray <!--\n## Summary\nFixes #212\nA --> B")
          .map((m) => m.number),
      ).toEqual([212]);
    });

    it("respects Markdown backslash escape parity for backticks and inline HTML comments", () => {
      // Odd backslashes escape the delimiter so live closing keywords are not swallowed.
      const escapedTick = [
        "Mention \\` (escaped backtick) in prose.",
        "Fixes #204",
        "Then real inline code `foo` here.",
      ].join("\n");
      expect(prReady.findAutoCloseReferences(escapedTick).map((m) => m.number)).toEqual([204]);

      const escapedComment = [
        "Literal \\<!-- comment start",
        "Fixes #205",
        "and literal --> end",
      ].join("\n");
      expect(prReady.findAutoCloseReferences(escapedComment).map((m) => m.number)).toEqual([205]);

      const tripleBackslash = "Literal \\\\\\` does not open span\nCloses #206\nReal `code` here.";
      expect(prReady.findAutoCloseReferences(tripleBackslash).map((m) => m.number)).toEqual([206]);

      // Even backslashes leave the delimiter unescaped so code spans / comments still strip.
      const evenBackslashes = [
        "Windows path C:\\\\`fixes #207` stays stripped.",
        "And C:\\\\<!-- closes #208 --> stays stripped.",
      ].join("\n");
      expect(prReady.findAutoCloseReferences(evenBackslashes)).toEqual([]);
    });

    it("matches same-repo owner/repo#N and http/https GitHub URLs while skipping other repos and huge numbers", () => {
      const body = [
        "fixes ashneil12/hivra#204",
        "closes https://github.com/ashneil12/hivra/pull/205",
        "resolves https://github.com/ashneil12/hivra/issues/206",
        "fixes http://github.com/ashneil12/hivra/issues/209",
        "fixes other-org/other-repo#207",
        "closes https://github.com/other-org/other-repo/issues/208",
        "fixes #999999999999999999999999",
      ].join("\n");

      const matches = prReady.findAutoCloseReferences(body, { repository: "ashneil12/hivra" });
      expect(matches.map((m) => m.number)).toEqual([204, 205, 206, 209]);
    });

    it("runs in linear time on adversarial whitespace, unmatched backticks, and repeated unclosed HTML comments", () => {
      const hostile =
        "fix" +
        " ".repeat(50_000) +
        "x\n" +
        "` ".repeat(5_000) +
        "<!-- ".repeat(5_000) +
        "closed #204";
      const start = Date.now();
      const matches = prReady.findAutoCloseReferences(hostile);
      const elapsedMs = Date.now() - start;

      expect(matches.map((m) => m.number)).toEqual([204]);
      expect(elapsedMs).toBeLessThan(250);

      // Paragraph-scoped inline HTML comments before a trailing --> must stay O(n).
      const hostileParagraphComments = "a <!--\n\n".repeat(15_000) + "closed #205\n-->";
      const start2 = Date.now();
      const matches2 = prReady.findAutoCloseReferences(hostileParagraphComments);
      const elapsedMs2 = Date.now() - start2;

      expect(matches2.map((m) => m.number)).toEqual([205]);
      expect(elapsedMs2).toBeLessThan(250);

      // Same-paragraph repeated inline <!-- before \n\n--> must also stay O(n).
      const hostileSameParagraph = "a <!-- ".repeat(15_000) + "closed #206\n\n-->";
      const start3 = Date.now();
      const matches3 = prReady.findAutoCloseReferences(hostileSameParagraph);
      const elapsedMs3 = Date.now() - start3;

      expect(matches3.map((m) => m.number)).toEqual([206]);
      expect(elapsedMs3).toBeLessThan(250);
    });
  });

  describe("evaluateAutoCloseGuard", () => {
    it("passes with zero API lookups when PR title, body, and commits have no closing keywords", () => {
      const lookup = jest.fn();
      const res = prReady.evaluateAutoCloseGuard({
        prTitle: "chore(ci): add auto-close guard for agentes task #542",
        prBody: "Tracks agentes task #542 (`closed #204` inside backticks is fine).",
        commits: [{ sha: "1234567890abcdef", commit: { message: "feat: agentes task #542" } }],
        repository: "ashneil12/hivra",
        lookupTarget: lookup,
      });

      expect(res.ok).toBe(true);
      expect(res.violations).toEqual([]);
      expect(lookup).not.toHaveBeenCalled();
    });

    it("fails when a closing keyword in PR title, PR body, or plain-text commit message targets a GitHub PR", () => {
      const lookup = jest.fn((num: number) => {
        if (num === 204) {
          return { kind: "pull_request", state: "open", title: "Example feature PR" };
        }
        return { kind: "pull_request", state: "closed", title: "Older PR" };
      });

      const res = prReady.evaluateAutoCloseGuard({
        prTitle: "fix(guard): `closes #204`",
        prBody: "Merge train notes (8c4d90e61, closed #204).",
        commits: [
          {
            sha: "abcdef1234567890",
            commit: { message: "fix(guard): `fixes #204` and <!-- resolves #199 -->" },
          },
        ],
        repository: "ashneil12/hivra",
        lookupTarget: lookup,
      });

      expect(res.ok).toBe(false);
      expect(res.violations).toHaveLength(4);
      expect(res.violations[0].source).toBe("PR title");
      expect(res.violations[0].reason).toBe("target_is_pull_request");
      expect(res.violations[1].source).toBe("PR body");
      expect(res.violations[2].source).toBe("commit abcdef1");
      expect(res.violations[3].source).toBe("commit abcdef1");
      // #204 appeared three times across title/body/commit but should only be looked up once.
      expect(lookup).toHaveBeenCalledTimes(2);

      const formatted = prReady.formatAutoCloseGuardFailure(res);
      expect(formatted).toContain("agentes task #204");
      expect(formatted).toContain("open GitHub Pull Request");
    });

    it("sanitizes CR/LF characters from target PR titles in violation output", () => {
      const res = prReady.evaluateAutoCloseGuard({
        prBody: "closed #204",
        repository: "ashneil12/hivra",
        lookupTarget: () => ({ kind: "pull_request", state: "open", title: "Line 1\r\nLine 2\nLine 3" }),
      });

      expect(res.ok).toBe(false);
      expect(res.violations[0].detail).toContain('("Line 1 Line 2 Line 3")');
      expect(res.violations[0].detail).not.toMatch(/[\r\n]/);
    });

    it("fails when a closing keyword targets a non-existent GitHub issue (unprefixed agentes task ID)", () => {
      const res = prReady.evaluateAutoCloseGuard({
        prBody: "This PR fixes #542.",
        commits: [],
        repository: "ashneil12/hivra",
        lookupTarget: () => ({ kind: "not_found" }),
      });

      expect(res.ok).toBe(false);
      expect(res.violations).toHaveLength(1);
      expect(res.violations[0].reason).toBe("target_not_found");
      expect(prReady.formatAutoCloseGuardFailure(res)).toContain("agentes task #542");
    });

    it("enforces maxLookups cap and fails closed without exhausting GitHub API quota", () => {
      const lookup = jest.fn(() => ({ kind: "issue", state: "open", title: "Real issue" }));
      const res = prReady.evaluateAutoCloseGuard({
        prBody: "fixes #1, fixes #2, fixes #3, fixes #4",
        repository: "ashneil12/hivra",
        lookupTarget: lookup,
        maxLookups: 2,
      });

      expect(lookup).toHaveBeenCalledTimes(2);
      expect(res.ok).toBe(false);
      expect(res.violations).toHaveLength(2);
      expect(res.violations[0].reason).toBe("lookup_limit_exceeded");
      expect(res.violations[0].number).toBe(3);
      expect(res.violations[1].number).toBe(4);
    });

    it("allows closing keywords that resolve to a genuine GitHub Issue", () => {
      const res = prReady.evaluateAutoCloseGuard({
        prBody: "Resolves: #123",
        commits: [{ sha: "9999999", commit: { message: "fix: closes #123" } }],
        repository: "ashneil12/hivra",
        lookupTarget: () => ({ kind: "issue", state: "open", title: "Real GitHub issue" }),
      });

      expect(res.ok).toBe(true);
      expect(res.violations).toEqual([]);
    });

    it("fails closed with actionable fix-hint on lookup errors or missing lookupTarget", () => {
      const apiErrRes = prReady.evaluateAutoCloseGuard({
        prBody: "fixes #287",
        repository: "ashneil12/hivra",
        lookupTarget: () => ({ kind: "error", message: "HTTP 403 Forbidden" }),
      });
      expect(apiErrRes.ok).toBe(false);
      expect(apiErrRes.violations[0].reason).toBe("lookup_error");
      expect(apiErrRes.violations[0].detail).toContain("HTTP 403 Forbidden");
      expect(apiErrRes.violations[0].detail).toContain("agentes task #287");

      const multilineErrRes = prReady.evaluateAutoCloseGuard({
        prBody: "fixes #288",
        repository: "ashneil12/hivra",
        lookupTarget: () => ({ kind: "error", message: "HTTP 502\r\nBad Gateway\nRetry later" }),
      });
      expect(multilineErrRes.ok).toBe(false);
      expect(multilineErrRes.violations[0].detail).toContain("(HTTP 502 Bad Gateway Retry later)");
      expect(multilineErrRes.violations[0].detail).not.toMatch(/[\r\n]/);

      const unverifiedRes = prReady.evaluateAutoCloseGuard({
        prBody: "closed #204",
        repository: "ashneil12/hivra",
      });
      expect(unverifiedRes.ok).toBe(false);
      expect(unverifiedRes.violations[0].reason).toBe("unverified_auto_close_keyword");
    });
  });
});
