import { createHash } from "node:crypto";

export const ALLOWED_SSH_KEY_TYPES = [
  "ssh-ed25519",
  "sk-ssh-ed25519@openssh.com",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
] as const;

export type AllowedSshKeyType = (typeof ALLOWED_SSH_KEY_TYPES)[number];

export const JIT_SSH_TTL_HOURS = [1, 24, 168, 720, 2160] as const;

export interface ParsedSshPublicKey {
  type: AllowedSshKeyType;
  keyBody: string;
  comment: string | null;
  fingerprint: string;
}

export interface JitSshGrant {
  id: string;
  loginUser: string;
  keyType: AllowedSshKeyType;
  keyBody: string;
  fingerprint: string;
  expiresAt: string;
  status: "active" | "revoked" | "expired";
}

const LOGIN_USER_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;
const GRANT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export function parseSshPublicKey(raw: string): ParsedSshPublicKey | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed || trimmed.length > 8192) return null;
  const parts = trimmed.split(/\s+/);
  const type = parts[0] as AllowedSshKeyType;
  const keyBody = parts[1] ?? "";
  if (!ALLOWED_SSH_KEY_TYPES.includes(type)) return null;
  if (keyBody.length < 24 || !/^[A-Za-z0-9+/]+=*$/.test(keyBody)) return null;

  const blob = Buffer.from(keyBody, "base64");
  if (blob.length < 8) return null;
  const declaredLen = blob.readUInt32BE(0);
  if (declaredLen <= 0 || declaredLen > blob.length - 4) return null;
  const declaredType = blob.subarray(4, 4 + declaredLen).toString("utf8");
  if (declaredType !== type) return null;

  const rawComment = parts.slice(2).join(" ");
  const cleanComment = rawComment.replace(/[^\x20-\x7E]/g, "").trim().slice(0, 120);
  const digestB64 = createHash("sha256").update(blob).digest("base64");
  let digestEnd = digestB64.length;
  while (digestEnd > 0 && digestB64.charCodeAt(digestEnd - 1) === 61) digestEnd -= 1;
  const digest = digestB64.slice(0, digestEnd);

  return {
    type,
    keyBody,
    comment: cleanComment || null,
    fingerprint: `SHA256:${digest}`,
  };
}

export function isValidLoginUser(loginUser: string): boolean {
  return LOGIN_USER_PATTERN.test(loginUser.trim());
}

export function isGrantExpired(grant: Pick<JitSshGrant, "expiresAt" | "status">, nowMs = Date.now()): boolean {
  if (grant.status !== "active") return true;
  const exp = Date.parse(grant.expiresAt);
  return !Number.isFinite(exp) || exp <= nowMs;
}

const ALLOWED_JIT_KEY_TYPE_PATTERN = /^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)$/;
const ALLOWED_JIT_KEY_BODY_PATTERN = /^[A-Za-z0-9+/=]{16,8192}$/;

export function buildGrantAuthorizedKeyLine(grant: Pick<JitSshGrant, "id" | "keyType" | "keyBody">): string {
  if (!GRANT_ID_PATTERN.test(grant.id)) {
    throw new Error("Invalid grant ID.");
  }
  if (!ALLOWED_JIT_KEY_TYPE_PATTERN.test(grant.keyType) || !ALLOWED_JIT_KEY_BODY_PATTERN.test(grant.keyBody)) {
    throw new Error("Invalid SSH public key.");
  }
  return `restrict,pty ${grant.keyType} ${grant.keyBody} hivra-jit:${grant.id}`;
}

export function buildInstallGrantCommand(grant: Pick<JitSshGrant, "id" | "loginUser" | "keyType" | "keyBody">): string {
  if (!isValidLoginUser(grant.loginUser)) {
    throw new Error("Invalid login user.");
  }
  const line = buildGrantAuthorizedKeyLine(grant);
  const b64 = Buffer.from(`${line}\n`, "utf8").toString("base64");
  return [
    `TARGET_HOME="$(getent passwd '${grant.loginUser}' 2>/dev/null | cut -d: -f6)";`,
    `if [ -z "$TARGET_HOME" ]; then echo "User not found: ${grant.loginUser}" >&2; exit 1; fi;`,
    `umask 077 && mkdir -p "$TARGET_HOME/.ssh" && printf '%s' '${b64}' | base64 -d >> "$TARGET_HOME/.ssh/authorized_keys" && chmod 600 "$TARGET_HOME/.ssh/authorized_keys" && { [ "$(id -u)" -ne 0 ] || chown -R '${grant.loginUser}' "$TARGET_HOME/.ssh"; }`,
  ].join(" ");
}

export function buildRevokeGrantCommand(grantId: string, loginUser?: string): string {
  if (!GRANT_ID_PATTERN.test(grantId)) {
    throw new Error("Invalid grant ID.");
  }
  if (loginUser !== undefined && !isValidLoginUser(loginUser)) {
    throw new Error("Invalid login user.");
  }
  const homeLookup = loginUser
    ? `TARGET_HOME="$(getent passwd '${loginUser}' 2>/dev/null | cut -d: -f6)"; if [ -z "$TARGET_HOME" ]; then echo "User not found: ${loginUser}" >&2; exit 1; fi;`
    : 'TARGET_HOME="$HOME";';
  return [
    homeLookup,
    'AK="$TARGET_HOME/.ssh/authorized_keys";',
    `if [ -f "$AK" ]; then grep -vE '[[:space:]]hivra-jit:${grantId}$' "$AK" > "$AK.tmp"; rc=$?; if [ "$rc" -gt 1 ]; then rm -f "$AK.tmp"; exit "$rc"; fi; mv "$AK.tmp" "$AK" && chmod 600 "$AK"; fi`,
  ].join(" ");
}
