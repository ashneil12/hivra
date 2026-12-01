import {
  detectSensitiveMemoryContent,
  slugifyMemoryTitle,
} from "@/lib/agent-network/brain-markdown";

export const IMPORT_PROVIDERS = ["chatgpt", "claude", "gemini", "markdown"] as const;
export type ImportProvider = (typeof IMPORT_PROVIDERS)[number];

export type ImportedPageType = "preference" | "project" | "note";

export interface ParsedImportPage {
  slug: string;
  title: string;
  bodyMd: string;
  pageType: ImportedPageType;
  tags: string[];
}

export interface SkippedSensitivePage {
  title: string;
  reason: string;
}

export interface ImportParseResult {
  provider: ImportProvider;
  pages: ParsedImportPage[];
  skippedSensitive: SkippedSensitivePage[];
}

export interface ParseExternalMemoryImportInput {
  provider: ImportProvider;
  rawText: string;
  sourceLabel?: string;
}

interface RawCandidate {
  title: string;
  bodyMd: string;
  explicitType?: ImportedPageType;
}

const PREFERENCE_RE =
  /\b(prefer|prefers|preference|preferences|style|tone|format|formatting|concise|verbose|timezone|time zone|always use|never use|avoid|communication|coding style|response style|language|dark mode|units)\b/i;

const PROJECT_RE =
  /\b(project|projects|repo|repository|codebase|architecture|roadmap|milestone|launch|product|service|deployment|deploy|stack|sprint|startup|company|workspace|app|application|api)\b/i;

const PROVIDER_DISPLAY_NAMES: Record<ImportProvider, string> = {
  chatgpt: "ChatGPT",
  claude: "Claude",
  gemini: "Gemini",
  markdown: "Markdown",
};

export function isImportProvider(value: unknown): value is ImportProvider {
  return (
    typeof value === "string" &&
    (IMPORT_PROVIDERS as readonly string[]).includes(value)
  );
}

function inferPageType(title: string, bodyMd: string): ImportedPageType {
  const combined = `${title}\n${bodyMd}`;
  if (PREFERENCE_RE.test(combined)) return "preference";
  if (PROJECT_RE.test(combined)) return "project";
  return "note";
}

function buildUniqueSlug(
  provider: ImportProvider,
  title: string,
  usedSlugs: Set<string>
): string {
  const baseSegment = slugifyMemoryTitle(title).replace(/\//g, "-");
  const base = `imported/${provider}-${baseSegment || "notes"}`;
  let candidate = base.slice(0, 128).replace(/[-_/]+$/g, "");
  let counter = 2;
  while (usedSlugs.has(candidate)) {
    const suffix = `-${counter}`;
    candidate = `${base.slice(0, 128 - suffix.length).replace(/[-_/]+$/g, "")}${suffix}`;
    counter += 1;
  }
  usedSlugs.add(candidate);
  return candidate;
}

function extractChatGptMappingText(mapping: unknown): string {
  if (!mapping || typeof mapping !== "object") return "";
  const lines: string[] = [];
  for (const node of Object.values(mapping as Record<string, unknown>)) {
    if (!node || typeof node !== "object") continue;
    const message = (node as { message?: unknown }).message;
    if (!message || typeof message !== "object") continue;
    const msg = message as {
      author?: { role?: unknown };
      content?: { parts?: unknown; text?: unknown };
    };
    const role = typeof msg.author?.role === "string" ? msg.author.role : "unknown";
    if (role !== "user" && role !== "assistant") continue;

    let text = "";
    if (Array.isArray(msg.content?.parts)) {
      text = msg.content.parts
        .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
        .join("\n")
        .trim();
    } else if (typeof msg.content?.text === "string") {
      text = msg.content.text.trim();
    }
    if (!text) continue;
    const label = role === "user" ? "User" : "Assistant";
    lines.push(`**${label}:** ${text}`);
  }
  return lines.join("\n\n");
}

function parseJsonEntryToCandidate(
  entry: unknown,
  providerLabel: string,
  index: number
): RawCandidate | null {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    if (!trimmed) return null;
    return {
      title: `${providerLabel} Memory ${index + 1}`,
      bodyMd: trimmed,
    };
  }
  if (!entry || typeof entry !== "object") return null;

  const obj = entry as Record<string, unknown>;
  const rawTitle =
    (typeof obj.title === "string" && obj.title.trim()) ||
    (typeof obj.name === "string" && obj.name.trim()) ||
    (typeof obj.topic === "string" && obj.topic.trim()) ||
    (typeof obj.category === "string" && obj.category.trim()) ||
    "";

  // ChatGPT conversations.json mapping format
  if (obj.mapping && typeof obj.mapping === "object") {
    const body = extractChatGptMappingText(obj.mapping);
    if (!body) return null;
    return {
      title: rawTitle || `${providerLabel} Conversation ${index + 1}`,
      bodyMd: body,
    };
  }

  // Generic messages array format
  if (Array.isArray(obj.messages)) {
    const parts: string[] = [];
    for (const m of obj.messages) {
      if (!m || typeof m !== "object") continue;
      const msg = m as Record<string, unknown>;
      const role = typeof msg.role === "string" ? msg.role : "message";
      const content =
        typeof msg.content === "string"
          ? msg.content.trim()
          : typeof msg.text === "string"
            ? msg.text.trim()
            : "";
      if (content) {
        parts.push(`**${role}:** ${content}`);
      }
    }
    if (parts.length === 0) return null;
    return {
      title: rawTitle || `${providerLabel} Conversation ${index + 1}`,
      bodyMd: parts.join("\n\n"),
    };
  }

  const content =
    (typeof obj.content === "string" && obj.content.trim()) ||
    (typeof obj.text === "string" && obj.text.trim()) ||
    (typeof obj.memory === "string" && obj.memory.trim()) ||
    (typeof obj.value === "string" && obj.value.trim()) ||
    (typeof obj.body === "string" && obj.body.trim()) ||
    "";

  if (!content) return null;
  return {
    title: rawTitle || `${providerLabel} Memory ${index + 1}`,
    bodyMd: content,
  };
}

function tryParseJsonCandidates(
  rawText: string,
  provider: ImportProvider
): RawCandidate[] | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const providerLabel = PROVIDER_DISPLAY_NAMES[provider];
  let items: unknown[] | null = null;

  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.memories)) {
      items = obj.memories;
    } else if (Array.isArray(obj.conversations)) {
      items = obj.conversations;
    } else if (Array.isArray(obj.savedInfo)) {
      items = obj.savedInfo;
    } else if (Array.isArray(obj.saved_info)) {
      items = obj.saved_info;
    } else if (Array.isArray(obj.items)) {
      items = obj.items;
    } else if (Array.isArray(obj.notes)) {
      items = obj.notes;
    } else {
      const single = parseJsonEntryToCandidate(obj, providerLabel, 0);
      return single ? [single] : [];
    }
  }

  if (!items) return [];

  const candidates: RawCandidate[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const candidate = parseJsonEntryToCandidate(items[i], providerLabel, i);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
}

function splitMarkdownSections(
  rawText: string,
  fallbackTitle: string
): RawCandidate[] {
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];

  const lines = normalized.split("\n");
  const sections: Array<{ title: string; lines: string[] }> = [];
  let currentTitle: string | null = null;
  let currentLines: string[] = [];

  for (const line of lines) {
    const headingMatch = line.match(/^#{1,2}\s+(.+?)\s*#*$/);
    if (headingMatch) {
      if (currentLines.join("\n").trim()) {
        sections.push({
          title: currentTitle || fallbackTitle,
          lines: currentLines,
        });
      }
      currentTitle = headingMatch[1].trim();
      currentLines = [];
      continue;
    }
    currentLines.push(line);
  }

  if (currentLines.join("\n").trim()) {
    sections.push({
      title: currentTitle || fallbackTitle,
      lines: currentLines,
    });
  }

  return sections
    .map((sec) => ({
      title: sec.title,
      bodyMd: sec.lines.join("\n").trim(),
    }))
    .filter((sec) => sec.bodyMd.length > 0);
}

function parseBulletOrParagraphList(
  rawText: string,
  provider: ImportProvider,
  sourceLabel?: string
): { candidates: RawCandidate[]; skippedSensitive: SkippedSensitivePage[] } {
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return { candidates: [], skippedSensitive: [] };
  }

  const providerLabel = sourceLabel?.trim() || PROVIDER_DISPLAY_NAMES[provider];
  const lines = normalized.split("\n");
  const hasBullets = lines.some((l) => /^\s*(?:[-*•]|\d+[.)])\s+/.test(l));

  const items: string[] = [];
  if (hasBullets) {
    let buffer = "";
    for (const line of lines) {
      const bulletMatch = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*)$/);
      if (bulletMatch) {
        if (buffer.trim()) items.push(buffer.trim());
        buffer = bulletMatch[1].trim();
      } else if (line.trim()) {
        buffer = buffer ? `${buffer} ${line.trim()}` : line.trim();
      } else if (buffer.trim()) {
        items.push(buffer.trim());
        buffer = "";
      }
    }
    if (buffer.trim()) items.push(buffer.trim());
  } else {
    const paragraphs = normalized
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (paragraphs.length > 1) {
      items.push(...paragraphs);
    } else {
      const nonEmptyLines = lines.map((l) => l.trim()).filter(Boolean);
      items.push(...nonEmptyLines);
    }
  }

  const grouped: Record<ImportedPageType, string[]> = {
    preference: [],
    project: [],
    note: [],
  };
  const skippedSensitive: SkippedSensitivePage[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const check = detectSensitiveMemoryContent(item);
    if (!check.ok) {
      skippedSensitive.push({
        title: `${providerLabel} Item ${i + 1}`,
        reason: check.message,
      });
      continue;
    }
    const category = inferPageType("", item);
    grouped[category].push(item);
  }

  const categoryTitles: Record<ImportedPageType, string> = {
    preference: `${providerLabel} Preferences`,
    project: `${providerLabel} Projects`,
    note: `${providerLabel} Notes`,
  };

  const candidates: RawCandidate[] = [];
  for (const pageType of ["preference", "project", "note"] as const) {
    const bucket = grouped[pageType];
    if (bucket.length === 0) continue;
    const bodyMd =
      bucket.length === 1 ? bucket[0] : bucket.map((item) => `- ${item}`).join("\n");
    candidates.push({
      title: categoryTitles[pageType],
      bodyMd,
      explicitType: pageType,
    });
  }

  return { candidates, skippedSensitive };
}

export function parseExternalMemoryImport(
  input: ParseExternalMemoryImportInput
): ImportParseResult {
  const { provider, rawText, sourceLabel } = input;
  const trimmed = typeof rawText === "string" ? rawText.trim() : "";
  if (!trimmed) {
    return {
      provider,
      pages: [],
      skippedSensitive: [],
    };
  }

  const fallbackTitle = sourceLabel?.trim() || `${PROVIDER_DISPLAY_NAMES[provider]} Notes`;
  let rawCandidates: RawCandidate[] = [];
  const skippedSensitive: SkippedSensitivePage[] = [];

  if (provider === "markdown") {
    rawCandidates = splitMarkdownSections(trimmed, fallbackTitle);
  } else {
    const jsonCandidates = tryParseJsonCandidates(trimmed, provider);
    if (jsonCandidates !== null) {
      rawCandidates = jsonCandidates;
    } else if (/^#{1,2}\s+\S/m.test(trimmed)) {
      rawCandidates = splitMarkdownSections(trimmed, fallbackTitle);
    } else {
      const parsed = parseBulletOrParagraphList(trimmed, provider, sourceLabel);
      rawCandidates = parsed.candidates;
      skippedSensitive.push(...parsed.skippedSensitive);
    }
  }

  const usedSlugs = new Set<string>();
  const pages: ParsedImportPage[] = [];

  for (const candidate of rawCandidates) {
    const title = candidate.title.trim() || fallbackTitle;
    const bodyMd = candidate.bodyMd.trim();
    if (!bodyMd) continue;

    const sensitive = detectSensitiveMemoryContent(`${title}\n${bodyMd}`);
    if (!sensitive.ok) {
      skippedSensitive.push({
        title,
        reason: sensitive.message,
      });
      continue;
    }

    const pageType = candidate.explicitType ?? inferPageType(title, bodyMd);
    const slug = buildUniqueSlug(provider, title, usedSlugs);

    pages.push({
      slug,
      title,
      bodyMd,
      pageType,
      tags: ["imported", provider],
    });
  }

  return {
    provider,
    pages,
    skippedSensitive,
  };
}
