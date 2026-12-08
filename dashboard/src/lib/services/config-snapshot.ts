// config-snapshot.ts — host-orchestrated HermesOS config snapshot, the serverless
// (Vercel cron) half of the pipeline documented in ashneil12/HermesOSBackup/RUNBOOK.md
// (Option B). This is the fleet-consistent twin of the per-tenant restic backup
// (backup-vm-restic.sh + daily-instance-backups): a PVE host reads the chosen agent's
// allowlisted, non-secret config out of its `agent-<id>_webui-state` Docker volume over
// SSH (host-only /etc/hivra/keys/vm-orchestrator key), and the dashboard redacts +
// fail-closed-scans + pushes a human-readable, diffable snapshot to the private repo.
//
// WHY THIS SHAPE (vs the in-container original that died 2026-05-07)
//   The first pipeline ran INSIDE one webui container and pushed via a PAT baked into
//   that container's git remote. When the container was destroyed the job died silently:
//   no host owner, no schedule, no alert. This moves the export to the robust posture the
//   restic backup already uses, and crucially keeps the GitHub credential in Vercel env
//   (HERMESOS_BACKUP_GH_TOKEN) — it NEVER touches a host or a guest. The host only ever
//   stages allowlisted config to stdout; the redact/scan/push all happen in the function.
//
// SECURITY INVARIANTS (from RUNBOOK.md — do not violate)
//   - Allowlist-first. Never snapshot .env, auth.*, secrets/, sessions/, memories/,
//     logs/, *.db/*.sqlite*, cache/, runtimes, or opaque archives the text scanner can't
//     read (*.tar.gz/*.tgz/*.zip incl. skills/.curator_backups).
//   - config.yaml is redacted; the fail-closed scanner blocks any private-key block, PAT,
//     sk-/sk-ant- key, AWS key, or unredacted token:/secret:/password: config field.
//   - The GitHub credential is never committed to the repo and never placed on a guest.

import "server-only";

import { createHash } from "crypto";

import { SECRET_TOKEN_SHAPES } from "@/lib/command-output-redaction";
import { mapWithConcurrencyLimit } from "@/lib/concurrency";
import { buildHermesVmidBoundGuestSshPrelude, isHermesInstanceId } from "@/lib/proxmox/hermes-guest-ssh";

// ---------------------------------------------------------------------------------------
// Host staging script
// ---------------------------------------------------------------------------------------

// Markers framing the staged-file payload on stdout. Everything between BEGIN and END is a
// run of `FILE\t<relpath>\t<base64>` lines (one per staged file). base64 -w0 emits no tabs
// or newlines and relpaths contain no tabs, so the framing is unambiguous.
export const SNAPSHOT_FILES_BEGIN = "CONFIG_SNAPSHOT_FILES_BEGIN";
export const SNAPSHOT_FILES_END = "CONFIG_SNAPSHOT_FILES_END";

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export interface StagingTarget {
  instanceId: string;
  vmid: number;
  /** Optional; the host derives it from `qm config <vmid>` when omitted. */
  guestIp?: string | null;
}

/**
 * Build the bash that runs ON the PVE host (via runProxmoxHostScript) to stage the
 * allowlisted config subset out of the guest's webui-state volume and emit it as
 * FILE<TAB>relpath<TAB>base64 lines on stdout. The host reaches the guest with its own
 * /etc/hivra/keys/vm-orchestrator key (never placed on the guest); diagnostics go to
 * stderr so they don't pollute the framed payload.
 */
const GUEST_SNAPSHOT_COLLECTOR_PY = String.raw`import base64, os, re, stat, sys

root = sys.argv[1]
begin_marker = sys.argv[2]
end_marker = sys.argv[3]

SAFE_PROFILE = re.compile(r"^[A-Za-z0-9._-]+$")
TOP_FILES = ("config.yaml", "SOUL.md", "channel_directory.json", "context_length_cache.yaml")
PROFILE_FILES = ("config.yaml", "SOUL.md")
SKIP_DIRS = {"secrets", "sessions", "logs", "memories", "cache", "node_modules", "__pycache__", ".venv", ".curator_backups"}
SKIP_FILE_RE = re.compile(r"(^\.env$|\.env$|^auth\.|\.db$|\.sqlite3?$|\.tar\.gz$|\.tgz$|\.zip$|\.pem$|\.p12$|\.key$|secret|token)", re.IGNORECASE)
MAX_FILE_BYTES = 256 * 1024
MAX_TOTAL_BYTES = 8 * 1024 * 1024

total_bytes = 0
emitted = []

def read_safe_regular(full_path):
    global total_bytes
    try:
        fd = os.open(full_path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > MAX_FILE_BYTES:
            return None
        if total_bytes + st.st_size > MAX_TOTAL_BYTES:
            return None
        chunks = []
        remaining = st.st_size
        while remaining > 0:
            chunk = os.read(fd, min(remaining, 65536))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        data = b"".join(chunks)
        if not data or b"\x00" in data:
            return None
        total_bytes += len(data)
        return data
    finally:
        os.close(fd)

def collect_file(full_path, rel_out):
    if ".." in rel_out.split("/") or rel_out.startswith("/") or "\t" in rel_out or "\n" in rel_out or "\r" in rel_out:
        return
    data = read_safe_regular(full_path)
    if data is not None:
        emitted.append((rel_out, data))

def collect_tree(base_dir, rel_prefix):
    try:
        st = os.lstat(base_dir)
        if not stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode):
            return
    except OSError:
        return
    for cur_dir, dirnames, filenames in os.walk(base_dir, topdown=True, followlinks=False):
        dirnames[:] = sorted(
            d for d in dirnames
            if d not in SKIP_DIRS and d not in (".", "..")
            and not os.path.islink(os.path.join(cur_dir, d))
        )
        for name in sorted(filenames):
            if SKIP_FILE_RE.search(name):
                continue
            full = os.path.join(cur_dir, name)
            rel_sub = os.path.relpath(full, base_dir).replace(os.sep, "/")
            collect_file(full, f"{rel_prefix}/{rel_sub}")

for f in TOP_FILES:
    collect_file(os.path.join(root, f), f"hermes/{f}")

collect_file(os.path.join(root, "cron", "jobs.json"), "hermes/cron/jobs.json")

for d in ("skills", "orgs"):
    collect_tree(os.path.join(root, d), f"hermes/{d}")

profiles_dir = os.path.join(root, "profiles")
try:
    pst = os.lstat(profiles_dir)
    if stat.S_ISDIR(pst.st_mode) and not stat.S_ISLNK(pst.st_mode):
        for prof in sorted(os.listdir(profiles_dir)):
            if prof in (".", "..") or not SAFE_PROFILE.match(prof):
                continue
            pdir = os.path.join(profiles_dir, prof)
            try:
                p_st = os.lstat(pdir)
                if not stat.S_ISDIR(p_st.st_mode) or stat.S_ISLNK(p_st.st_mode):
                    continue
            except OSError:
                continue
            for f in PROFILE_FILES:
                collect_file(os.path.join(pdir, f), f"hermes/profiles/{prof}/{f}")
            for d in ("skills", "orgs"):
                collect_tree(os.path.join(pdir, d), f"hermes/profiles/{prof}/{d}")
except OSError:
    pass

emitted.sort(key=lambda item: item[0])
sys.stdout.write(begin_marker + "\n")
for rel_out, data in emitted:
    sys.stdout.write(f"FILE\t{rel_out}\t{base64.b64encode(data).decode('ascii')}\n")
sys.stdout.write(f"{end_marker} count={len(emitted)}\n")
`;

/**
 * Build the bash that runs ON the PVE host (via runProxmoxHostScript) to collect the
 * allowlisted config subset out of the guest's webui-state volume via VMID-bound SSH
 * and a read-only guest Python collector (no host-side tar extraction or shell expansion
 * of guest filenames).
 */
export function buildConfigSnapshotStagingScript(target: StagingTarget): string {
  const instanceId = shellSingleQuote(target.instanceId);
  const vmid = shellSingleQuote(String(target.vmid));
  const guestIp = shellSingleQuote(target.guestIp?.trim() ?? "");
  if (!isHermesInstanceId(target.instanceId)) {
    throw new Error(`Invalid expectedInstanceId for config snapshot: ${target.instanceId}`);
  }
  const collectorB64 = Buffer.from(GUEST_SNAPSHOT_COLLECTOR_PY, "utf8").toString("base64");
  // The snapshot reads the agent's config, so the guest is reached only over the
  // VMID-bound path: the host checks the VM's configured IP and name, then pins
  // SSH to the guest host key QEMU Guest Agent attests. A guest that can't be
  // pinned is refused before anything is read.
  const guestSshPrelude = buildHermesVmidBoundGuestSshPrelude({
    sshUser: "hermes",
    connectTimeoutSeconds: 15,
    quiet: true,
    callerOwnsExitTrap: true,
    expectedInstanceId: target.instanceId,
  });
  return `set -euo pipefail
INSTANCE_ID=${instanceId}
VMID=${vmid}
PRIVATE_IP=${guestIp}
VM_SSH_KEY_PATH="\${HERMES_VM_ORCHESTRATOR_KEY:-/etc/hivra/keys/vm-orchestrator}"
if ! [[ "$INSTANCE_ID" =~ ^[0-9a-f-]{36}$ ]]; then echo "UNSAFE_INSTANCE_ID" >&2; exit 1; fi
if [ -z "$PRIVATE_IP" ] && [ -n "$VMID" ]; then
  PRIVATE_IP="$(qm config "$VMID" </dev/null 2>/dev/null | sed -n 's#^ipconfig0:.*[^0-9]ip=\\([0-9][0-9.]\\{6,\\}\\).*#\\1#p' | head -1)"
fi
[ -z "$PRIVATE_IP" ] && { echo "NO_GUEST_IP vmid=$VMID" >&2; exit 3; }
trap 'cleanup_hivra_guest_ssh_identity 2>/dev/null || true' EXIT HUP INT TERM
# No stored VMID: the prelude finds the single running VM configured with the IP.
case "$VMID" in ""|*[!0-9]*) VMID="" ;; esac
${guestSshPrelude}
V="/var/lib/docker/volumes/agent-\${INSTANCE_ID}_webui-state/_data"
COLLECTOR_B64=${shellSingleQuote(collectorB64)}
printf '%s' "$COLLECTOR_B64" | base64 -d | "\${GUEST_SSH[@]}" "sudo -n python3 - '$V' '${SNAPSHOT_FILES_BEGIN}' '${SNAPSHOT_FILES_END}'"
echo "REMOTE_STAGE_OK guest_ip=$PRIVATE_IP" >&2`;
}

// ---------------------------------------------------------------------------------------
// Parse / redact / scan
// ---------------------------------------------------------------------------------------

export interface StagedFile {
  /** Relative path within the snapshot (e.g. "hermes/config.yaml"). */
  path: string;
  content: Buffer;
}

/**
 * Parse the framed FILE lines out of the host stdout. Throws if the markers are missing or
 * the emitted count doesn't match the parsed count (a truncated stream must fail closed, not
 * silently push a partial snapshot that would then delete the missing files from the repo).
 */
export function parseStagedFiles(stdout: string): StagedFile[] {
  const lines = stdout.split("\n");
  const begin = lines.indexOf(SNAPSHOT_FILES_BEGIN);
  if (begin === -1) throw new Error("staging output missing BEGIN marker");
  let endIdx = -1;
  let declaredCount = -1;
  for (let i = begin + 1; i < lines.length; i++) {
    if (lines[i].startsWith(SNAPSHOT_FILES_END)) {
      endIdx = i;
      const m = lines[i].match(/count=(\d+)/);
      declaredCount = m ? Number.parseInt(m[1], 10) : -1;
      break;
    }
  }
  if (endIdx === -1) throw new Error("staging output missing END marker (truncated stream)");

  const files: StagedFile[] = [];
  for (let i = begin + 1; i < endIdx; i++) {
    const line = lines[i];
    if (!line.startsWith("FILE\t")) continue;
    const parts = line.split("\t");
    if (parts.length !== 3) throw new Error(`malformed FILE line at index ${i}`);
    const [, relPath, b64] = parts;
    if (!relPath || relPath.startsWith("/") || relPath.includes("..") || relPath.includes("\0") || relPath.includes("\\")) throw new Error(`unsafe staged path: ${relPath}`);
    const segs = relPath.split("/");
    if (segs[0] === "hermes" && segs[1] === "profiles" && segs.length >= 3 && !/^[A-Za-z0-9._-]+$/.test(segs[2])) {
      throw new Error(`unsafe staged path: ${relPath}`);
    }
    files.push({ path: relPath, content: Buffer.from(b64, "base64") });
  }
  if (declaredCount !== -1 && declaredCount !== files.length) {
    throw new Error(`staged file count mismatch: declared ${declaredCount}, parsed ${files.length}`);
  }
  return files;
}

// Redact secret-bearing config values. Same regex as export-hermes-backup.sh /
// host-config-snapshot.sh: any `<key>: <value>` line whose key contains api[_-]key,
// token, secret, password, client[_-]secret, or private[_-]key gets its value masked.
const CONFIG_REDACT_RX =
  /^(\s*[^#\n]*?(?:api[_-]?key|token|secret|password|client[_-]?secret|private[_-]?key)\s*:\s*).+$/gim;

export function redactConfigYaml(text: string): string {
  return text.replace(CONFIG_REDACT_RX, '$1"[REDACTED]"');
}

function isConfigYamlPath(relPath: string): boolean {
  const base = relPath.split("/").pop() ?? "";
  return base === "config.yaml" || base === "config.yml";
}

/** Apply config.yaml redaction in place across the staged set (before scanning). */
export function redactStagedFiles(files: StagedFile[]): StagedFile[] {
  return files.map((f) =>
    isConfigYamlPath(f.path)
      ? { path: f.path, content: Buffer.from(redactConfigYaml(f.content.toString("utf8")), "utf8") }
      : f
  );
}

// Forbidden path fragments — these must never appear in a snapshot even if the host
// allowlist somehow let one through. Port of the find-based guard in host-config-snapshot.sh.
const FORBIDDEN_PATH_RX =
  /(^|\/)(\.env|[^/]+\.env|auth\.json|[^/]+\.db|[^/]+\.sqlite3?)$|(^|\/)(secrets|sessions|logs)\//i;

// Content secret patterns. Shared with the redactor (command-output-redaction.ts), so a
// bare token shape that the redactor masks in command output also blocks a push here,
// except the shapes marked blocksPush: false (documentation samples such as a JWT).
const CONTENT_PATTERNS: ReadonlyArray<[string, RegExp]> = SECRET_TOKEN_SHAPES.filter(
  (shape) => shape.blocksPush !== false,
).map(({ kind, pattern }) => [kind, pattern]);

const CONFIG_LIKE_EXT = new Set([".yaml", ".yml", ".json", ".toml", ".ini"]);
const SENSITIVE_FIELD_KEYS = new Set([
  "apikey",
  "token",
  "secret",
  "password",
  "clientsecret",
  "privatekey",
]);

export interface ScanHit {
  kind: string;
  path: string;
}

/**
 * Fail-closed secret/path scan over the (already redacted) staged set. Returns every hit;
 * the caller MUST refuse to push if any hit is returned. Mirrors host-config-snapshot.sh:
 * forbidden paths, raw key/PAT/cloud-key patterns, and unredacted sensitive config fields.
 */
export function scanForSecrets(files: StagedFile[]): ScanHit[] {
  const hits: ScanHit[] = [];
  for (const file of files) {
    if (FORBIDDEN_PATH_RX.test(file.path)) {
      hits.push({ kind: "forbidden_path", path: file.path });
      continue;
    }
    const data = file.content.toString("utf8");
    let matched = false;
    for (const [kind, rx] of CONTENT_PATTERNS) {
      if (rx.test(data)) {
        hits.push({ kind, path: file.path });
        matched = true;
        break;
      }
    }
    if (matched) continue;

    const ext = (file.path.match(/\.[^./]+$/)?.[0] ?? "").toLowerCase();
    if (CONFIG_LIKE_EXT.has(ext)) {
      for (const line of data.split("\n")) {
        const trimmed = line.trimStart();
        if (!trimmed || trimmed.startsWith("#") || !line.includes(":")) continue;
        const idx = line.indexOf(":");
        const key = line.slice(0, idx);
        const value = line.slice(idx + 1);
        const normKey = key.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
        const normVal = value.trim().replace(/^["']|["']$/g, "");
        if (SENSITIVE_FIELD_KEYS.has(normKey) && normVal && normVal !== "[REDACTED]") {
          hits.push({ kind: "unredacted_config_secret_field", path: file.path });
          break;
        }
      }
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------------------
// GitHub push (Git Data API) — token from Vercel env, never on a host/guest
// ---------------------------------------------------------------------------------------

const GITHUB_API = "https://api.github.com";

export interface GitHubPushConfig {
  repo: string; // "owner/name"
  branch: string; // e.g. "main"
  token: string;
  /** snapshot-relative -> bytes. Stored under `snapshot/<path>` in the repo. */
  files: StagedFile[];
  commitMessage: string;
}

export interface GitHubPushResult {
  changed: boolean;
  commitSha?: string;
  filesPushed: number;
  /** Blobs actually uploaded (new/changed); unchanged files reuse the stored blob. */
  blobsUploaded: number;
  filesDeleted: number;
}

/** All generated content lives under this prefix; the push replaces this subtree wholesale. */
const SNAPSHOT_PREFIX = "snapshot/";

/**
 * Compute the git blob SHA-1 for a buffer (`sha1("blob <len>\0" + content)`). A matching
 * sha in the base tree means the identical blob is already stored in the repo, so we can
 * reuse it in the new tree without re-uploading — turning a steady-state push (where most
 * of the hundreds of config/skill files are unchanged) from N blob POSTs into ~0.
 */
export function gitBlobSha(content: Buffer): string {
  return createHash("sha1")
    .update(Buffer.concat([Buffer.from(`blob ${content.length}\0`, "utf8"), content]))
    .digest("hex");
}

async function gh(
  cfg: Pick<GitHubPushConfig, "token">,
  method: string,
  path: string,
  body?: unknown
): Promise<unknown> {
  const res = await fetch(`${GITHUB_API}${path}`, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: {
      authorization: `Bearer ${cfg.token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "hermesos-config-snapshot",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) {
    // Never echo the body verbatim into logs unredacted — GitHub error bodies don't carry
    // secrets, but keep it short and strip any accidental key material.
    const snippet = text.replace(/gh[pousr]_[A-Za-z0-9_]{20,}/g, "[REDACTED]").slice(0, 500);
    throw new Error(`github ${method} ${path} -> ${res.status}: ${snippet}`);
  }
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new Error(`github ${method} ${path} -> invalid JSON response`); }
}

/**
 * Push the snapshot to GitHub via the Git Data API: create blobs, build a tree that REPLACES
 * the whole `snapshot/` subtree (new/updated files plus explicit deletions for paths that
 * vanished from the agent), commit, and fast-forward the branch ref. No git binary, no
 * checkout — pure HTTPS, so the token stays in the function and never lands on a host/guest.
 * Returns {changed:false} with no commit when the tree is byte-identical to HEAD.
 */
export async function pushSnapshotToGitHub(cfg: GitHubPushConfig): Promise<GitHubPushResult> {
  if (cfg.files.length === 0) {
    // A staging read that produced nothing would otherwise delete the entire snapshot
    // subtree. Fail closed — a broken guest read must not wipe the backup history.
    throw new Error("refusing to push an empty snapshot (0 staged files)");
  }

  const { repo, branch, token } = cfg;
  const ref = (await gh({ token }, "GET", `/repos/${repo}/git/ref/heads/${branch}`)) as {
    object: { sha: string };
  };
  const baseCommitSha = ref.object.sha;
  const baseCommit = (await gh({ token }, "GET", `/repos/${repo}/git/commits/${baseCommitSha}`)) as {
    tree: { sha: string };
  };
  const baseTreeSha = baseCommit.tree.sha;

  const baseTree = (await gh(
    { token },
    "GET",
    `/repos/${repo}/git/trees/${baseTreeSha}?recursive=1`
  )) as { tree: Array<{ path: string; type: string; sha: string }>; truncated?: boolean };

  // Existing snapshot blobs (repo-relative path -> blob sha) — used both to skip
  // re-uploading unchanged files and to compute deletions.
  const existingSnapshotShaByPath = new Map<string, string>();
  for (const e of baseTree.tree) {
    if (e.type === "blob" && e.path.startsWith(SNAPSHOT_PREFIX)) {
      existingSnapshotShaByPath.set(e.path, e.sha);
    }
  }

  // Build the new tree. Reuse the existing blob sha when content is byte-identical
  // (no POST); upload a blob only for new/changed files.
  const newRepoPaths = new Set<string>();
  // Changed blobs upload a few at a time; mapWithConcurrencyLimit keeps the results
  // in the original file order, so the tree is the same as a serial walk.
  const uploaded = await mapWithConcurrencyLimit(
    cfg.files,
    4,
    async (file): Promise<{ entry: { path: string; mode: string; type: "blob"; sha: string }; uploaded: boolean }> => {
      const repoPath = SNAPSHOT_PREFIX + file.path;
      newRepoPaths.add(repoPath);
      const localSha = gitBlobSha(file.content);
      if (existingSnapshotShaByPath.get(repoPath) === localSha) {
        return { entry: { path: repoPath, mode: "100644", type: "blob", sha: localSha }, uploaded: false };
      }
      const blob = (await gh({ token }, "POST", `/repos/${repo}/git/blobs`, {
        content: file.content.toString("base64"),
        encoding: "base64",
      })) as { sha: string };
      return { entry: { path: repoPath, mode: "100644", type: "blob", sha: blob.sha }, uploaded: true };
    }
  );
  const treeEntries: Array<{ path: string; mode: string; type: "blob"; sha: string | null }> = uploaded.map(
    (u) => u.entry
  );
  const blobsUploaded = uploaded.filter((u) => u.uploaded).length;

  // Deletions: any prior snapshot/ blob no longer present in the new set. Only safe on a
  // COMPLETE base tree — if GitHub truncated the recursive listing (only happens for huge
  // repos, far above this config-only repo's ~hundreds of files), the existing-path set is
  // partial, so skip deletions rather than risk leaving stale files OR mis-deleting. New
  // content still pushes; stale files would just linger until a non-truncated run.
  let filesDeleted = 0;
  if (!baseTree.truncated) {
    for (const existing of existingSnapshotShaByPath.keys()) {
      if (!newRepoPaths.has(existing)) {
        treeEntries.push({ path: existing, mode: "100644", type: "blob", sha: null });
        filesDeleted += 1;
      }
    }
  }

  const newTree = (await gh({ token }, "POST", `/repos/${repo}/git/trees`, {
    base_tree: baseTreeSha,
    tree: treeEntries,
  })) as { sha: string };

  if (newTree.sha === baseTreeSha) {
    return { changed: false, filesPushed: cfg.files.length, blobsUploaded, filesDeleted: 0 };
  }

  const commit = (await gh({ token }, "POST", `/repos/${repo}/git/commits`, {
    message: cfg.commitMessage,
    tree: newTree.sha,
    parents: [baseCommitSha],
  })) as { sha: string };

  await gh({ token }, "PATCH", `/repos/${repo}/git/refs/heads/${branch}`, {
    sha: commit.sha,
    force: false,
  });

  return { changed: true, commitSha: commit.sha, filesPushed: cfg.files.length, blobsUploaded, filesDeleted };
}

// ---------------------------------------------------------------------------------------
// Metadata
// ---------------------------------------------------------------------------------------

export interface SnapshotMetadataInput {
  instanceId: string;
  proxmoxNode: string;
  proxmoxVmid: number | null;
}

/** Build the EXPORT_METADATA.json staged file (repo path snapshot/EXPORT_METADATA.json). */
export function buildMetadataFile(input: SnapshotMetadataInput): StagedFile {
  const metadata = {
    exported_at_utc: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    source: "host-orchestrated config snapshot (vercel cron)",
    instance_id: input.instanceId,
    proxmox_node: input.proxmoxNode,
    proxmox_vmid: input.proxmoxVmid,
    hermes_home: "agent-<id>_webui-state Docker volume (_data)",
    method: "host sudo-read of allowlisted config from guest -> redact -> scan -> GitHub Git Data API",
  };
  return {
    path: "EXPORT_METADATA.json",
    content: Buffer.from(JSON.stringify(metadata, null, 2) + "\n", "utf8"),
  };
}
