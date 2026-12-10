const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function normalizeProjectSlug(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-");
  while (cleaned.startsWith("-") || cleaned.startsWith(".")) cleaned = cleaned.slice(1);
  while (cleaned.endsWith("-") || cleaned.endsWith(".")) cleaned = cleaned.slice(0, -1);
  cleaned = cleaned.slice(0, 64);
  if (!cleaned || !PROJECT_SLUG_RE.test(cleaned)) return null;
  return cleaned;
}

function containsBoundedPhrase(haystack: string, needle: string): boolean {
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    const before = idx === 0 ? "" : haystack[idx - 1];
    const after = idx + needle.length >= haystack.length ? "" : haystack[idx + needle.length];
    const beforeOk = !before || !/[a-z0-9]/.test(before);
    const afterOk = !after || !/[a-z0-9]/.test(after);
    if (beforeOk && afterOk) return true;
    idx = haystack.indexOf(needle, idx + 1);
  }
  return false;
}

export function detectExplicitProjectMention(
  query: string | null | undefined,
  knownProjects: readonly (string | null | undefined)[],
): string | null {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q || knownProjects.length === 0) return null;
  const tokens = new Set<string>();
  for (const rawTok of q.split(/[^a-z0-9._-]+/)) {
    let tok = rawTok;
    while (tok.startsWith(".") || tok.startsWith("-")) tok = tok.slice(1);
    while (tok.endsWith(".") || tok.endsWith("-")) tok = tok.slice(0, -1);
    if (tok) tokens.add(tok);
  }
  const unique = new Set<string>();
  for (const p of knownProjects) {
    const slug = normalizeProjectSlug(p);
    if (slug && slug.length >= 3) unique.add(slug);
  }
  const sorted = [...unique].sort((a, b) => b.length - a.length);
  for (const slug of sorted) {
    if (tokens.has(slug)) return slug;
    if (slug.includes("-") && containsBoundedPhrase(q, slug)) return slug;
    const spaced = slug.replace(/[-_]+/g, " ");
    if (spaced.includes(" ") && containsBoundedPhrase(q, spaced)) return slug;
  }
  return null;
}
