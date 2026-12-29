export const REDACTED_MASK = "[redacted]";

const SENSITIVE_KEY_PATTERN =
  /(?:key|secret|token|password|passwd|passphrase|pwd|dsn|auth_?token|auth_?header|authorization|^auth$|cookie|credential|private|signature|salt|bearer|session_?id|_session)/i;
const SAFE_METADATA_KEY_PATTERN = /(?:^passed$|Count$|_count$)/;
const ENV_SECRET_KEY_PATTERN =
  /(?:key|secret|token|passw|pass|pwd|dsn|uri|url|private|salt|credential|cookie|signature|bearer|session)/i;
const PEM_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/g;
const BARE_BASE64_LINE_PATTERN = /^[A-Za-z0-9+/]{60,}={0,2}$/gm;
const URL_CREDENTIAL_PATTERN = /\b([a-z][a-z0-9+.-]{1,15}:\/\/)([^\s/@]{1,256})@/gi;
const JSON_AUTH_HEADER_PATTERN = /("(?:(?:Proxy-)?Authorization|Set-Cookie|Cookie)"\s*:\s*")([^"\r\n]+)(")/gi;
const AUTH_HEADER_PATTERN = /\b((?:Proxy-)?Authorization|Set-Cookie|Cookie)(\s*[:=]\s*)[^\r\n]+/gi;
const BEARER_PATTERN = /\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const URL_QUERY_SECRET_PATTERN = /([?&](?:token|code|api_?key|secret|password|access_token|refresh_token)=)([^&\s"']+)/gi;
const PREFIXED_TOKEN_PATTERN =
  /\b(?:hvu|hvd|hvx|hvo|hvc|hvk|hvn)_[A-Za-z0-9_-]{8,}|\bhbg_(?:live|canary)_[A-Za-z0-9_-]{32,}|\bhwo_[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{32,}|\bhvra_brain_v1_[A-Za-z0-9_-]{8,}|\b(?:ghp|gho|github_pat|glpat)_[A-Za-z0-9_-]{8,}|\b(?:sk-|sk_live_|whsec_)[A-Za-z0-9_-]{12,}/g;

function isBenignPublicHubUrl(value) {
  try {
    const parsed = new URL(String(value || "").trim());
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== "hivra.cloud" && host !== "canary.hermesos.cloud") return false;
    return parsed.pathname === "" || parsed.pathname === "/";
  } catch {
    return false;
  }
}

export class SecretRedactor {
  constructor(knownSecrets = []) {
    const deduped = new Set();
    for (const secret of knownSecrets) {
      if (typeof secret === "string" && secret.length >= 6) deduped.add(secret);
    }
    this.knownSecrets = [...deduped].sort((a, b) => b.length - a.length);
  }

  static fromEnv(env = process.env) {
    const secrets = [];
    for (const [key, value] of Object.entries(env || {})) {
      if (key === "PWD" || key === "OLDPWD") continue;
      if (typeof value === "string" && value.length >= 6 && ENV_SECRET_KEY_PATTERN.test(key)) {
        if (isBenignPublicHubUrl(value)) continue;
        secrets.push(value);
      }
    }
    return new SecretRedactor(secrets);
  }

  redactText(input) {
    let text = String(input ?? "");
    for (const secret of this.knownSecrets) {
      if (text.includes(secret)) text = text.split(secret).join(REDACTED_MASK);
    }
    text = text.replace(PEM_BLOCK_PATTERN, REDACTED_MASK);
    text = text.replace(BARE_BASE64_LINE_PATTERN, REDACTED_MASK);
    text = text.replace(URL_CREDENTIAL_PATTERN, `$1${REDACTED_MASK}@`);
    text = text.replace(JSON_AUTH_HEADER_PATTERN, `$1${REDACTED_MASK}$3`);
    text = text.replace(AUTH_HEADER_PATTERN, `$1$2${REDACTED_MASK}`);
    text = text.replace(BEARER_PATTERN, `$1$2${REDACTED_MASK}`);
    text = text.replace(URL_QUERY_SECRET_PATTERN, `$1${REDACTED_MASK}`);
    text = text.replace(PREFIXED_TOKEN_PATTERN, REDACTED_MASK);
    return text;
  }

  redactValue(value) {
    if (typeof value === "string") return this.redactText(value);
    if (Array.isArray(value)) return value.map((item) => this.redactValue(item));
    if (value && typeof value === "object") {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (SENSITIVE_KEY_PATTERN.test(k) && !SAFE_METADATA_KEY_PATTERN.test(k) && v !== null && v !== "" && typeof v !== "boolean" && typeof v !== "number") {
          out[k] = REDACTED_MASK;
        } else {
          out[k] = this.redactValue(v);
        }
      }
      return out;
    }
    return value;
  }
}
