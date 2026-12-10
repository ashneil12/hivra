import { scrubSecretsFromText } from "../../../hivra-agent-link/src/capture-hook.mjs";

export function buildSharedMemoryHandoffPayload({
  moveId,
  runtime,
  direction,
  gitBranch,
  gitHeadSha,
  changedFiles = [],
  summary = "",
} = {}) {
  const shortId = String(moveId || "move").slice(0, 8);
  const slug = `workflows/move-${shortId}`;
  const title = `Session Move (${direction === "cloud_to_local" ? "Cloud -> Local" : "Local -> Cloud"}) — ${runtime}`;
  const bodyLines = [
    `- **Move ID:** \`${moveId}\``,
    `- **Runtime:** ${runtime}`,
    `- **Direction:** ${direction}`,
    ...(gitBranch ? [`- **Branch:** \`${gitBranch}\` (${gitHeadSha ? gitHeadSha.slice(0, 10) : "unknown"})`] : []),
    ...(changedFiles.length > 0
      ? ["", "### Changed Files", ...changedFiles.slice(0, 40).map((f) => `- \`${f}\``) ]
      : []),
    ...(summary ? ["", "### Active Context", scrubSecretsFromText(summary)] : []),
  ];
  return {
    slug,
    title,
    body_md: bodyLines.join("\n"),
    status: "open",
    memory_scope: "ephemeral",
    from_agent: runtime,
  };
}
