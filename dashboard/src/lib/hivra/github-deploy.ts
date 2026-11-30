// Client-safe schema, URL parser, license classification, and launch-spec
// builder for user-directed "Deploy from a GitHub link" (BYO GitHub apps).
//
// Users paste any public GitHub repository URL; Hivra inspects its Compose,
// README docker run, or Dockerfile on the server and generates a hardened
// docker-web or docker-stack runtime spec that runs on the user's own VM via
// the existing catalog-app guest runner (hivra-catalog-app.py).
//
// Security invariant: cli-web (with setup shell commands) is NEVER allowed
// through BYO GitHub deploy. Only container runtimes (docker-web / docker-stack)
// pinned to GITHUB_APP_HOST_PORT (3500) behind Hivra's authenticated /app/
// gateway are accepted.

import { z } from "zod";
import {
  CATALOG_OSI_LICENSES,
  CatalogAppRuntimeSchema,
  type CatalogAppLaunchSpec,
  type CatalogAppRuntime,
} from "@/lib/hivra/catalog-manifests/schema";
import { isUniversalCatalogEnabled } from "@/lib/hivra/universal-catalog-flag";

export const GITHUB_APP_ID = "github-app" as const;

/** Dedicated guest loopback port for user-deployed GitHub apps, inside the
 * reserved 3200..3999 catalog-app range and clear of curated catalog ports. */
export const GITHUB_APP_HOST_PORT = 3500 as const;

/** Feature gate for "Deploy from a GitHub link". Follows explicit
 * NEXT_PUBLIC_HIVRA_GITHUB_DEPLOY when set, otherwise mirrors the universal
 * catalog flag so existing deployments with no catalog stay unchanged. */
export function isGithubDeployEnabled(
  flag: string | undefined = process.env.NEXT_PUBLIC_HIVRA_GITHUB_DEPLOY,
  catalogFlag: string | undefined = process.env.NEXT_PUBLIC_HIVRA_UNIVERSAL_CATALOG,
): boolean {
  const normalized = flag?.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  return isUniversalCatalogEnabled(catalogFlag);
}

export type GitHubLicenseCategory = "osi-approved" | "source-available-or-custom";

const OSI_LICENSE_SET: ReadonlySet<string> = new Set(CATALOG_OSI_LICENSES);

export function classifyGitHubLicense(spdxId: string | null | undefined): GitHubLicenseCategory {
  if (!spdxId) return "source-available-or-custom";
  return OSI_LICENSE_SET.has(spdxId.trim()) ? "osi-approved" : "source-available-or-custom";
}

const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

export interface ParsedGitHubRepoUrl {
  owner: string;
  repo: string;
  fullName: string;
  normalizedUrl: string;
}

/** Strictly parse a public GitHub repository reference. Accepts full HTTPS
 * URLs (including .git or /tree/... suffixes), github.com/owner/repo, or
 * owner/repo. Rejects non-GitHub hosts, credentials, traversal, or control chars. */
export function parseGitHubRepoUrl(raw: string): ParsedGitHubRepoUrl | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) return null;

  let owner = "";
  let repo = "";

  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== "https:") return null;
    if (parsed.hostname.toLowerCase() !== "github.com" && parsed.hostname.toLowerCase() !== "www.github.com") {
      return null;
    }
    if (parsed.username || parsed.password || parsed.port) return null;
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length < 2) return null;
    owner = segments[0];
    repo = segments[1];
  } else if (/^(?:www\.)?github\.com\//i.test(trimmed)) {
    const withoutHost = trimmed.replace(/^(?:www\.)?github\.com\//i, "");
    const segments = withoutHost.split(/[/?#]/).filter(Boolean);
    if (segments.length < 2) return null;
    owner = segments[0];
    repo = segments[1];
  } else {
    const segments = trimmed.split("/");
    if (segments.length !== 2) return null;
    owner = segments[0];
    repo = segments[1];
  }

  repo = repo.replace(/\.git$/i, "");
  if (!GITHUB_OWNER_RE.test(owner) || !GITHUB_REPO_RE.test(repo)) return null;
  if (repo === "." || repo === ".." || owner === "." || owner === "..") return null;

  const fullName = `${owner}/${repo}`;
  return {
    owner,
    repo,
    fullName,
    normalizedUrl: `https://github.com/${fullName}`,
  };
}

export type GitHubDeployRuntime = Exclude<CatalogAppRuntime, { kind: "cli-web" }>;

/** Strict runtime validator for BYO GitHub deploys. Reuses the exact catalog
 * schema refinements while blocking cli-web shell commands and pinning the
 * guest loopback port to GITHUB_APP_HOST_PORT (3500). */
export const GitHubDeployRuntimeSchema: z.ZodType<GitHubDeployRuntime> = CatalogAppRuntimeSchema.superRefine(
  (runtime, ctx) => {
    if (runtime.kind === "cli-web") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "GitHub deploys only support container runtimes (docker-web or docker-stack).",
      });
      return;
    }
    const hostPort = runtime.kind === "docker-web" ? runtime.hostPort : runtime.web.hostPort;
    if (hostPort !== GITHUB_APP_HOST_PORT) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `GitHub deploy hostPort must be ${GITHUB_APP_HOST_PORT}.`,
      });
    }
  },
) as z.ZodType<GitHubDeployRuntime>;

const GITHUB_SOURCE_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const GITHUB_FULL_NAME_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

export const GitHubDeploySpecSchema = z
  .object({
    sourceUrl: z.string().regex(GITHUB_SOURCE_URL_RE, "Invalid GitHub repository URL"),
    repoFullName: z.string().regex(GITHUB_FULL_NAME_RE, "Invalid GitHub repository name"),
    licenseSpdx: z.string().min(1).max(64).nullable(),
    licenseCategory: z.enum(["osi-approved", "source-available-or-custom"]),
    licenseAccepted: z.literal(true),
    runtime: GitHubDeployRuntimeSchema,
  })
  .strict();

export type GitHubDeploySpec = z.infer<typeof GitHubDeploySpecSchema>;

export type GitHubDetectionSource = "compose" | "readme-docker-run" | "dockerfile-image" | "manual";

export interface GitHubManualHints {
  imageRepo?: string;
  imageTag?: string;
  containerPort: number;
  healthPath: string;
  volumes: { name: string; mountPath: string }[];
  env: Record<string, string>;
  generatedSecrets: string[];
}

export interface GitHubInspectRepoSummary {
  owner: string;
  name: string;
  fullName: string;
  htmlUrl: string;
  description: string | null;
  stars: number;
  defaultBranch: string;
  archived: boolean;
  licenseSpdx: string | null;
  licenseName: string | null;
  licenseUrl: string;
  licenseCategory: GitHubLicenseCategory;
}

export interface GitHubInspectResponse {
  repo: GitHubInspectRepoSummary;
  detection: {
    source: GitHubDetectionSource;
    confidence: "high" | "medium" | "low";
    detectedFile: string | null;
    warnings: string[];
  };
  suggestedName: string;
  suggestedResources: { cpu: number; ram: number };
  runtime: GitHubDeployRuntime | null;
  manualHints: GitHubManualHints;
}

/** Build the secret-free launch spec consumed by hivra-catalog-app.py on the
 * guest VM. Always validates against GitHubDeploySpecSchema first. */
export function buildGitHubAppLaunchSpec(name: string, spec: GitHubDeploySpec): CatalogAppLaunchSpec {
  const parsed = GitHubDeploySpecSchema.parse(spec);
  const cleanName = name.trim().replace(/[\x00-\x1f\x7f]/g, "").slice(0, 60);
  return {
    appId: GITHUB_APP_ID,
    name: cleanName.length >= 2 ? cleanName : parsed.repoFullName.slice(0, 60),
    runtime: parsed.runtime,
  };
}

export function githubDeployLicenseNotice(
  repoFullName: string,
  licenseSpdx: string | null,
  category: GitHubLicenseCategory,
): { title: string; body: string; checkboxLabel: string } {
  if (category === "osi-approved") {
    const label = licenseSpdx ?? "open-source";
    return {
      title: `Upstream license: ${label}`,
      body: `${repoFullName} uses an OSI-approved ${label} license. Hivra pulls the upstream container image unmodified onto your own private computer and is not affiliated with or endorsed by the project.`,
      checkboxLabel: `I confirm I am deploying ${repoFullName} onto my own Hivra computer under its ${label} license.`,
    };
  }
  const label = licenseSpdx && licenseSpdx !== "NOASSERTION" ? licenseSpdx : "source-available or custom";
  return {
    title: `Review upstream license (${label})`,
    body: `${repoFullName} uses a ${label} license outside Hivra's curated OSI open-source catalog. Hivra does not bundle, re-license, or sell this software as a managed service: you are deploying the upstream container directly onto your own rented Hivra computer for your own use.`,
    checkboxLabel: `I have reviewed ${repoFullName}'s upstream license and am deploying it onto my own Hivra computer for my own use.`,
  };
}

/** Human-readable summary of images in a GitHubDeployRuntime. */
export function describeGitHubRuntimeImages(runtime: GitHubDeployRuntime): string[] {
  if (runtime.kind === "docker-web") {
    return [`${runtime.imageRepo}:${runtime.imageTag}`];
  }
  return runtime.services.map((svc) => `${svc.name}: ${svc.imageRepo}:${svc.imageTag}`);
}
