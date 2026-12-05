import path from "node:path";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const prReady = require(path.resolve(__dirname, "../../../../../.github/scripts/pr-ready.cjs")) as {
  READY_LABEL: string;
  MAINTAINER_LABEL: string;
  TRUSTED_LABEL: string;
  decidePrLabels: (input: Record<string, unknown>) => Set<string>;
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
});
