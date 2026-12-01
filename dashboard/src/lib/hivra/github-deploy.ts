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

export interface DetectedLicenseText {
  label: string;
  spdxLike: string;
  nonCommercialOnly: boolean;
}

/** Identify well-known source-available, non-commercial, and dual/enterprise
 * licenses from raw LICENSE file text when GitHub's API returns NOASSERTION. */
export function detectLicenseFromText(licenseText: string | null | undefined): DetectedLicenseText | null {
  if (!licenseText || typeof licenseText !== "string") return null;
  const sample = licenseText.slice(0, 8192);

  if (/polyform\s+noncommercial\s+license\s+1\.0\.0/i.test(sample) || /polyformproject\.org\/licenses\/noncommercial/i.test(sample)) {
    return {
      label: "PolyForm Noncommercial 1.0.0",
      spdxLike: "PolyForm-Noncommercial-1.0.0",
      nonCommercialOnly: true,
    };
  }
  if (/polyform\s+small\s+business\s+license\s+1\.0\.0/i.test(sample) || /polyformproject\.org\/licenses\/small-business/i.test(sample)) {
    return {
      label: "PolyForm Small Business 1.0.0",
      spdxLike: "PolyForm-Small-Business-1.0.0",
      nonCommercialOnly: false,
    };
  }
  if (/sustainable\s+use\s+license/i.test(sample)) {
    return {
      label: "Sustainable Use License",
      spdxLike: "Sustainable-Use-License",
      nonCommercialOnly: false,
    };
  }
  if (/business\s+source\s+license\s+1\.1/i.test(sample) || /\bBSL-1\.1\b/.test(sample)) {
    return {
      label: "Business Source License 1.1",
      spdxLike: "BSL-1.1",
      nonCommercialOnly: false,
    };
  }
  if (/functional\s+source\s+license/i.test(sample) || /\bFSL-1\.[01]\b/.test(sample)) {
    const isMit = /MIT\s+License/i.test(sample);
    return {
      label: "Functional Source License 1.1",
      spdxLike: isMit ? "FSL-1.1-MIT" : "FSL-1.1-Apache-2.0",
      nonCommercialOnly: false,
    };
  }
  if (/server\s+side\s+public\s+license/i.test(sample) || /\bSSPL-1\.0\b/.test(sample)) {
    return {
      label: "Server Side Public License 1.0",
      spdxLike: "SSPL-1.0",
      nonCommercialOnly: false,
    };
  }
  if (/elastic\s+license\s+2\.0/i.test(sample)) {
    return {
      label: "Elastic License 2.0",
      spdxLike: "Elastic-2.0",
      nonCommercialOnly: false,
    };
  }
  if (/commons\s+clause/i.test(sample)) {
    return {
      label: "Commons Clause",
      spdxLike: "Commons-Clause",
      nonCommercialOnly: false,
    };
  }
  if (/open\s+webui\s+license/i.test(sample)) {
    return {
      label: "Open WebUI License",
      spdxLike: "Open-WebUI-License",
      nonCommercialOnly: false,
    };
  }
  if (/dify\s+open\s+source\s+license/i.test(sample)) {
    return {
      label: "Dify Open Source License",
      spdxLike: "Dify-Open-Source-License",
      nonCommercialOnly: false,
    };
  }
  if (/creative\s+commons\s+attribution[- ]noncommercial/i.test(sample) || /\bCC-BY-NC(?:-[A-Z0-9.]+)?\b/i.test(sample)) {
    return {
      label: "Creative Commons NonCommercial",
      spdxLike: "CC-BY-NC",
      nonCommercialOnly: true,
    };
  }
  if (/enterprise\s+edition|commercial\s+license|\bEE\b\s+directory|\/ee\//i.test(sample)) {
    if (/affero\s+general\s+public\s+license|\bAGPL/i.test(sample)) {
      return {
        label: "AGPL-3.0 / Enterprise Edition",
        spdxLike: "AGPL-3.0-or-EE",
        nonCommercialOnly: false,
      };
    }
    if (/\bMIT\s+License\b|\bMIT\s+Expat\b/i.test(sample)) {
      return {
        label: "MIT / Enterprise Edition",
        spdxLike: "MIT-with-Enterprise",
        nonCommercialOnly: false,
      };
    }
    if (/apache\s+license/i.test(sample)) {
      return {
        label: "Apache-2.0 / Enterprise Edition",
        spdxLike: "Apache-2.0-with-Enterprise",
        nonCommercialOnly: false,
      };
    }
  }
  return null;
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

export type GitHubDetectionSource =
  | "compose"
  | "readme-docker-run"
  | "dockerfile-image"
  | "pasted-snippet"
  | "manual";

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
  nonCommercialOnly?: boolean;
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
  options?: { licenseName?: string | null; nonCommercialOnly?: boolean },
): { title: string; body: string; checkboxLabel: string } {
  if (category === "osi-approved") {
    const label = licenseSpdx ?? "open-source";
    return {
      title: `Upstream license: ${label}`,
      body: `${repoFullName} uses an OSI-approved ${label} license. Hivra pulls the upstream container image unmodified onto your own private computer and is not affiliated with or endorsed by the project.`,
      checkboxLabel: `I confirm I am deploying ${repoFullName} onto my own Hivra computer under its ${label} license.`,
    };
  }
  const cleanName = options?.licenseName?.trim();
  const label =
    licenseSpdx && licenseSpdx !== "NOASSERTION"
      ? licenseSpdx
      : cleanName && cleanName.toLowerCase() !== "other"
        ? cleanName
        : "source-available or custom";

  if (options?.nonCommercialOnly) {
    return {
      title: `Review upstream license (${label})`,
      body: `${repoFullName} uses ${label}, which restricts commercial use unless you hold a separate commercial license from the project author. Hivra does not bundle, re-license, or sell this software as a managed service: you are deploying the upstream container directly onto your own rented Hivra computer.`,
      checkboxLabel: `I have reviewed ${repoFullName}'s ${label} license and confirm my deployment is for personal/non-commercial use or covered by an upstream commercial license.`,
    };
  }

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
