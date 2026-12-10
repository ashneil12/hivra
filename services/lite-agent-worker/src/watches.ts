export type WatchSourceKind = "github_releases" | "github_file" | "github_commits" | "url";

export type CheckOutcome =
  | "unchanged"
  | "silent"
  | "pinged"
  | "stopped_mid_check"
  | "baseline"
  | "error";

export interface WatchLink {
  label: string;
  url: string;
}

export interface WatchCheckEntry {
  checkedAt: number;
  outcome: CheckOutcome;
  changed: boolean;
  reason: string | null;
  links?: WatchLink[];
}

export interface ProactiveStatusView {
  lastCheckedAt: number | null;
  lastOutcome: CheckOutcome | null;
  lastOutcomeReason: string | null;
  lastPingedAt: number | null;
  lastPingReason: string | null;
}

export interface NormalizedWatchSource {
  kind: WatchSourceKind;
  fetchUrl: string;
  htmlUrl: string;
  label: string;
  fallbackApiUrl?: string;
}

export interface WatchProbeSnapshot {
  primarySummary: string;
  compareSummary: string | null;
}

export interface WatchProbeResult {
  ok: true;
  notModified: boolean;
  fingerprint: string | null;
  etag: string | null;
  snapshot: WatchProbeSnapshot | null;
  links: WatchLink[];
}

export interface WatchProbeError {
  ok: false;
  error: string;
}

const MAX_PROBE_BYTES = 64 * 1024;
const MAX_GITHUB_JSON_BYTES = 512 * 1024;
const PROBE_TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 2;
const MAX_SNIPPET_CHARS = 1_800;
const MAX_REASON_CHARS = 220;
const GITHUB_SLUG = /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})$/;
const IPV4_LITERAL = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const NUMERIC_OR_HEX_HOST = /^(?:0x[0-9a-f]+|\d+)$/i;
const DISALLOWED_HOST_SUFFIXES = [
  ".local",
  ".internal",
  ".localhost",
  ".lan",
  ".home",
  ".arpa",
  ".localdomain",
  ".corp",
  ".intranet",
  ".private",
  ".svc",
  ".cluster.local",
  ".nip.io",
  ".sslip.io",
  ".xip.io",
  ".localtest.me",
  ".lvh.me",
  ".vcap.me",
  ".traefik.me",
];
const DISALLOWED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata",
  "instance-data",
  "nip.io",
  "sslip.io",
  "xip.io",
  "localtest.me",
  "lvh.me",
  "vcap.me",
  "traefik.me",
]);

const encoder = new TextEncoder();

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

function isSafeGithubSegment(seg: string): boolean {
  if (!seg || seg === "." || seg === ".." || seg.length > 100) return false;
  const decoded = decodeURIComponentSafe(seg);
  if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
    return false;
  }
  return /^[A-Za-z0-9_.-]+$/.test(seg);
}

function decodeURIComponentSafe(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

export function isValidCheckOutcome(raw: unknown): raw is CheckOutcome {
  return (
    raw === "unchanged" ||
    raw === "silent" ||
    raw === "pinged" ||
    raw === "stopped_mid_check" ||
    raw === "baseline" ||
    raw === "error"
  );
}

export function isSafePublicHttpsUrl(raw: string): boolean {
  try {
    const trimmed = raw.trim();
    const schemeIdx = trimmed.indexOf("://");
    if (schemeIdx === -1) return false;
    const afterScheme = trimmed.slice(schemeIdx + 3);
    const pathStart = afterScheme.indexOf("/");
    if (pathStart !== -1) {
      const rawPath = afterScheme.slice(pathStart).split(/[?#]/, 1)[0];
      if (rawPath.includes("\\")) return false;
      for (const seg of rawPath.split("/")) {
        const decoded = decodeURIComponentSafe(seg);
        if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
          return false;
        }
      }
    }
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== "443") return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || host.endsWith(".") || host.includes("..")) return false;
    const labels = host.split(".");
    if (labels.length < 2 || labels.some((l) => !l)) return false;
    if (host.startsWith("[") || host.includes(":")) return false;
    if (IPV4_LITERAL.test(host) || NUMERIC_OR_HEX_HOST.test(host)) return false;
    if (DISALLOWED_HOSTS.has(host)) return false;
    for (const suffix of DISALLOWED_HOST_SUFFIXES) {
      if (host.endsWith(suffix)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function encodeMarkdownUrl(url: string): string {
  return url
    .replaceAll("(", "%28")
    .replaceAll(")", "%29")
    .replaceAll("[", "%5B")
    .replaceAll("]", "%5D");
}

export function normalizeWatchSource(
  rawInput: string,
  explicitLabel?: string | null,
): NormalizedWatchSource | null {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 500) return null;

  const customLabel =
    typeof explicitLabel === "string" && explicitLabel.trim()
      ? explicitLabel.replace(/\s+/g, " ").trim().slice(0, 60)
      : null;

  const slugMatch = GITHUB_SLUG.exec(trimmed);
  if (slugMatch) {
    const owner = slugMatch[1];
    const repo = slugMatch[2].replace(/\.git$/i, "");
    if (!isSafeGithubSegment(owner) || !isSafeGithubSegment(repo)) return null;
    return {
      kind: "github_releases",
      fetchUrl: `https://api.github.com/repos/${owner}/${repo}/releases/latest`,
      fallbackApiUrl: `https://api.github.com/repos/${owner}/${repo}/tags?per_page=5`,
      htmlUrl: `https://github.com/${owner}/${repo}/releases`,
      label: customLabel ?? `${repo} releases`,
    };
  }

  if (!isSafePublicHttpsUrl(trimmed)) return null;
  const parsed = new URL(trimmed);
  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split("/").filter(Boolean);

  if (host === "github.com" && segments.length >= 2) {
    const owner = segments[0];
    const repo = segments[1].replace(/\.git$/i, "");
    if (!isSafeGithubSegment(owner) || !isSafeGithubSegment(repo)) return null;
    if (segments[2] === "blob" && segments.length >= 5) {
      const ref = segments[3];
      const fileSegments = segments.slice(4);
      if (
        !isSafeGithubSegment(ref) ||
        fileSegments.some((s) => decodeURIComponentSafe(s) === "." || decodeURIComponentSafe(s) === "..")
      ) {
        return null;
      }
      const filePath = fileSegments.join("/");
      const basename = fileSegments[fileSegments.length - 1] || repo;
      return {
        kind: "github_file",
        fetchUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}`,
        htmlUrl: `https://github.com/${owner}/${repo}/blob/${ref}/${filePath}`,
        label: customLabel ?? basename.slice(0, 60),
      };
    }
    if (segments[2] === "commits") {
      const ref = segments[3] ? encodeURIComponent(segments[3]) : "";
      return {
        kind: "github_commits",
        fetchUrl: ref
          ? `https://api.github.com/repos/${owner}/${repo}/commits?sha=${ref}&per_page=5`
          : `https://api.github.com/repos/${owner}/${repo}/commits?per_page=5`,
        htmlUrl: trimTrailingSlashes(parsed.toString()),
        label: customLabel ?? `${repo} commits`,
      };
    }
    if (segments.length === 2 || segments[2] === "releases" || segments[2] === "tags") {
      return {
        kind: "github_releases",
        fetchUrl: `https://api.github.com/repos/${owner}/${repo}/releases/latest`,
        fallbackApiUrl: `https://api.github.com/repos/${owner}/${repo}/tags?per_page=5`,
        htmlUrl: `https://github.com/${owner}/${repo}/releases`,
        label: customLabel ?? `${repo} releases`,
      };
    }
  }

  if (host === "raw.githubusercontent.com" && segments.length >= 4) {
    const owner = segments[0];
    const repo = segments[1];
    const ref = segments[2];
    const fileSegments = segments.slice(3);
    if (
      !isSafeGithubSegment(owner) ||
      !isSafeGithubSegment(repo) ||
      !isSafeGithubSegment(ref) ||
      fileSegments.some((s) => decodeURIComponentSafe(s) === "." || decodeURIComponentSafe(s) === "..")
    ) {
      return null;
    }
    const filePath = fileSegments.join("/");
    const basename = fileSegments[fileSegments.length - 1] || repo;
    return {
      kind: "github_file",
      fetchUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}`,
      htmlUrl: `https://github.com/${owner}/${repo}/blob/${ref}/${filePath}`,
      label: customLabel ?? basename.slice(0, 60),
    };
  }

  if (host === "api.github.com" && segments[0] === "repos" && segments.length >= 4) {
    const owner = segments[1];
    const repo = segments[2];
    if (!isSafeGithubSegment(owner) || !isSafeGithubSegment(repo)) return null;
    if (segments[3] === "releases") {
      return {
        kind: "github_releases",
        fetchUrl: `https://api.github.com/repos/${owner}/${repo}/releases/latest`,
        fallbackApiUrl: `https://api.github.com/repos/${owner}/${repo}/tags?per_page=5`,
        htmlUrl: `https://github.com/${owner}/${repo}/releases`,
        label: customLabel ?? `${repo} releases`,
      };
    }
    if (segments[3] === "commits") {
      return {
        kind: "github_commits",
        fetchUrl: `https://api.github.com/repos/${owner}/${repo}/commits?per_page=5`,
        htmlUrl: `https://github.com/${owner}/${repo}/commits`,
        label: customLabel ?? `${repo} commits`,
      };
    }
  }

  return {
    kind: "url",
    fetchUrl: parsed.toString(),
    htmlUrl: parsed.toString(),
    label: customLabel ?? host.replace(/^www\./, ""),
  };
}

async function readBoundedText(response: Response, maxBytes = MAX_PROBE_BYTES): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    return text.slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength <= remaining) {
        chunks.push(value);
        total += value.byteLength;
      } else {
        chunks.push(value.slice(0, remaining));
        total += remaining;
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

interface SafeFetchResult {
  status: number;
  etag: string | null;
  contentType: string;
  text: string;
  finalUrl: string;
}

async function safeWatchFetch(
  url: string,
  options: { etag?: string | null; accept?: string; maxBytes?: number } = {},
): Promise<SafeFetchResult> {
  let currentUrl = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isSafePublicHttpsUrl(currentUrl)) {
      throw new Error("watch_url_not_allowed");
    }
    const headers: Record<string, string> = {
      "user-agent": "Hivra-Pip-Watch/1.0",
      accept: options.accept ?? "application/json, text/plain, text/html;q=0.8",
    };
    const sentEtag = Boolean(options.etag && hop === 0);
    if (sentEtag && options.etag) {
      headers["if-none-match"] = options.etag;
    }
    const response = await fetch(currentUrl, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const etag = response.headers.get("etag");
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (response.status === 304) {
      await response.body?.cancel().catch(() => {});
      if (!sentEtag) {
        throw new Error("watch_unsolicited_304");
      }
      return { status: 304, etag: etag ?? options.etag ?? null, contentType, text: "", finalUrl: currentUrl };
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location || hop === MAX_REDIRECTS) {
        throw new Error(`watch_redirect_blocked_${response.status}`);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      if (!isSafePublicHttpsUrl(nextUrl)) {
        throw new Error("watch_redirect_not_allowed");
      }
      currentUrl = nextUrl;
      continue;
    }

    const text = await readBoundedText(response, options.maxBytes ?? MAX_PROBE_BYTES);
    return { status: response.status, etag, contentType, text, finalUrl: currentUrl };
  }
  throw new Error("watch_redirect_limit");
}

function stripHtmlLinear(html: string): string {
  let out = "";
  let inTag = false;
  let skipTag: "script" | "style" | null = null;
  const lower = html.toLowerCase();
  let i = 0;
  while (i < html.length) {
    if (skipTag) {
      const closeToken = `</${skipTag}`;
      const endIdx = lower.indexOf(closeToken, i);
      if (endIdx === -1) break;
      const closeBracket = html.indexOf(">", endIdx);
      if (closeBracket === -1) break;
      i = closeBracket + 1;
      skipTag = null;
      continue;
    }
    const ch = html[i];
    if (ch === "<") {
      if (lower.startsWith("<script", i)) {
        skipTag = "script";
        i += 7;
        continue;
      }
      if (lower.startsWith("<style", i)) {
        skipTag = "style";
        i += 6;
        continue;
      }
      inTag = true;
      out += " ";
      i += 1;
      continue;
    }
    if (ch === ">") {
      inTag = false;
      i += 1;
      continue;
    }
    if (!inTag) out += ch;
    i += 1;
  }
  return out.replace(/\s+/g, " ").trim();
}

interface SingleProbeOutput {
  notModified: boolean;
  fingerprint: string | null;
  etag: string | null;
  summary: string;
  link: WatchLink;
}

async function probeSingleSource(
  source: NormalizedWatchSource,
  previousEtag: string | null,
): Promise<SingleProbeOutput> {
  if (source.kind === "github_releases") {
    const res = await safeWatchFetch(source.fetchUrl, {
      etag: previousEtag,
      accept: "application/vnd.github+json",
      maxBytes: MAX_GITHUB_JSON_BYTES,
    });
    if (res.status === 304) {
      return {
        notModified: true,
        fingerprint: null,
        etag: res.etag,
        summary: "",
        link: { label: source.label, url: source.htmlUrl },
      };
    }
    if (res.status === 404 && source.fallbackApiUrl) {
      const tagsRes = await safeWatchFetch(source.fallbackApiUrl, {
        etag: previousEtag,
        accept: "application/vnd.github+json",
        maxBytes: MAX_GITHUB_JSON_BYTES,
      });
      if (tagsRes.status === 304) {
        return {
          notModified: true,
          fingerprint: null,
          etag: tagsRes.etag,
          summary: "",
          link: { label: source.label, url: source.htmlUrl },
        };
      }
      if (tagsRes.status < 200 || tagsRes.status >= 300) {
        throw new Error(`github_tags_http_${tagsRes.status}`);
      }
      let tags: Array<{ name?: string; commit?: { sha?: string } }>;
      try {
        tags = JSON.parse(tagsRes.text) as Array<{ name?: string; commit?: { sha?: string } }>;
      } catch {
        throw new Error("github_tags_invalid_json");
      }
      const top = Array.isArray(tags) ? tags.slice(0, 5) : [];
      const key = top.map((t) => `${t.name ?? ""}@${(t.commit?.sha ?? "").slice(0, 12)}`).join("|");
      const fingerprint = await sha256Hex(`gh_tags:${key}`);
      const summary = top.length > 0
        ? `Latest tags: ${top.map((t) => `${t.name ?? "?"} (${(t.commit?.sha ?? "").slice(0, 8)})`).join(", ")}`
        : "No tags found.";
      return {
        notModified: false,
        fingerprint,
        etag: tagsRes.etag,
        summary,
        link: { label: source.label, url: source.htmlUrl },
      };
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`github_releases_http_${res.status}`);
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(res.text) as unknown;
    } catch {
      throw new Error("github_releases_invalid_json");
    }
    const data = (Array.isArray(parsedJson) ? parsedJson[0] ?? {} : parsedJson ?? {}) as {
      tag_name?: string;
      name?: string;
      published_at?: string;
      html_url?: string;
      body?: string;
    };
    const tag = typeof data.tag_name === "string" ? data.tag_name : "";
    const name = typeof data.name === "string" ? data.name : tag;
    const publishedAt = typeof data.published_at === "string" ? data.published_at : "";
    const htmlUrl =
      typeof data.html_url === "string" && isSafePublicHttpsUrl(data.html_url)
        ? data.html_url
        : source.htmlUrl;
    const body = typeof data.body === "string" ? data.body.trim().slice(0, MAX_SNIPPET_CHARS) : "";
    const fingerprint = await sha256Hex(`gh_release:${tag}|${publishedAt}|${name}`);
    const summary = [
      `Latest release: ${tag || name}${name && name !== tag ? ` (${name})` : ""}`,
      publishedAt ? `Published: ${publishedAt}` : "",
      body ? `Notes:\n${body}` : "",
    ]
      .filter(Boolean)
      .join("\n")
      .slice(0, MAX_SNIPPET_CHARS);
    return {
      notModified: false,
      fingerprint,
      etag: res.etag,
      summary,
      link: { label: source.label || "Release notes", url: htmlUrl },
    };
  }

  if (source.kind === "github_commits") {
    const res = await safeWatchFetch(source.fetchUrl, {
      etag: previousEtag,
      accept: "application/vnd.github+json",
      maxBytes: MAX_GITHUB_JSON_BYTES,
    });
    if (res.status === 304) {
      return {
        notModified: true,
        fingerprint: null,
        etag: res.etag,
        summary: "",
        link: { label: source.label, url: source.htmlUrl },
      };
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`github_commits_http_${res.status}`);
    }
    const items = JSON.parse(res.text) as Array<{
      sha?: string;
      html_url?: string;
      commit?: { message?: string; author?: { date?: string } };
    }>;
    const list = Array.isArray(items) ? items.slice(0, 5) : [];
    const fingerprint = await sha256Hex(`gh_commits:${list.map((c) => c.sha ?? "").join("|")}`);
    const lines = list.map((c) => {
      const sha = (c.sha ?? "").slice(0, 8);
      const firstLine = (c.commit?.message ?? "").split("\n")[0].slice(0, 120);
      const date = c.commit?.author?.date ?? "";
      return `- ${sha} (${date}): ${firstLine}`;
    });
    const topUrl =
      list[0]?.html_url && isSafePublicHttpsUrl(list[0].html_url)
        ? list[0].html_url
        : source.htmlUrl;
    return {
      notModified: false,
      fingerprint,
      etag: res.etag,
      summary: (lines.length > 0 ? `Recent commits:\n${lines.join("\n")}` : "No commits returned.").slice(
        0,
        MAX_SNIPPET_CHARS,
      ),
      link: { label: source.label, url: topUrl },
    };
  }

  const res = await safeWatchFetch(source.fetchUrl, { etag: previousEtag });
  if (res.status === 304) {
    return {
      notModified: true,
      fingerprint: null,
      etag: res.etag,
      summary: "",
      link: { label: source.label, url: source.htmlUrl },
    };
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`watch_http_${res.status}`);
  }
  const normalized = res.contentType.includes("text/html")
    ? stripHtmlLinear(res.text)
    : res.text.trim();
  const fingerprint = await sha256Hex(`${source.kind}:${normalized.slice(0, 32_768)}`);
  return {
    notModified: false,
    fingerprint,
    etag: res.etag,
    summary: normalized.slice(0, MAX_SNIPPET_CHARS),
    link: { label: source.label, url: source.htmlUrl },
  };
}

export async function probeWatchSources(input: {
  sourceUrl: string;
  sourceLabel?: string | null;
  compareUrl?: string | null;
  compareLabel?: string | null;
  lastEtag?: string | null;
}): Promise<WatchProbeResult | WatchProbeError> {
  const primary = normalizeWatchSource(input.sourceUrl, input.sourceLabel);
  if (!primary) return { ok: false, error: "invalid_source_url" };

  const compare = input.compareUrl
    ? normalizeWatchSource(input.compareUrl, input.compareLabel)
    : null;
  if (input.compareUrl && !compare) {
    return { ok: false, error: "invalid_compare_url" };
  }

  try {
    const primaryOut = await probeSingleSource(primary, compare ? null : input.lastEtag ?? null);
    if (!compare && primaryOut.notModified) {
      return {
        ok: true,
        notModified: true,
        fingerprint: null,
        etag: primaryOut.etag,
        snapshot: null,
        links: [primaryOut.link],
      };
    }

    let compareOut: SingleProbeOutput | null = null;
    if (compare) {
      compareOut = await probeSingleSource(compare, null);
    }

    const combinedFp = compareOut
      ? await sha256Hex(`${primaryOut.fingerprint ?? ""}|${compareOut.fingerprint ?? ""}`)
      : primaryOut.fingerprint;

    const links: WatchLink[] = [primaryOut.link];
    if (compareOut) links.push(compareOut.link);

    return {
      ok: true,
      notModified: false,
      fingerprint: combinedFp,
      etag: compare ? null : primaryOut.etag,
      snapshot: {
        primarySummary: primaryOut.summary,
        compareSummary: compareOut ? compareOut.summary : null,
      },
      links,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message.slice(0, 120) : "watch_probe_failed",
    };
  }
}

export interface ParsedCheckVerdict {
  silent: boolean;
  reason: string | null;
  messageText: string;
}

const SILENT_TOKEN_PATTERN =
  /^(?:\*\*|__|[`"'[(])*\s*(NO_NUDGE|NO_CHANGE|NOTHING_TO_REPORT|SILENT|SKIP_PING)\b(?:\*\*|__|[`"'\])])*(?:\s*(?:[:\-—|.,]|\s)\s*(.*))?$/i;

function stripMarkdownLinksLinear(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "[") {
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          out += text.slice(i + 1, closeBracket);
          i = closeParen + 1;
          continue;
        }
      }
    }
    out += text[i];
    i += 1;
  }
  return out;
}

function extractPingReasonLine(trimmedLine: string): string | null {
  if (!trimmedLine.toUpperCase().startsWith("PING_REASON")) return null;
  const colonIdx = trimmedLine.indexOf(":");
  if (colonIdx === -1) return null;
  const prefix = trimmedLine.slice(0, colonIdx).trim();
  if (prefix.toUpperCase() !== "PING_REASON") return null;
  const rest = trimmedLine.slice(colonIdx + 1).replace(/\s+/g, " ").trim();
  return rest ? rest.slice(0, MAX_REASON_CHARS) : null;
}

export function parseCheckVerdict(rawText: string): ParsedCheckVerdict {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { silent: true, reason: "Nothing worth pinging about.", messageText: "" };
  }

  const lines = trimmed.split(/\r?\n/);
  const firstNonEmptyIdx = lines.findIndex((line) => line.trim().length > 0);
  const firstLine = firstNonEmptyIdx >= 0 ? lines[firstNonEmptyIdx].trim() : "";
  const silentMatch = SILENT_TOKEN_PATTERN.exec(firstLine);
  if (silentMatch) {
    const inlineReason = (silentMatch[2] ?? "").replace(/^\((.*)\)$/, "$1").replace(/\s+/g, " ").trim();
    const restReason = lines
      .slice(firstNonEmptyIdx + 1)
      .map((l) => l.trim())
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    const reason = (inlineReason || restReason || "Nothing worth interrupting for.").slice(
      0,
      MAX_REASON_CHARS,
    );
    return { silent: true, reason, messageText: "" };
  }

  let extractedReason: string | null = null;
  const keptLines: string[] = [];
  for (const line of lines) {
    const parsedReason = extractPingReasonLine(line.trim());
    if (parsedReason !== null) {
      extractedReason = parsedReason;
      continue;
    }
    keptLines.push(line);
  }

  const messageText = keptLines.join("\n").trim();
  if (!messageText) {
    return { silent: true, reason: extractedReason ?? "Nothing worth pinging about.", messageText: "" };
  }

  const fallbackReason = stripMarkdownLinksLinear(messageText)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);

  return {
    silent: false,
    reason: extractedReason || fallbackReason || "Update detected.",
    messageText,
  };
}

export function sanitizeWatchMessageLinks(text: string, allowedLinks: WatchLink[]): { text: string; presentUrls: Set<string> } {
  const allowedSet = new Set(
    allowedLinks.filter((l) => isSafePublicHttpsUrl(l.url)).map((l) => encodeMarkdownUrl(l.url)),
  );
  const rawAllowedMap = new Map<string, string>();
  for (const link of allowedLinks) {
    if (isSafePublicHttpsUrl(link.url)) {
      const encoded = encodeMarkdownUrl(link.url);
      rawAllowedMap.set(link.url, encoded);
      rawAllowedMap.set(encoded, encoded);
    }
  }

  const presentUrls = new Set<string>();
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "[") {
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const label = text.slice(i + 1, closeBracket);
          const url = text.slice(closeBracket + 2, closeParen).trim();
          const matchedEncoded = rawAllowedMap.get(url);
          if (matchedEncoded && allowedSet.has(matchedEncoded)) {
            presentUrls.add(matchedEncoded);
            out += `[${label.replace(/[[\]()]/g, "")}](${matchedEncoded})`;
          } else {
            out += label;
          }
          i = closeParen + 1;
          continue;
        }
      }
    }
    if (
      (text.startsWith("https://", i) || text.startsWith("http://", i)) &&
      (i === 0 || /[\s(<>]/.test(text[i - 1]))
    ) {
      let end = i;
      while (end < text.length && !/[\s)<>\]]/.test(text[end])) end += 1;
      const candidate = text.slice(i, end);
      const matchedEncoded = rawAllowedMap.get(candidate);
      if (matchedEncoded && allowedSet.has(matchedEncoded)) {
        presentUrls.add(matchedEncoded);
        out += matchedEncoded;
      }
      i = end;
      continue;
    }
    out += text[i];
    i += 1;
  }
  return { text: out, presentUrls };
}

export function attachVerifiedWatchLinks(text: string, links: WatchLink[]): string {
  const safeLinks = links.filter((l) => l.label.trim() && isSafePublicHttpsUrl(l.url));
  const { text: sanitized, presentUrls } = sanitizeWatchMessageLinks(text, safeLinks);
  if (safeLinks.length === 0) return sanitized;
  const missing = safeLinks.filter((l) => !presentUrls.has(encodeMarkdownUrl(l.url)));
  if (missing.length === 0) return sanitized;
  const footer = missing
    .map((l) => `[${l.label.replace(/[[\]()]/g, "")}](${encodeMarkdownUrl(l.url)})`)
    .join(" · ");
  return `${sanitized.trimEnd()}\n\n${footer}`;
}

export function parseStoredWatchLinks(raw: string | null | undefined): WatchLink[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: WatchLink[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.label === "string" &&
        rec.label.trim() &&
        typeof rec.url === "string" &&
        isSafePublicHttpsUrl(rec.url)
      ) {
        out.push({ label: rec.label.trim().slice(0, 60), url: rec.url });
      }
      if (out.length >= 4) break;
    }
    return out;
  } catch {
    return [];
  }
}
