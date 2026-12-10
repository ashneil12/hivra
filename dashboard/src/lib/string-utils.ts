export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function trimLeadingSlashes(value: string): string {
  let start = 0;
  while (start < value.length && value.charCodeAt(start) === 47) {
    start += 1;
  }
  return start === 0 ? value : value.slice(start);
}

export function trimCharEnd(value: string, ch: string): string {
  const code = ch.charCodeAt(0);
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === code) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

export function trimChar(value: string, ch: string): string {
  const code = ch.charCodeAt(0);
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === code) start += 1;
  while (end > start && value.charCodeAt(end - 1) === code) end -= 1;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

function parseUrlHostname(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).hostname.toLowerCase();
  } catch {
    if (!trimmed.includes("://")) {
      try {
        return new URL(`https://${trimmed}`).hostname.toLowerCase();
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function hasHostname(rawUrl: string | null | undefined, expectedHost: string): boolean {
  if (!rawUrl) return false;
  const host = parseUrlHostname(rawUrl);
  return host === expectedHost.trim().toLowerCase();
}

export function hasHostnameSuffix(rawUrl: string | null | undefined, suffix: string): boolean {
  if (!rawUrl) return false;
  const host = parseUrlHostname(rawUrl);
  if (!host) return false;
  const normalized = suffix.trim().toLowerCase();
  if (!normalized) return false;
  return normalized.startsWith(".")
    ? host.endsWith(normalized) && host.length > normalized.length
    : host === normalized || host.endsWith(`.${normalized}`);
}
