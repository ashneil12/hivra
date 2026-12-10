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
const MAX_LICENSE_FILE_BYTES = 64 * 1024;
const MAX_SNIPPET_CHARS = 28 * 1024;
const GITHUB_API_TIMEOUT_MS = 8_000;
const RAW_FILE_TIMEOUT_MS = 6_000;
const MAX_GITHUB_API_REDIRECTS = 2;

const EXCLUDED_COMPOSE_PATH_RE =
  /(?:^|\/)(?:\.github|\.devcontainer|tests?|__tests__|e2e|mocks?|fixtures?|benchmarks?|examples?|packages\/libs\/db-|apps\/web\/test)\/|(?:\.|[-_])(?:dev|test|tests|e2e|mock|ci|build|override|middleware|benchmark|eval|smoke|template|example|examples|read-replica|makefile)(?:\.|[-_])/i;

const COMPOSE_BASENAME_RE = /(?:^|\/)(?:docker-)?compose[^/]*\.ya?ml$/i;

/** Deterministically rank production/self-host Compose files discovered from a
 * repository's git tree, excluding dev/test/CI/mock compose files. */
export function rankComposePathsFromTree(paths: readonly string[]): string[] {
  const candidates: { path: string; score: number }[] = [];
  for (const rawPath of paths) {
    if (!COMPOSE_BASENAME_RE.test(rawPath)) continue;
    if (EXCLUDED_COMPOSE_PATH_RE.test(rawPath)) continue;
    const depth = rawPath.split("/").length - 1;
    if (depth > 4) continue;

    const lower = rawPath.toLowerCase();
    let score = 10 - depth * 2;
    if (/(?:^|\/)(?:docker-)?compose\.(?:selfhost|prod|production|deploy)\.ya?ml$/.test(lower)) {
      score += 30;
    } else if (/^docker\/umbrel\/[^/]+\/docker-compose\.ya?ml$/.test(lower)) {
      score += 34;
    } else if (/^(?:docker-compose\/deploy|hosting|docker|deploy|packages\/[^/]+-docker)\/(?:docker-)?compose\.ya?ml$/.test(lower)) {
      score += 22;
    } else if (/^(?:docker-)?compose\.ya?ml$/.test(lower)) {
      score += 18;
    }
    candidates.push({ path: rawPath, score });
  }
  candidates.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return candidates.slice(0, 4).map((c) => c.path);
}

async function fetchGitHubApi(
  initialUrl: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<Response> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_GITHUB_API_REDIRECTS; hop += 1) {
    const response = await fetchImpl(currentUrl, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
    });
    if (response.status === 301 || response.status === 302 || response.status === 307 || response.status === 308) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location || hop === MAX_GITHUB_API_REDIRECTS) {
        throw new GitHubInspectError("GitHub redirected unexpectedly while reading that repository.", 502, "github_error");
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new GitHubInspectError("GitHub returned an invalid redirect while reading that repository.", 502, "github_error");
      }
      if (nextUrl.protocol !== "https:" || nextUrl.hostname.toLowerCase() !== "api.github.com") {
        throw new GitHubInspectError("Blocked redirect outside api.github.com.", 502, "github_error");
      }
      currentUrl = nextUrl.toString();
      continue;
    }
    return response;
  }
  throw new GitHubInspectError("Too many redirects while reading that GitHub repository.", 502, "github_error");
}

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
  maxBytes: number = MAX_RAW_FILE_BYTES,
): Promise<string | null> {
  const encodedPath = filePath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const url = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(branch)}/${encodedPath}`;
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { "User-Agent": "hivra-github-deploy/1" },
      redirect: "error",
      signal: AbortSignal.timeout(RAW_FILE_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    return await readBoundedText(response, maxBytes);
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

async function fetchRepoTreePaths(
  owner: string,
  repo: string,
  branch: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<string[] | null> {
  const treeUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
  try {
    const res = await fetchGitHubApi(treeUrl, headers, fetchImpl);
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const rawTree = await readBoundedText(res, 2 * 1024 * 1024);
    if (!rawTree) return null;
    const data = JSON.parse(rawTree) as { tree?: unknown };
    if (!Array.isArray(data.tree)) return null;
    const paths: string[] = [];
    for (const entry of data.tree) {
      if (
        entry &&
        typeof entry === "object" &&
        (entry as { type?: unknown }).type === "blob" &&
        typeof (entry as { path?: unknown }).path === "string"
      ) {
        paths.push((entry as { path: string }).path);
      }
    }
    return paths;
  } catch {
    return null;
  }
}

export async function inspectPublicGitHubRepo(
  rawUrl: string,
  options: { fetchImpl?: typeof fetch; githubToken?: string | null; snippet?: string | null } = {},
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
    metaResponse = await fetchGitHubApi(apiUrl, headers, fetchImpl);
  } catch (err) {
    if (err instanceof GitHubInspectError) throw err;
    throw new GitHubInspectError("Could not reach GitHub right now. Try again in a moment.", 502, "github_unreachable");
  }

  if (metaResponse.status === 404) {
    await metaResponse.body?.cancel?.().catch(() => undefined);
    throw new GitHubInspectError("Repository not found or not public on GitHub.", 404, "repo_not_found");
  }
  if (metaResponse.status === 403 || metaResponse.status === 429) {
    await metaResponse.body?.cancel?.().catch(() => undefined);
    throw new GitHubInspectError("GitHub rate limit reached. Wait a minute and try again.", 429, "github_rate_limited");
  }
  if (!metaResponse.ok) {
    await metaResponse.body?.cancel?.().catch(() => undefined);
    throw new GitHubInspectError("GitHub returned an unexpected response while reading that repository.", 502, "github_error");
  }

  let meta: Record<string, unknown>;
  try {
    meta = (await metaResponse.json()) as Record<string, unknown>;
  } catch {
    throw new GitHubInspectError("Could not read GitHub repository metadata.", 502, "github_invalid_json");
  }

  if (meta.private === true) {
    throw new GitHubInspectError("Repository not found or not public on GitHub.", 404, "repo_not_found");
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

  const needsLicenseText = !licenseSpdx || licenseSpdx === "NOASSERTION";
  const userSnippet = typeof options.snippet === "string" && options.snippet.trim().length > 0
    ? options.snippet.trim().slice(0, MAX_SNIPPET_CHARS)
    : null;

  if (userSnippet) {
    const [licenseText, dockerfile] = await Promise.all([
      needsLicenseText
        ? fetchRawGitHubFile(canonicalOwner, canonicalName, defaultBranch, "LICENSE", fetchImpl, MAX_LICENSE_FILE_BYTES)
        : Promise.resolve(null),
      fetchRawGitHubFile(canonicalOwner, canonicalName, defaultBranch, "Dockerfile", fetchImpl),
    ]);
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
        composeFiles: [],
        readme: null,
        dockerfile,
        licenseText,
        userSnippet,
      },
    });
  }

  const [treePaths, readme, rootLicenseText] = await Promise.all([
    fetchRepoTreePaths(canonicalOwner, canonicalName, defaultBranch, headers, fetchImpl),
    fetchRawGitHubFile(canonicalOwner, canonicalName, defaultBranch, "README.md", fetchImpl),
    needsLicenseText
      ? fetchRawGitHubFile(canonicalOwner, canonicalName, defaultBranch, "LICENSE", fetchImpl, MAX_LICENSE_FILE_BYTES)
      : Promise.resolve(null),
  ]);
  const treeSet = treePaths ? new Set(treePaths) : null;

  const composePathsToFetch: string[] = treePaths
    ? rankComposePathsFromTree(treePaths)
    : [...CANDIDATE_COMPOSE_PATHS];

  const dockerfilePath = treeSet
    ? treeSet.has("Dockerfile")
      ? "Dockerfile"
      : treeSet.has("docker/Dockerfile")
        ? "docker/Dockerfile"
        : treeSet.has("hosting/single/Dockerfile")
          ? "hosting/single/Dockerfile"
          : null
    : "Dockerfile";

  const licensePath = needsLicenseText
    ? treeSet
      ? treePaths?.find((p) => /^(?:LICENSE|LICENSE\.md|LICENSE\.txt|COPYING)$/i.test(p)) ?? null
      : "LICENSE"
    : null;

  const envExamplePaths: string[] = [];
  if (treeSet) {
    const candidateDirs = new Set<string>([""]);
    if (composePathsToFetch[0]?.includes("/")) {
      candidateDirs.add(composePathsToFetch[0].slice(0, composePathsToFetch[0].lastIndexOf("/")));
    }
    for (const dir of candidateDirs) {
      for (const base of [".env.example", ".env.template", ".env.sample"]) {
        const p = dir ? `${dir}/${base}` : base;
        if (treeSet.has(p) && envExamplePaths.length < 2) {
          envExamplePaths.push(p);
          break;
        }
      }
    }
  }

  const dockerDocPaths: string[] = [];
  if (treeSet) {
    for (const p of ["docs/docker.md", "docs/self-hosting.md", "docker/README.md", "hosting/README.md"]) {
      if (treeSet.has(p) && dockerDocPaths.length < 2) {
        dockerDocPaths.push(p);
      }
    }
  }

  const shouldFetchAlternateLicense = Boolean(
    needsLicenseText && !rootLicenseText && licensePath && licensePath !== "LICENSE",
  );
  const [dockerfile, alternateLicenseText, composeContents, envExampleContents, dockerDocContents] = await Promise.all([
    dockerfilePath
      ? fetchRawGitHubFile(canonicalOwner, canonicalName, defaultBranch, dockerfilePath, fetchImpl)
      : Promise.resolve(null),
    shouldFetchAlternateLicense && licensePath
      ? fetchRawGitHubFile(canonicalOwner, canonicalName, defaultBranch, licensePath, fetchImpl, MAX_LICENSE_FILE_BYTES)
      : Promise.resolve(null),
    Promise.all(
      composePathsToFetch.map((p) => fetchRawGitHubFile(canonicalOwner, canonicalName, defaultBranch, p, fetchImpl)),
    ),
    Promise.all(
      envExamplePaths.map((p) => fetchRawGitHubFile(canonicalOwner, canonicalName, defaultBranch, p, fetchImpl, 64 * 1024)),
    ),
    Promise.all(
      dockerDocPaths.map((p) => fetchRawGitHubFile(canonicalOwner, canonicalName, defaultBranch, p, fetchImpl)),
    ),
  ]);
  const licenseText = rootLicenseText ?? alternateLicenseText;

  const composeFiles: { path: string; content: string }[] = [];
  composePathsToFetch.forEach((p, idx) => {
    const content = composeContents[idx];
    if (content) composeFiles.push({ path: p, content });
  });

  const envExamples: { path: string; content: string }[] = [];
  envExamplePaths.forEach((p, idx) => {
    const content = envExampleContents[idx];
    if (content) envExamples.push({ path: p, content });
  });

  const dockerDocs: { path: string; content: string }[] = [];
  dockerDocPaths.forEach((p, idx) => {
    const content = dockerDocContents[idx];
    if (content) dockerDocs.push({ path: p, content });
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
      licenseText,
      envExamples,
      dockerDocs,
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

    const parsedBody = await readBoundedJson(request, 36 * 1024, 5000);
    if (!parsedBody.ok) {
      return apiError("Send a valid JSON object of at most 36 KB.", parsedBody.reason === "too_large" ? 413 : 400);
    }
    if (!parsedBody.body || typeof parsedBody.body !== "object" || Array.isArray(parsedBody.body)) {
      return apiError("Request body must be a JSON object.", 400);
    }
    const rawUrl = (parsedBody.body as { url?: unknown }).url;
    if (typeof rawUrl !== "string") {
      return apiError("Provide a GitHub repository URL.", 400);
    }
    const rawSnippet = (parsedBody.body as { snippet?: unknown }).snippet;
    if (rawSnippet !== undefined && rawSnippet !== null && typeof rawSnippet !== "string") {
      return apiError("Snippet must be plain text.", 400);
    }

    const result = await inspectPublicGitHubRepo(rawUrl, {
      snippet: typeof rawSnippet === "string" ? rawSnippet : null,
    });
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
