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
  stripHtmlComments: (text: string) => string;
  isDocsOnlyFiles: (files: unknown, changedFileCount?: number) => boolean;
  isReleaseOrBacksyncPr: (input?: {
    baseRef?: string;
    headRef?: string;
    prTitle?: string;
    isSameRepo?: boolean;
  }) => boolean;
  evaluatePreflightAttestationGuard: (input?: {
    draft?: boolean;
    author?: string;
    prTitle?: string;
    prBody?: string;
    baseRef?: string;
    headRef?: string;
    files?: string[];
    changedFileCount?: number;
    isSameRepo?: boolean;
  }) => { ok: boolean; skipped: boolean; reason: string; detail?: string };
  parsePreflightAttestationLine: (
    rawLine: string,
  ) => { kind: "pass" | "fail" | "na"; reason?: string } | null;
  formatPreflightAttestationFailure: (result: { ok: boolean; reason: string; detail?: string }) => string;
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
        "fixes hivra-cloud/hivra#204",
        "closes https://github.com/hivra-cloud/hivra/pull/205",
        "resolves https://github.com/hivra-cloud/hivra/issues/206",
        "fixes http://github.com/hivra-cloud/hivra/issues/209",
        "fixes other-org/other-repo#207",
        "closes https://github.com/other-org/other-repo/issues/208",
        "fixes #999999999999999999999999",
      ].join("\n");

      const matches = prReady.findAutoCloseReferences(body, { repository: "hivra-cloud/hivra" });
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
        repository: "hivra-cloud/hivra",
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
        repository: "hivra-cloud/hivra",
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
        repository: "hivra-cloud/hivra",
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
        repository: "hivra-cloud/hivra",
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
        repository: "hivra-cloud/hivra",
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
        repository: "hivra-cloud/hivra",
        lookupTarget: () => ({ kind: "issue", state: "open", title: "Real GitHub issue" }),
      });

      expect(res.ok).toBe(true);
      expect(res.violations).toEqual([]);
    });

    it("fails closed with actionable fix-hint on lookup errors or missing lookupTarget", () => {
      const apiErrRes = prReady.evaluateAutoCloseGuard({
        prBody: "fixes #287",
        repository: "hivra-cloud/hivra",
        lookupTarget: () => ({ kind: "error", message: "HTTP 403 Forbidden" }),
      });
      expect(apiErrRes.ok).toBe(false);
      expect(apiErrRes.violations[0].reason).toBe("lookup_error");
      expect(apiErrRes.violations[0].detail).toContain("HTTP 403 Forbidden");
      expect(apiErrRes.violations[0].detail).toContain("agentes task #287");

      const multilineErrRes = prReady.evaluateAutoCloseGuard({
        prBody: "fixes #288",
        repository: "hivra-cloud/hivra",
        lookupTarget: () => ({ kind: "error", message: "HTTP 502\r\nBad Gateway\nRetry later" }),
      });
      expect(multilineErrRes.ok).toBe(false);
      expect(multilineErrRes.violations[0].detail).toContain("(HTTP 502 Bad Gateway Retry later)");
      expect(multilineErrRes.violations[0].detail).not.toMatch(/[\r\n]/);

      const unverifiedRes = prReady.evaluateAutoCloseGuard({
        prBody: "closed #204",
        repository: "hivra-cloud/hivra",
      });
      expect(unverifiedRes.ok).toBe(false);
      expect(unverifiedRes.violations[0].reason).toBe("unverified_auto_close_keyword");
    });
  });

  describe("evaluatePreflightAttestationGuard", () => {
    it("fails closed when a non-draft code PR omits Preflight: PASS or hides it in an HTML comment", () => {
      const missing = prReady.evaluatePreflightAttestationGuard({
        draft: false,
        author: "dev-user",
        prTitle: "feat(memory): memory v2",
        prBody: "## Summary\nAdds memory v2.\n",
        baseRef: "canary",
        headRef: "feat/hivra-memory-v2",
        files: ["services/hivra-cli/test/memory-v2.test.mjs"],
      });
      expect(missing.ok).toBe(false);
      expect(missing.reason).toBe("missing_preflight_pass");
      const msg = prReady.formatPreflightAttestationFailure(missing);
      expect(msg).toContain("cd dashboard && npm run preflight");
      expect(msg).toContain("standalone line");
      expect(msg).toContain("\nPreflight: PASS\n");

      const commentSpoof = prReady.evaluatePreflightAttestationGuard({
        draft: false,
        author: "dev-user",
        prTitle: "feat(memory): memory v2",
        prBody: "<!-- Preflight: PASS -->\n## Summary\nNo preflight run.",
        baseRef: "canary",
        headRef: "feat/hivra-memory-v2",
        files: ["services/hivra-cli/src/local-memory.mjs"],
      });
      expect(commentSpoof.ok).toBe(false);
      expect(commentSpoof.reason).toBe("missing_preflight_pass");

      const inlineProseMention = prReady.evaluatePreflightAttestationGuard({
        draft: false,
        author: "dev-user",
        prTitle: "feat(memory): memory v2",
        prBody: "TODO: run Preflight: PASS before merging.",
        baseRef: "canary",
        headRef: "feat/hivra-memory-v2",
        files: ["services/hivra-cli/src/local-memory.mjs"],
      });
      expect(inlineProseMention.ok).toBe(false);
      expect(inlineProseMention.reason).toBe("missing_preflight_pass");
    });

    it("fails closed on Preflight: FAIL (even if Preflight: PASS also appears) and rejects Preflight: N/A on feature PRs", () => {
      const failed = prReady.evaluatePreflightAttestationGuard({
        draft: false,
        author: "dev-user",
        prTitle: "feat: something",
        prBody: "Preflight: PASS\nPreflight: FAIL (10 passed, 1 failed, 0 skipped)\n",
        baseRef: "canary",
        headRef: "feat/something",
        files: ["dashboard/src/app/page.tsx"],
      });
      expect(failed.ok).toBe(false);
      expect(failed.reason).toBe("preflight_failed_in_body");

      const naOnFeature = prReady.evaluatePreflightAttestationGuard({
        draft: false,
        author: "dev-user",
        prTitle: "feat: new endpoint",
        prBody: "Preflight: N/A (skipped locally)",
        baseRef: "canary",
        headRef: "feat/new-endpoint",
        files: ["dashboard/src/app/api/foo/route.ts"],
      });
      expect(naOnFeature.ok).toBe(false);
      expect(naOnFeature.reason).toBe("na_not_allowed_for_non_release_pr");
    });

    it("passes when non-draft code PR includes valid Preflight: PASS formatting (plain, bullet, stacked wrappers, or command-prefixed bullets)", () => {
      const bodies = [
        "Preflight: PASS",
        "Preflight: PASS (12 passed, 0 failed, 0 skipped)",
        "Preflight: PASS.",
        "Preflight: PASS ✅",
        "Preflight: PASS via `cd dashboard && npm run preflight`",
        "## Preflight: PASS",
        "- **Preflight:** PASS",
        "- [x] Preflight: PASS",
        "- [x] **Preflight:** `PASS` — `cd dashboard && npm run preflight`",
        "`Preflight: PASS`",
        // Exact PR #244, #275, #284 stacked-wrapper and command-prefixed bullet lines
        "**`Preflight: PASS`**",
        "**`Preflight: PASS (16 passed, 0 failed, 0 skipped)`**",
        "- **`Preflight: PASS (15 passed, 0 failed, 1 skipped)`**",
        "- **`cd dashboard && npm run preflight`:** **`Preflight: PASS (16 passed, 0 failed, 0 skipped)`**",
        "- `cd dashboard && npm run preflight` — `Preflight: PASS (16 passed, 0 failed, 0 skipped)`",
        "- `cd dashboard && npm run preflight -- --base origin/canary` -> `Preflight: PASS`",
        "- **`npm run preflight`:** `Preflight: PASS`",
        "```html\n<!-- example\n```\n\nPreflight: PASS\n\n```html\n-->\n```",
      ];
      for (const prBody of bodies) {
        const res = prReady.evaluatePreflightAttestationGuard({
          draft: false,
          author: "dev-user",
          prTitle: "fix(cli): test fix",
          prBody,
          baseRef: "canary",
          headRef: "agentes/sam/fix-test",
          files: ["services/hivra-cli/src/local-memory.mjs"],
        });
        expect(res).toEqual({ ok: true, skipped: false, reason: "preflight_pass_attested" });
      }

      // Stacked-wrapper and command-prefixed Preflight: FAIL (including `->`) must still fail closed.
      for (const failBody of [
        "**`Preflight: FAIL (15 passed, 1 failed, 0 skipped)`**",
        "- **`cd dashboard && npm run preflight`:** **`Preflight: FAIL (15 passed, 1 failed, 0 skipped)`**",
        "- `npm run preflight` -> `Preflight: FAIL`",
      ]) {
        const res = prReady.evaluatePreflightAttestationGuard({
          draft: false,
          prBody: failBody,
          files: ["dashboard/src/app/page.tsx"],
        });
        expect(res.ok).toBe(false);
        expect(res.reason).toBe("preflight_failed_in_body");
      }

      // Unchecked task box, fenced code blocks, prose spoofs, missing command boundary,
      // unclosed block-level HTML comment, and blockquoted/list-nested HTML comments must fail closed.
      const spoofs = [
        "- [ ] Preflight: PASS",
        "npm run preflight failed locally so I still need Preflight: PASS",
        "npm run preflight-broken: Preflight: PASS",
        "```text\nPreflight: PASS (11 passed, 0 failed, 1 skipped)\n```",
        "```bash\necho 'Preflight: PASS'\n```",
        "~~~\nPreflight: PASS\n~~~",
        "## Summary\nForgot preflight\n\n<!--\nPreflight: PASS",
        "> <!--\n> Preflight: PASS\n> -->",
        "> <!--\n> Preflight: PASS",
        "> > <!--\n> > Preflight: PASS\n> > -->",
        "- <!--\n  - Preflight: PASS\n  -->",
        "- <!--\n  - Preflight: PASS",
      ];
      for (const prBody of spoofs) {
        expect(
          prReady.evaluatePreflightAttestationGuard({
            draft: false,
            prBody,
            files: ["dashboard/src/app/page.tsx"],
          }).ok,
        ).toBe(false);
      }
    });

    it("cleanly handles draft, automated bot, docs-only, direct canary<->main promotions, and release/back-sync N/A PRs", () => {
      expect(
        prReady.evaluatePreflightAttestationGuard({
          draft: true,
          prBody: "",
          files: ["dashboard/src/app/page.tsx"],
        }),
      ).toEqual({ ok: true, skipped: true, reason: "draft_pr" });

      expect(
        prReady.evaluatePreflightAttestationGuard({
          draft: false,
          author: "dependabot[bot]",
          prBody: "Bumps dep",
          files: ["dashboard/package.json"],
        }),
      ).toEqual({ ok: true, skipped: true, reason: "automated_bot_pr" });

      expect(
        prReady.evaluatePreflightAttestationGuard({
          draft: false,
          author: "dev-user",
          prTitle: "Release Train 5",
          prBody: "",
          baseRef: "main",
          headRef: "canary",
          files: ["dashboard/src/app/page.tsx"],
        }),
      ).toEqual({ ok: true, skipped: true, reason: "branch_promotion_pr" });

      expect(
        prReady.evaluatePreflightAttestationGuard({
          draft: false,
          author: "dev-user",
          prTitle: "docs: update status",
          prBody: "Updates STATUS.md",
          baseRef: "canary",
          headRef: "docs/update-status",
          files: ["docs/STATUS.md", "README.md"],
        }),
      ).toEqual({ ok: true, skipped: true, reason: "docs_only_pr" });

      // Empty files list must NOT be treated as docs-only (fail closed).
      expect(
        prReady.evaluatePreflightAttestationGuard({
          draft: false,
          author: "dev-user",
          prTitle: "docs: empty file list",
          prBody: "",
          baseRef: "canary",
          headRef: "docs/empty",
          files: [],
        }).ok,
      ).toBe(false);

      // Fork PRs from fork:main -> canary must NOT bypass as branch_promotion_pr or release N/A.
      expect(
        prReady.evaluatePreflightAttestationGuard({
          draft: false,
          author: "external-user",
          prTitle: "feat: external contribution",
          prBody: "",
          baseRef: "canary",
          headRef: "main",
          isSameRepo: false,
          files: ["dashboard/src/app/page.tsx"],
        }).ok,
      ).toBe(false);

      // Truncated file lists (>3000 files, or >=3000 when changedFileCount is omitted on
      // pull_request_review events) must NOT qualify as docs_only_pr.
      expect(
        prReady.evaluatePreflightAttestationGuard({
          draft: false,
          author: "dev-user",
          prTitle: "docs: huge PR",
          prBody: "",
          baseRef: "canary",
          headRef: "docs/huge",
          files: ["docs/STATUS.md"],
          changedFileCount: 3001,
        }).ok,
      ).toBe(false);

      expect(
        prReady.evaluatePreflightAttestationGuard({
          draft: false,
          author: "dev-user",
          prTitle: "docs: capped pull_request_review file list",
          prBody: "",
          baseRef: "canary",
          headRef: "docs/capped",
          files: Array.from({ length: 3000 }, (_, idx) => `docs/file-${idx}.md`),
          changedFileCount: undefined,
        }).ok,
      ).toBe(false);

      // Whitespace-only Preflight: N/A reasons must fail closed even on release PRs.
      for (const blankNaBody of ["Preflight: N/A (   )", "Preflight: N/A -    ", "Preflight: N/A (ok)"]) {
        expect(
          prReady.evaluatePreflightAttestationGuard({
            draft: false,
            author: "dev-user",
            prTitle: "chore(canary): back-sync #287 from main",
            prBody: blankNaBody,
            baseRef: "canary",
            headRef: "agentes/devon/backsync-287-to-canary",
            isSameRepo: true,
            files: ["dashboard/src/app/enterprise/page.tsx"],
          }).ok,
        ).toBe(false);
      }

      // Generic chore(canary): feature title must NOT qualify for Preflight: N/A.
      expect(
        prReady.evaluatePreflightAttestationGuard({
          draft: false,
          author: "dev-user",
          prTitle: "chore(canary): refactor billing",
          prBody: "Preflight: N/A (not a release)",
          baseRef: "canary",
          headRef: "feat/refactor-billing",
          isSameRepo: true,
          files: ["dashboard/src/lib/billing/index.ts"],
        }).ok,
      ).toBe(false);

      // Release-train / back-sync PRs may use Preflight: N/A (<reason>).
      expect(
        prReady.evaluatePreflightAttestationGuard({
          draft: false,
          author: "dev-user",
          prTitle: "chore(canary): back-sync #287 from main",
          prBody: "Preflight: N/A (byte-for-byte back-sync of main commit)",
          baseRef: "canary",
          headRef: "agentes/devon/backsync-287-to-canary",
          isSameRepo: true,
          files: ["dashboard/src/app/enterprise/page.tsx"],
        }),
      ).toEqual({ ok: true, skipped: false, reason: "release_or_backsync_na_attested" });
    });

    it("strips adversarial repeated HTML comments and long command-prefix whitespace in linear time", () => {
      const hostile = "a <!-- ".repeat(15_000) + "\n\nPreflight: PASS\n-->";
      const start = Date.now();
      const res = prReady.evaluatePreflightAttestationGuard({
        draft: false,
        author: "dev-user",
        prTitle: "fix: perf",
        prBody: hostile,
        baseRef: "canary",
        headRef: "fix/perf",
        files: ["dashboard/src/app/page.tsx"],
      });
      const elapsedMs = Date.now() - start;
      expect(res.ok).toBe(true);
      expect(elapsedMs).toBeLessThan(250);

      const hostileCmdLine = "npm run preflight" + " ".repeat(40_000);
      const start2 = Date.now();
      const res2 = prReady.parsePreflightAttestationLine(hostileCmdLine);
      const elapsedMs2 = Date.now() - start2;
      expect(res2).toBeNull();
      expect(elapsedMs2).toBeLessThan(250);
    });

    it("fails closed on multi-line inline backtick spans attempting to spoof Preflight: PASS", () => {
      const res = prReady.evaluatePreflightAttestationGuard({
        draft: false,
        author: "dev-user",
        prTitle: "fix: api",
        prBody: "Please ignore `foo\nPreflight: PASS`",
        baseRef: "canary",
        headRef: "fix/api",
        files: ["dashboard/src/app/page.tsx"],
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe("missing_preflight_pass");
    });
  });
});
