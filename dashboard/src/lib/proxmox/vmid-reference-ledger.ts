/**
 * Host-side VMID reference ledger shared by every control plane on a host.
 *
 * Several control planes (prod Hermes, Canary Hivra, ...) allocate VMIDs on
 * the same Proxmox hosts, and each one only reserves the VMIDs its OWN
 * database references. When a VM is destroyed out of band while its row keeps
 * the VMID, another plane sees a free slot and reuses it; the stale row's
 * lifecycle crons then act on a foreign VM (a shared host, 2026-09).
 *
 * A plane only gains a VMID reference by allocating one, so publishing its
 * complete DB reference set at allocation time (and recording the VMID it
 * picks) keeps every plane's published list a superset of what it references.
 * Every allocator then treats the other planes' lists as reserved. Stale extra
 * entries only over-reserve until that plane next allocates on the host.
 *
 * Files: /var/lib/hivra/vmid-references/<plane>.<lane>.list, one VMID per line.
 * The plane is derived from the Supabase endpoint (the project ref for hosted
 * `*.supabase.co`/`*.supabase.in`, or a normalized host[:port] + SHA-256 suffix
 * for self-hosted/custom endpoints), so canary, prod, and IP-backed planes never
 * collide; the lane (hermes/hivra) keeps two allocators of one plane, which hold
 * different host locks, from overwriting each other's just-recorded VMID. A plane
 * never reads its own lists: its DB reference set is already the caller's reservation.
 */

import { createHash } from "node:crypto";

export const VMID_REFERENCE_DIRECTORY = "/var/lib/hivra/vmid-references";

const PLANE_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HOSTED_SUPABASE_HOST_PATTERN = /^([a-z0-9][a-z0-9-]{0,62})\.supabase\.(?:co|in)$/;
const SELF_HOSTED_HASH_LENGTH = 16;
const MAX_SELF_HOSTED_PREFIX_LENGTH = 63 - 1 - SELF_HOSTED_HASH_LENGTH;

export type VmidReferenceLedger = {
  /** This control plane's id, or null when it cannot be resolved (read-only). */
  plane: string | null;
  /** The allocator writing the list; each lane serializes on its own host lock. */
  lane: "hermes" | "hivra";
  /** The plane's complete DB reference set for the host, or null when the lookup failed (read-only). */
  references: readonly number[] | null;
};

type EnvLike = Record<string, string | undefined>;

export function resolveVmidReferencePlane(env: EnvLike = process.env): string | null {
  const url = env.NEXT_PUBLIC_SUPABASE_URL?.trim() || env.SUPABASE_URL?.trim();
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    if (!hostname) return null;

    // Preserve the legacy <project-ref> plane id for hosted Supabase on its
    // default port so hosts running hosted prod alongside self-hosted canary
    // keep reading/writing the exact same prod ledger filename during cutover.
    if (!parsed.port) {
      const hostedMatch = HOSTED_SUPABASE_HOST_PATTERN.exec(hostname);
      if (hostedMatch && PLANE_PATTERN.test(hostedMatch[1])) {
        return hostedMatch[1];
      }
    }

    // For all self-hosted, custom-domain, IP, or custom-port endpoints,
    // combine a readable slug with a 64-bit SHA-256 digest of the canonical
    // host[:port] so distinct endpoints (e.g. supabase-canary.hermesos.cloud,
    // supabase.hivra.cloud, 10.250.20.10:8000, 10.250.20.11:8000, or long /
    // hyphen-vs-dot-similar hosts) can never collapse to the same plane file.
    const canonicalHostPort = parsed.port ? `${hostname}:${parsed.port}` : hostname;
    // Include effective port in the hash input when http: uses default port 80
    // so http://host (port 80) and https://host (port 443) never collapse.
    const hashInput = parsed.port
      ? canonicalHostPort
      : parsed.protocol === "http:"
        ? `${hostname}:80`
        : hostname;
    const digest = createHash("sha256")
      .update(hashInput)
      .digest("hex")
      .slice(0, SELF_HOSTED_HASH_LENGTH);
    const rawPrefix = canonicalHostPort
      .replace(/^\[|\]$/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    const truncatedPrefix = rawPrefix
      .slice(0, MAX_SELF_HOSTED_PREFIX_LENGTH)
      .replace(/-+$/g, "");
    const prefix = truncatedPrefix && /^[a-z0-9]/.test(truncatedPrefix) ? truncatedPrefix : "plane";
    const plane = `${prefix}-${digest}`;
    return PLANE_PATTERN.test(plane) ? plane : null;
  } catch {
    return null;
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Shell prelude defining two functions for an allocator to call while it holds
 * its allocation lock:
 *   hivra_vmid_reference_sync    publish this plane's list (only when the DB
 *                                lookup succeeded) and set HIVRA_FOREIGN_VMIDS
 *                                to every other plane's published VMIDs
 *   hivra_vmid_reference_record  append the VMID this allocation selected
 * Ledger I/O failures degrade to the previous inventory-only behaviour and are
 * reported on stderr; they never fail the allocation.
 */
export function buildVmidReferenceLedgerScript(ledger: VmidReferenceLedger | null | undefined): string {
  const plane = ledger?.plane && PLANE_PATTERN.test(ledger.plane) ? ledger.plane : "";
  const references = ledger?.references
    ? [...new Set(ledger.references.filter(vmid => Number.isSafeInteger(vmid) && vmid > 0))].sort((a, b) => a - b)
    : null;
  const lane = ledger?.lane === "hivra" ? "hivra" : "hermes";
  const publish = plane && references ? "1" : "0";
  return `HIVRA_VMID_REFERENCE_DIR=${shellQuote(VMID_REFERENCE_DIRECTORY)}
HIVRA_VMID_REFERENCE_PLANE=${shellQuote(plane)}
HIVRA_VMID_REFERENCE_LANE=${lane}
HIVRA_VMID_REFERENCE_PUBLISH=${publish}
HIVRA_VMID_REFERENCES=${shellQuote((references ?? []).join("\n"))}
HIVRA_FOREIGN_VMIDS=""
hivra_vmid_reference_sync() {
  local own="" tmp="" list name
  install -d -m 0755 "$HIVRA_VMID_REFERENCE_DIR" 2>/dev/null \\
    || { echo "vmid reference ledger unavailable on $(hostname)" >&2; return 0; }
  [ -n "$HIVRA_VMID_REFERENCE_PLANE" ] && own="$HIVRA_VMID_REFERENCE_DIR/$HIVRA_VMID_REFERENCE_PLANE.$HIVRA_VMID_REFERENCE_LANE.list"
  if [ "$HIVRA_VMID_REFERENCE_PUBLISH" = 1 ]; then
    if tmp="$(mktemp "$HIVRA_VMID_REFERENCE_DIR/.$HIVRA_VMID_REFERENCE_PLANE.XXXXXX")" \\
      && { [ -z "$HIVRA_VMID_REFERENCES" ] || printf '%s\\n' "$HIVRA_VMID_REFERENCES"; } > "$tmp" \\
      && chmod 0644 "$tmp" && mv -f "$tmp" "$own"; then
      :
    else
      [ -n "$tmp" ] && rm -f -- "$tmp"
      echo "could not publish vmid references for $HIVRA_VMID_REFERENCE_PLANE" >&2
    fi
  fi
  HIVRA_FOREIGN_VMIDS="$(for list in "$HIVRA_VMID_REFERENCE_DIR"/*.list; do
    [ -f "$list" ] || continue
    name="\${list##*/}"
    [ -n "$HIVRA_VMID_REFERENCE_PLANE" ] && [ "\${name#"$HIVRA_VMID_REFERENCE_PLANE".}" != "$name" ] && continue
    grep -E '^[0-9]+$' "$list" 2>/dev/null || true
  done | sort -un)"
}
hivra_vmid_reference_record() {
  [ "$HIVRA_VMID_REFERENCE_PUBLISH" = 1 ] || return 0
  printf '%s\\n' "$1" >> "$HIVRA_VMID_REFERENCE_DIR/$HIVRA_VMID_REFERENCE_PLANE.$HIVRA_VMID_REFERENCE_LANE.list" 2>/dev/null \\
    || echo "could not record vmid $1 for $HIVRA_VMID_REFERENCE_PLANE" >&2
}
`;
}
