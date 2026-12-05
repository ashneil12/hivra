#!/usr/bin/env node
"use strict";

const READY_LABEL = "ready to merge";
const MAINTAINER_LABEL = "needs a maintainer";
const TRUSTED_LABEL = "trusted";

function parseListFile(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*/, "").trim())
    .filter(Boolean);
}

function decidePrLabels({
  author,
  authorId,
  draft,
  files,
  maintainerPaths,
  trustedUsers,
  maintainerIds,
  reviews,
  headSha,
  ciOk,
  mergeable,
}) {
  const touchesMaintainerPath = files.some((file) =>
    maintainerPaths.some((p) => (p.endsWith("/") ? file.startsWith(p) : file === p)),
  );

  const lastReviewByUser = new Map();
  for (const review of reviews || []) {
    if (!review.user || review.state === "COMMENTED" || review.state === "PENDING") continue;
    lastReviewByUser.set(review.user.id, review);
  }
  const standing = [...lastReviewByUser.values()].filter((r) => r.user.id !== authorId);
  const currentApprovals = standing.filter((r) => r.state === "APPROVED" && r.commit_id === headSha);
  const maintainerApproved = currentApprovals.some((r) => maintainerIds.has(r.user.id));
  const trustedApproved = currentApprovals.some((r) => trustedUsers.has(String(r.user.login || "").toLowerCase()));
  const changesRequested = standing.some(
    (r) =>
      r.state === "CHANGES_REQUESTED" &&
      (maintainerIds.has(r.user.id) || trustedUsers.has(String(r.user.login || "").toLowerCase())),
  );

  const isTrustedAuthor = trustedUsers.has(String(author || "").toLowerCase());
  const reviewed = touchesMaintainerPath
    ? maintainerApproved
    : isTrustedAuthor || trustedApproved || maintainerApproved;

  const labels = new Set();
  if (isTrustedAuthor) labels.add(TRUSTED_LABEL);
  if (draft) return labels;
  if (touchesMaintainerPath && !maintainerApproved) labels.add(MAINTAINER_LABEL);
  if (reviewed && ciOk && mergeable !== false && !changesRequested) labels.add(READY_LABEL);
  return labels;
}

module.exports = {
  READY_LABEL,
  MAINTAINER_LABEL,
  TRUSTED_LABEL,
  parseListFile,
  decidePrLabels,
};
