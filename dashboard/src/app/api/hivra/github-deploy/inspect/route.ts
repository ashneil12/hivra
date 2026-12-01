// Inspect a public GitHub repository URL and return a detected, hardened
// Hivra container deployment spec (docker-web / docker-stack) plus license info.
//
// Security invariants:
//   - Requires signed-in Clerk user + same-origin mutation + strict JSON + rate limit.
//   - Only talks to https://api.github.com and https://raw.githubusercontent.com
//     with strict owner/repo validation (no arbitrary URL fetches / SSRF).
//   - Bounded response sizes and timeouts; never executes upstream code.

export const runtime = "nodejs";
export const maxDuration = 30;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
  readBoundedJson,
} from "@/app/api/infrastructure/connections/request-security";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import {
  isGithubDeployEnabled,
  parseGitHubRepoUrl,
  type GitHubInspectResponse,
} from "@/lib/hivra/github-deploy";
import {
  CANDIDATE_COMPOSE_PATHS,
  detectGitHubDeployment,
} from "@/lib/hivra/github-deploy-detector";

const MAX_RAW_FILE_BYTES = 256 * 1024;
const GITHUB_API_TIMEOUT_MS = 8_000;
const RAW_FILE_TIMEOUT_MS = 6_000;

async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) {
    const text = await response.text();
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

async function fetchRawGitHubFile(
  owner: string,
  repo: string,
  branch: string,
  filePath: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const url = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(branch)}/${filePath}`;
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { "User-Agent": "hivra-github-deploy/1" },
      redirect: "error",
      signal: AbortSignal.timeout(RAW_FILE_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return await readBoundedText(response, MAX_RAW_FILE_BYTES);
  } catch {
    return null;
  }
}

export class GitHubInspectError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
  ) {
    super(message);
  }
}

export async function inspectPublicGitHubRepo(
  rawUrl: string,
  options: { fetchImpl?: typeof fetch; githubToken?: string | null } = {},
): Promise<GitHubInspectResponse> {
  const parsed = parseGitHubRepoUrl(rawUrl);
  if (!parsed) {
    throw new GitHubInspectError(
      "Enter a valid public GitHub repository URL (for example, https://github.com/owner/repo).",
      400,
      "invalid_github_url",
    );
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const token = options.githubToken !== undefined ? options.githubToken : process.env.GITHUB_TOKEN ?? null;
  const apiUrl = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "hivra-github-deploy/1",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  let metaResponse: Response;
  try {
    metaResponse = await fetchImpl(apiUrl, {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
    });
  } catch {
    throw new GitHubInspectError("Could not reach GitHub right now. Try again in a moment.", 502, "github_unreachable");
  }

  if (metaResponse.status === 404) {
    throw new GitHubInspectError("Repository not found or not public on GitHub.", 404, "repo_not_found");
  }
  if (metaResponse.status === 403 || metaResponse.status === 429) {
    throw new GitHubInspectError("GitHub rate limit reached. Wait a minute and try again.", 429, "github_rate_limited");
  }
  if (!metaResponse.ok) {
    throw new GitHubInspectError("GitHub returned an unexpected response while reading that repository.", 502, "github_error");
  }

  let meta: Record<string, unknown>;
  try {
    meta = (await metaResponse.json()) as Record<string, unknown>;
  } catch {
    throw new GitHubInspectError("Could not read GitHub repository metadata.", 502, "github_invalid_json");
  }

  if (meta.private === true) {
    throw new GitHubInspectError("Private GitHub repositories cannot be inspected here.", 404, "repo_not_found");
  }

  const defaultBranch = typeof meta.default_branch === "string" && meta.default_branch.trim()
    ? meta.default_branch.trim()
    : "main";
  const canonicalOwner = typeof (meta.owner as { login?: unknown } | undefined)?.login === "string"
    ? String((meta.owner as { login: string }).login)
    : parsed.owner;
  const canonicalName = typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : parsed.repo;
  const fullName = `${canonicalOwner}/${canonicalName}`;
  const licenseObj = meta.license && typeof meta.license === "object"
    ? (meta.license as { spdx_id?: unknown; name?: unknown })
    : null;
  const licenseSpdx = typeof licenseObj?.spdx_id === "string" && licenseObj.spdx_id.trim()
    ? licenseObj.spdx_id.trim()
    : null;
  const licenseName = typeof licenseObj?.name === "string" && licenseObj.name.trim()
    ? licenseObj.name.trim()
    : null;

  const [readme, dockerfile, ...composeContents] = await Promise.all([
    fetchRawGitHubFile(canonicalOwner, canonicalName, defaultBranch, "README.md", fetchImpl),
    fetchRawGitHubFile(canonicalOwner, canonicalName, defaultBranch, "Dockerfile", fetchImpl),
    ...CANDIDATE_COMPOSE_PATHS.map((p) => fetchRawGitHubFile(canonicalOwner, canonicalName, defaultBranch, p, fetchImpl)),
  ]);

  const composeFiles: { path: string; content: string }[] = [];
  CANDIDATE_COMPOSE_PATHS.forEach((p, idx) => {
    const content = composeContents[idx];
    if (content) composeFiles.push({ path: p, content });
  });

  return detectGitHubDeployment({
    repo: {
      owner: canonicalOwner,
      name: canonicalName,
      fullName,
      htmlUrl: `https://github.com/${fullName}`,
      description: typeof meta.description === "string" ? meta.description : null,
      stars: typeof meta.stargazers_count === "number" ? meta.stargazers_count : 0,
      defaultBranch,
      archived: meta.archived === true,
      licenseSpdx,
      licenseName,
    },
    files: {
      composeFiles,
      readme,
      dockerfile,
    },
  });
}

export async function POST(request: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!isGithubDeployEnabled()) {
      return apiError("GitHub repository deploy is not enabled on this deployment.", 404);
    }
    if (!isSameOriginMutationRequest(request)) {
      return apiError("Open Launch from this dashboard to inspect a GitHub repository.", 403);
    }
    if (!hasStrictJsonContentType(request)) {
      return apiError("Send the repository URL as JSON.", 415);
    }
    const limited = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "hivra_github_deploy_inspect",
      userId,
      limit: 20,
      windowMs: 5 * 60_000,
    });
    if (limited) return limited;

    const parsedBody = await readBoundedJson(request, 4 * 1024, 5000);
    if (!parsedBody.ok) {
      return apiError("Send a valid JSON object of at most 4 KB.", parsedBody.reason === "too_large" ? 413 : 400);
    }
    if (!parsedBody.body || typeof parsedBody.body !== "object" || Array.isArray(parsedBody.body)) {
      return apiError("Request body must be a JSON object.", 400);
    }
    const rawUrl = (parsedBody.body as { url?: unknown }).url;
    if (typeof rawUrl !== "string") {
      return apiError("Provide a GitHub repository URL.", 400);
    }

    const result = await inspectPublicGitHubRepo(rawUrl);
    const response = apiSuccess(result);
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (err) {
    if (err instanceof GitHubInspectError) {
      return apiError(err.message, err.status, undefined, { code: err.code });
    }
    return handleApiError(err);
  }
}
