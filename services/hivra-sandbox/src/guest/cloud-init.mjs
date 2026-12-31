import { createHash, createPublicKey } from "node:crypto";
import { SandboxError } from "../driver.mjs";
import { isBlockedSsrfHost } from "../providers/http.mjs";

export const LOCKED_DOWN_QGA_RPCS = Object.freeze([
  "guest-exec",
  "guest-exec-status",
  "guest-file-open",
  "guest-file-close",
  "guest-file-read",
  "guest-file-write",
  "guest-file-seek",
  "guest-file-flush",
  "guest-set-user-password",
  "guest-ssh-get-authorized-keys",
  "guest-ssh-add-authorized-keys",
  "guest-ssh-remove-authorized-keys",
]);

const SAFE_DEVICE_RE = /^\/dev\/(sd[b-z]|vd[b-z]|nvme0n[2-9]|nvme[1-9][0-9]*n[1-9][0-9]*)$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UNSAFE_SHELL_URL_RE = /['"`$\\;|\s\x00-\x1f\x7f]/;
const STRICT_SPKI_PEM_RE = /^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----$/;

export function assertSafeEnrollmentUrl(url, { allowInsecureLoopback = false } = {}) {
  const raw = String(url ?? "").trim();
  if (!raw || UNSAFE_SHELL_URL_RE.test(raw)) {
    throw new SandboxError("invalid_request", "Enrollment URL contains unsafe or disallowed characters.");
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new SandboxError("invalid_request", "Enrollment URL must be a valid https:// URL.");
  }
  const isLoopback =
    parsed.hostname === "127.0.0.1" || parsed.hostname === "::1" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && allowInsecureLoopback && isLoopback)) {
    throw new SandboxError("invalid_request", "Enrollment URL must use https://.");
  }
  if (parsed.username || parsed.password) {
    throw new SandboxError("invalid_request", "Enrollment URL must not embed credentials.");
  }
  if (parsed.hash || raw.includes("#")) {
    throw new SandboxError("invalid_request", "Enrollment URL must not contain a URL fragment.");
  }
  if (isBlockedSsrfHost(parsed.hostname, { allowLoopback: allowInsecureLoopback })) {
    throw new SandboxError("ssrf_blocked", `Refusing enrollment URL targeting blocked or metadata host: ${parsed.hostname}`);
  }
  const normalized = parsed.toString();
  if (UNSAFE_SHELL_URL_RE.test(normalized)) {
    throw new SandboxError("invalid_request", "Enrollment URL contains unsafe or disallowed characters.");
  }
  return normalized;
}

export function canonicalizeEd25519PublicKeyPem(rawPem, label = "controlPlanePublicKeyPem") {
  if (typeof rawPem !== "string" || rawPem.includes("\r")) {
    throw new SandboxError("invalid_request", `${label} must be a clean LF-only Ed25519 SPKI PEM.`);
  }
  const text = rawPem.trim();
  if (!text) {
    throw new SandboxError("invalid_request", `${label} must be a clean LF-only Ed25519 SPKI PEM.`);
  }
  if (/PRIVATE KEY/.test(text)) {
    throw new SandboxError("invalid_request", `${label} must be a public key (SPKI PEM), not a private key.`);
  }
  if (!STRICT_SPKI_PEM_RE.test(text)) {
    throw new SandboxError("invalid_request", `${label} must be a single Ed25519 SPKI PUBLIC KEY PEM block.`);
  }
  let pubKey;
  try {
    pubKey = createPublicKey(text);
  } catch {
    throw new SandboxError("invalid_request", `${label} must be a valid PEM public key.`);
  }
  if (pubKey.asymmetricKeyType !== "ed25519") {
    throw new SandboxError("invalid_request", `${label} must be an Ed25519 SPKI public key PEM.`);
  }
  return pubKey.export({ type: "spki", format: "pem" }).toString().replace(/\r\n/g, "\n").trim();
}

/**
 * Generates deterministic cloud-init user-data that:
 * 1. NEVER embeds a plaintext LUKS2 DEK in cloud-init user-data or metadata.
 * 2. Generates an ephemeral X25519 keypair in guest RAM to fetch a sealed DEK
 *    from `enrollmentUrl` (or formats, opens, and mounts an ephemeral RAM-only LUKS2 volume when `ephemeralShred` is true).
 * 3. Formats and mounts the encrypted LUKS2 workspace (`aes-xts-plain64`, 512-bit, `nodev,nosuid`).
 * 4. Purges all bootstrap SSH authorized keys and installs `00-hivra-lockdown.conf`.
 * 5. Blacklists all 12 QGA exec/file/password/ssh RPCs, restarts QGA, disables cloud-init, masks+stops serial-getty,
 *    and verifies `hivra-accessd` against its pinned SHA-256 before starting it.
 */
export function buildEncryptedCloudInit(spec) {
  const instanceId = String(spec?.instanceId || "").trim().toLowerCase();
  if (!UUID_RE.test(instanceId)) {
    throw new Error("buildEncryptedCloudInit requires a valid instanceId UUID.");
  }
  const device = String(spec?.workspaceDevice || "/dev/sdb").trim();
  if (!SAFE_DEVICE_RE.test(device)) {
    throw new Error(`Refusing unsafe or root workspace block device: ${device}`);
  }
  const accessdSha256 = String(spec?.accessdSha256 || "").trim().toLowerCase();
  if (!SHA256_HEX_RE.test(accessdSha256)) {
    throw new Error("buildEncryptedCloudInit requires a 64-hex accessdSha256.");
  }
  const controlPlanePublicKeyPem = canonicalizeEd25519PublicKeyPem(spec?.controlPlanePublicKeyPem);
  if (spec?.plaintextDek || spec?.dek || spec?.dekBase64) {
    throw new Error("Refusing to embed plaintext DEK inside cloud-init user-data.");
  }
  const ephemeralShred = Boolean(spec?.ephemeralShred);
  const enrollmentUrl = ephemeralShred
    ? null
    : assertSafeEnrollmentUrl(spec?.enrollmentUrl, {
        allowInsecureLoopback: Boolean(spec?.allowInsecureLoopback),
      });
  const qgaBlacklist = LOCKED_DOWN_QGA_RPCS.join(",");

  const sshdLockdown = [
    "PermitRootLogin no",
    "PasswordAuthentication no",
    "PubkeyAuthentication no",
    "KbdInteractiveAuthentication no",
    "ChallengeResponseAuthentication no",
    "DenyUsers *",
  ].join("\n");

  const workspaceBootstrapLines = ephemeralShred
    ? [
        "# Ephemeral-shred mode: generate 512-bit RAM-only key on tmpfs, open, mount, and shred keyfile",
        'EPH_KEY="/dev/shm/.hivra-ephemeral-dek"',
        'trap \'shred -u -n 1 "$EPH_KEY" 2>/dev/null || rm -f "$EPH_KEY"\' EXIT',
        'head -c 64 /dev/urandom > "$EPH_KEY"',
        'chmod 0600 "$EPH_KEY"',
        'cryptsetup luksFormat --type luks2 --cipher aes-xts-plain64 --key-size 512 --hash sha256 --batch-mode --key-file "$EPH_KEY" -- "$WORKSPACE_DEV"',
        'cryptsetup luksOpen --key-file "$EPH_KEY" -- "$WORKSPACE_DEV" hivra_workspace',
        'shred -u -n 1 "$EPH_KEY" || rm -f "$EPH_KEY"',
        "mkfs.ext4 -q -F /dev/mapper/hivra_workspace",
        "mkdir -p /var/lib/hivra-workspace",
        "chmod 0700 /var/lib/hivra-workspace",
        "mount -o nodev,nosuid /dev/mapper/hivra_workspace /var/lib/hivra-workspace",
        "chmod 0700 /var/lib/hivra-workspace",
      ]
    : [
        `# Persistent mode: fetch X25519-sealed DEK from ${enrollmentUrl} (never in user-data)`,
        `hivra-dek-enroll --instance-id "$INSTANCE_ID" --enrollment-url '${enrollmentUrl}' --device "$WORKSPACE_DEV" --mount-point /var/lib/hivra-workspace`,
        "chmod 0700 /var/lib/hivra-workspace",
      ];

  const bootstrapScript = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "umask 077",
    `INSTANCE_ID='${instanceId}'`,
    `WORKSPACE_DEV='${device}'`,
    `ACCESSD_SHA256='${accessdSha256}'`,
    ...workspaceBootstrapLines,
    "# Disable cloud-init permanently",
    "touch /etc/cloud/cloud-init.disabled",
    "# Blacklist all 12 QGA exec/file/password/ssh RPCs and reload QGA immediately",
    `printf 'DAEMON_ARGS="--block-rpcs=%s"\\n' '${qgaBlacklist}' > /etc/default/qemu-guest-agent`,
    "systemctl try-restart qemu-guest-agent || true",
    "systemctl mask --now serial-getty@ttyS0.service || true",
    "# Purge all bootstrap SSH authorized_keys and reload sshd before emitting Lockdown Receipt",
    "find /root /home -maxdepth 3 -path '*/.ssh/authorized_keys*' -exec shred -u -n 1 {} + 2>/dev/null || true",
    "systemctl reload ssh || systemctl reload sshd || true",
    "# Verify pinned hivra-accessd digest before starting",
    'printf "%s  /usr/local/lib/hivra/hivra-accessd.mjs\\n" "$ACCESSD_SHA256" | sha256sum -c -',
    "systemctl enable --now hivra-accessd.service",
  ].join("\n");

  const indent = (text, spaces) =>
    text
      .split("\n")
      .map((line) => `${" ".repeat(spaces)}${line}`)
      .join("\n");

  const userData = [
    "#cloud-config",
    "package_update: false",
    "write_files:",
    "  - path: /etc/ssh/sshd_config.d/00-hivra-lockdown.conf",
    "    permissions: '0644'",
    "    content: |",
    indent(sshdLockdown, 6),
    "  - path: /etc/hivra/cp-public-key.pem",
    "    permissions: '0644'",
    "    content: |",
    indent(controlPlanePublicKeyPem, 6),
    "  - path: /usr/local/sbin/hivra-bootstrap-lockdown.sh",
    "    permissions: '0700'",
    "    content: |",
    indent(bootstrapScript, 6),
    "runcmd:",
    "  - ['/usr/local/sbin/hivra-bootstrap-lockdown.sh']",
    "",
  ].join("\n");

  return {
    userData,
    userDataSha256: createHash("sha256").update(userData, "utf8").digest("hex"),
    lockedQgaRpcs: LOCKED_DOWN_QGA_RPCS,
    ephemeralShred,
  };
}
