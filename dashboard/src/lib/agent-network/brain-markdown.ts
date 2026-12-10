import { createHash } from "node:crypto";

// Deterministic gbrain-compatible Markdown + YAML frontmatter serialization,
// lossless bundle export/import, wikilink extraction, and secret-leak guard
// (SM-T4, SM-T9).

export type MarkdownPageStatus = "active" | "archived" | "superseded";

export interface SerializableBrainPage {
  slug: string;
  title: string;
  source: string;
  pageType?: string;
  type?: string;
  tags?: readonly string[];
  pinned?: boolean;
  status?: MarkdownPageStatus;
  revision?: number;
  updatedAt?: string | null;
  updatedBy?: string | null;
  updatedByPrincipalId?: string | null;
  updatedByUserId?: string | null;
  memoryScope?: "project" | "global" | "ephemeral" | null;
  projectSlug?: string | null;
  expiresAt?: string | null;
  bodyMd?: string;
  body?: string;
}

export interface ParsedBrainMarkdownPage {
  slug: string;
  title: string;
  source: string;
  pageType: string;
  tags: string[];
  pinned: boolean;
  status: MarkdownPageStatus;
  revision: number;
  updatedAt: string | null;
  updatedBy: string | null;
  memoryScope?: "project" | "global" | "ephemeral";
  projectSlug?: string | null;
  expiresAt?: string | null;
  bodyMd: string;
  wikilinks: string[];
}

export interface BrainMarkdownBundleFile {
  path: string;
  source: string;
  slug: string;
  content: string;
  sha256: string;
}

export interface BrainMarkdownBundle {
  version: 1;
  exportedAt: string;
  pageCount: number;
  digestSha256: string;
  files: BrainMarkdownBundleFile[];
}

export type SensitiveContentCheck =
  | { ok: true }
  | { ok: false; kind: string; message: string };

const MAX_SLUG_LENGTH = 128;
const VALID_STATUSES: ReadonlySet<string> = new Set(["active", "archived", "superseded"]);
const SAFE_PATH_SEGMENT = /^[a-z0-9._-]+$/i;

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Normalizes a title or path into a lowercase `[a-z0-9/_-]` slug (max 128 chars),
 * eliminating path traversal segments and falling back to `"note"` if empty.
 */
export function slugifyMemoryTitle(title: string): string {
  if (typeof title !== "string") return "note";
  const rawSegments = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\\/g, "/")
    .split("/");

  const trimEdgeChars = (value: string, chars: string): string => {
    let start = 0;
    let end = value.length;
    while (start < end && chars.includes(value[start])) start += 1;
    while (end > start && chars.includes(value[end - 1])) end -= 1;
    return value.slice(start, end);
  };
  const trimTrailingChars = (value: string, chars: string): string => {
    let end = value.length;
    while (end > 0 && chars.includes(value[end - 1])) end -= 1;
    return value.slice(0, end);
  };

  const cleanedSegments: string[] = [];
  for (const segment of rawSegments) {
    const cleaned = trimEdgeChars(
      segment.replace(/[^a-z0-9_-]+/g, "-").replace(/-+/g, "-"),
      "-_",
    );
    if (!cleaned || cleaned === "." || cleaned === "..") continue;
    cleanedSegments.push(cleaned);
  }

  let slug = cleanedSegments.join("/");
  if (slug.length > MAX_SLUG_LENGTH) {
    slug = trimTrailingChars(slug.slice(0, MAX_SLUG_LENGTH), "-_/");
  }
  return slug || "note";
}

/**
 * Extracts unique `[[target]]` wikilinks in first-seen order.
 * Supports `[[target|display alias]]` and trims whitespace.
 */
export function extractWikilinks(markdown: string): string[] {
  if (typeof markdown !== "string" || !markdown) return [];
  const seen = new Set<string>();
  const results: string[] = [];
  const regex = /\[\[([^[\]\n]+?)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(markdown)) !== null) {
    const rawTarget = match[1].split("|")[0]?.trim();
    if (!rawTarget || seen.has(rawTarget)) continue;
    seen.add(rawTarget);
    results.push(rawTarget);
  }
  return results;
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function yamlScalar(value: string | number | boolean | null): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  return JSON.stringify(value);
}

function yamlStringArray(values: readonly string[]): string {
  return `[${values.map((v) => JSON.stringify(v)).join(", ")}]`;
}

/**
 * Serializes a brain page into deterministic gbrain-compatible YAML frontmatter + Markdown body.
 */
export function serializeBrainPageToMarkdown(page: SerializableBrainPage): string {
  const slug = slugifyMemoryTitle(page.slug || page.title);
  const title = (page.title ?? "").trim() || slug;
  const source = (page.source ?? "org").trim() || "org";
  const pageType = (page.pageType ?? page.type ?? "note").trim() || "note";
  const tags = normalizeTags(page.tags);
  const pinned = Boolean(page.pinned);
  const status: MarkdownPageStatus =
    page.status && VALID_STATUSES.has(page.status) ? page.status : "active";
  const revision =
    typeof page.revision === "number" && Number.isInteger(page.revision) && page.revision >= 1
      ? page.revision
      : 1;
  const updatedAt = page.updatedAt ?? null;
  const updatedBy = page.updatedBy ?? page.updatedByPrincipalId ?? page.updatedByUserId ?? null;
  const body = (page.bodyMd ?? page.body ?? "").replace(/\r\n/g, "\n");

  const lines = [
    "---",
    `slug: ${yamlScalar(slug)}`,
    `title: ${yamlScalar(title)}`,
    `source: ${yamlScalar(source)}`,
    `type: ${yamlScalar(pageType)}`,
    `tags: ${yamlStringArray(tags)}`,
    `pinned: ${yamlScalar(pinned)}`,
    `status: ${yamlScalar(status)}`,
    `revision: ${yamlScalar(revision)}`,
    `updated_at: ${yamlScalar(updatedAt)}`,
    `updated_by: ${yamlScalar(updatedBy)}`,
    ...(page.memoryScope ? [`memory_scope: ${yamlScalar(page.memoryScope)}`] : []),
    ...(page.projectSlug ? [`project_slug: ${yamlScalar(page.projectSlug)}`] : []),
    ...(page.expiresAt ? [`expires_at: ${yamlScalar(page.expiresAt)}`] : []),
    "---",
  ];

  if (body.length === 0) {
    return `${lines.join("\n")}\n`;
  }
  return `${lines.join("\n")}\n\n${body}`;
}

function parseYamlScalar(raw: string): string | number | boolean | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // fall through to unquoted strip
    }
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseInlineYamlArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed === "[]") return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string");
    }
  } catch {
    // fallback for unquoted YAML inline arrays like [a, b]
  }
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(",")
    .map((part) => {
      const scalar = parseYamlScalar(part);
      return scalar === null ? "" : String(scalar);
    })
    .filter(Boolean);
}

function parseFrontmatterBlock(block: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const lines = block.split("\n");
  let activeListKey: string | null = null;

  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;

    if (activeListKey && /^\s*-\s+/.test(line)) {
      const itemRaw = line.replace(/^\s*-\s+/, "");
      const scalar = parseYamlScalar(itemRaw);
      const list = result[activeListKey] as string[];
      if (scalar !== null) list.push(String(scalar));
      continue;
    }

    activeListKey = null;
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;

    const key = line.slice(0, colonIdx).trim();
    const rawValue = line.slice(colonIdx + 1).trim();

    if (rawValue === "") {
      result[key] = [];
      activeListKey = key;
      continue;
    }

    if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
      result[key] = parseInlineYamlArray(rawValue);
      continue;
    }

    result[key] = parseYamlScalar(rawValue);
  }

  return result;
}

/**
 * Parses a YAML-frontmatter Markdown document back into a structured brain page.
 * Round-trips losslessly with `serializeBrainPageToMarkdown`.
 */
export function parseBrainPageFromMarkdown(
  markdown: string,
  fallbackSource = "org"
): ParsedBrainMarkdownPage {
  if (typeof markdown !== "string") {
    throw new Error("markdown must be a string");
  }
  const normalized = markdown.replace(/\r\n/g, "\n");
  let frontmatter: Record<string, unknown> = {};
  let bodyMd = normalized;

  if (normalized.startsWith("---\n")) {
    const closingIdx = normalized.indexOf("\n---", 4);
    if (closingIdx !== -1) {
      const afterClosing = closingIdx + 4;
      const nextChar = normalized[afterClosing];
      if (nextChar === "\n" || nextChar === undefined) {
        const fmBlock = normalized.slice(4, closingIdx);
        frontmatter = parseFrontmatterBlock(fmBlock);
        let remainder = normalized.slice(afterClosing + (nextChar === "\n" ? 1 : 0));
        // Strip the single separator newline inserted by serializeBrainPageToMarkdown.
        if (remainder.startsWith("\n")) {
          remainder = remainder.slice(1);
        }
        bodyMd = remainder;
      }
    }
  }

  const headingMatch = bodyMd.match(/^#\s+(.+)$/m);
  const titleFromFm = typeof frontmatter.title === "string" ? frontmatter.title.trim() : "";
  const title = titleFromFm || headingMatch?.[1]?.trim() || "Untitled";

  const slugFromFm = typeof frontmatter.slug === "string" ? frontmatter.slug.trim() : "";
  const slug = slugifyMemoryTitle(slugFromFm || title);

  const sourceFromFm = typeof frontmatter.source === "string" ? frontmatter.source.trim() : "";
  const source = sourceFromFm || fallbackSource.trim() || "org";

  const typeFromFm = typeof frontmatter.type === "string" ? frontmatter.type.trim() : "";
  const pageType = typeFromFm || "note";

  const tags = Array.isArray(frontmatter.tags)
    ? normalizeTags(frontmatter.tags.map((t) => String(t)))
    : [];

  const pinned = frontmatter.pinned === true;

  const statusRaw = typeof frontmatter.status === "string" ? frontmatter.status.trim() : "active";
  const status: MarkdownPageStatus = VALID_STATUSES.has(statusRaw)
    ? (statusRaw as MarkdownPageStatus)
    : "active";

  const revisionRaw = frontmatter.revision;
  const revision =
    typeof revisionRaw === "number" && Number.isInteger(revisionRaw) && revisionRaw >= 1
      ? revisionRaw
      : 1;

  const updatedAt =
    typeof frontmatter.updated_at === "string" && frontmatter.updated_at.trim()
      ? frontmatter.updated_at.trim()
      : null;

  const updatedBy =
    typeof frontmatter.updated_by === "string" && frontmatter.updated_by.trim()
      ? frontmatter.updated_by.trim()
      : null;

  const memoryScopeRaw = typeof frontmatter.memory_scope === "string" ? frontmatter.memory_scope.trim().toLowerCase() : "";
  const memoryScope =
    memoryScopeRaw === "project" || memoryScopeRaw === "global" || memoryScopeRaw === "ephemeral"
      ? (memoryScopeRaw as "project" | "global" | "ephemeral")
      : undefined;
  const projectSlug =
    typeof frontmatter.project_slug === "string" && frontmatter.project_slug.trim()
      ? frontmatter.project_slug.trim()
      : undefined;
  const expiresAt =
    typeof frontmatter.expires_at === "string" && frontmatter.expires_at.trim()
      ? frontmatter.expires_at.trim()
      : undefined;

  return {
    slug,
    title,
    source,
    pageType,
    tags,
    pinned,
    status,
    ...(memoryScope ? { memoryScope } : {}),
    ...(projectSlug !== undefined ? { projectSlug } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    revision,
    updatedAt,
    updatedBy,
    bodyMd,
    wikilinks: extractWikilinks(bodyMd),
  };
}

function validateSafeRelativePath(filePath: string): void {
  if (
    typeof filePath !== "string" ||
    !filePath ||
    filePath.startsWith("/") ||
    filePath.includes("\\") ||
    filePath.includes("\0")
  ) {
    throw new Error(`Invalid bundle file path: ${String(filePath)}`);
  }
  const segments = filePath.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || !SAFE_PATH_SEGMENT.test(seg)) {
      throw new Error(`Unsafe bundle file path segment in: ${filePath}`);
    }
  }
}

function computeBundleDigest(files: readonly Pick<BrainMarkdownBundleFile, "path" | "sha256">[]): string {
  const sorted = files.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const manifest = sorted.map((f) => `${f.path}\0${f.sha256}`).join("\n");
  return sha256Hex(manifest);
}

/**
 * Exports brain pages into a deterministic, digest-verified Markdown bundle
 * compatible with `gbrain` source layouts (`org/<slug>.md`, `agent/<id>/<slug>.md`).
 */
export function exportBrainToMarkdownBundle(
  pages: readonly SerializableBrainPage[],
  options: { exportedAt?: string } = {}
): BrainMarkdownBundle {
  const exportedAt = options.exportedAt ?? new Date().toISOString();
  const files: BrainMarkdownBundleFile[] = [];

  for (const page of pages) {
    const source = (page.source ?? "org").trim() || "org";
    const slug = slugifyMemoryTitle(page.slug || page.title);
    const content = serializeBrainPageToMarkdown({ ...page, source, slug });
    const path = `${source}/${slug}.md`;
    validateSafeRelativePath(path);
    files.push({
      path,
      source,
      slug,
      content,
      sha256: sha256Hex(content),
    });
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return {
    version: 1,
    exportedAt,
    pageCount: files.length,
    digestSha256: computeBundleDigest(files),
    files,
  };
}

/**
 * Parses and validates a Markdown bundle back into page inputs, verifying per-file
 * and bundle-level SHA-256 digests when present.
 */
export function importMarkdownBundleToPages(bundle: {
  version: number;
  pageCount?: number;
  digestSha256?: string;
  files: ReadonlyArray<{
    path: string;
    source?: string;
    slug?: string;
    content: string;
    sha256?: string;
  }>;
}): ParsedBrainMarkdownPage[] {
  if (!bundle || typeof bundle !== "object") {
    throw new Error("Invalid markdown bundle");
  }
  if (bundle.version !== 1) {
    throw new Error(`Unsupported markdown bundle version: ${String(bundle.version)}`);
  }
  if (!Array.isArray(bundle.files)) {
    throw new Error("Markdown bundle files must be an array");
  }
  if (bundle.pageCount !== undefined && bundle.pageCount !== bundle.files.length) {
    throw new Error(
      `Markdown bundle pageCount mismatch: expected ${bundle.pageCount}, got ${bundle.files.length}`
    );
  }

  const verifiedFiles: Array<{ path: string; sha256: string }> = [];
  const pages: ParsedBrainMarkdownPage[] = [];

  for (const file of bundle.files) {
    if (!file || typeof file.content !== "string") {
      throw new Error("Markdown bundle file entry is malformed");
    }
    validateSafeRelativePath(file.path);

    const actualSha = sha256Hex(file.content);
    if (file.sha256 !== undefined && file.sha256 !== actualSha) {
      throw new Error(`SHA-256 mismatch for bundle file ${file.path}`);
    }
    verifiedFiles.push({ path: file.path, sha256: actualSha });

    const fallbackSource =
      file.source ??
      (file.path.startsWith("agent/") || file.path.startsWith("team/")
        ? file.path.split("/").slice(0, 2).join("/")
        : file.path.split("/")[0] || "org");

    const parsed = parseBrainPageFromMarkdown(file.content, fallbackSource);
    pages.push(parsed);
  }

  if (bundle.digestSha256 !== undefined) {
    const actualDigest = computeBundleDigest(verifiedFiles);
    if (bundle.digestSha256 !== actualDigest) {
      throw new Error("Markdown bundle digestSha256 mismatch");
    }
  }

  return pages;
}

const SENSITIVE_PATTERNS: ReadonlyArray<{ kind: string; pattern: RegExp; label: string }> = [
  {
    kind: "private_key",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
    label: "PEM private key",
  },
  {
    kind: "hivra_token",
    pattern: /\bhvra_(?:otlp|brain)_v1\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/,
    label: "Hivra access token",
  },
  {
    kind: "aws_access_key",
    pattern: /\b(?:AKIA|ASIA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/,
    label: "AWS access key ID",
  },
  {
    kind: "stripe_or_clerk_key",
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
    label: "Stripe or Clerk secret key",
  },
  {
    kind: "openai_api_key",
    pattern: /\bsk-(?:proj-|svcacct-|admin-|ant-)?[A-Za-z0-9_-]{20,}\b/,
    label: "API secret key (sk-...)",
  },
  {
    kind: "github_token",
    pattern: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}|ghu_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,})\b/,
    label: "GitHub personal access token",
  },
  {
    kind: "slack_token",
    pattern: /\bxox(?:b|p|a|r|s)-[A-Za-z0-9-]{10,}\b/,
    label: "Slack token",
  },
];

/**
 * Guard against leaking credentials, private keys, or bearer tokens into shared memory (SM-T4).
 */
export function detectSensitiveMemoryContent(text: string): SensitiveContentCheck {
  if (typeof text !== "string" || !text) return { ok: true };
  for (const rule of SENSITIVE_PATTERNS) {
    if (rule.pattern.test(text)) {
      return {
        ok: false,
        kind: rule.kind,
        message: `Refused to store sensitive content (${rule.label}). Never write private keys, API keys, or access tokens to shared memory.`,
      };
    }
  }
  return { ok: true };
}
