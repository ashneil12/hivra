# gVisor adapter: local image operation

The adapter pulls the pinned Linux/amd64 image on create and update by default.
On an already prepared, registry-isolated host, an operator can opt the adapter
into **local-image-only** create and update:

1. Install the exact adapter bytes from the Git revision serving the control
   plane. Verify their SHA-256 before installing the file as root, mode
   `0700`, at `/opt/hivra/gvisor-adapter/hivra-gvisor-adapter`. Preserve the
   verified runsc bundle, runtime and sidecar receipts; host preparation itself
   still downloads its pinned dependencies and is not an offline installer.
2. Import the trusted image into the host's Docker image store. The import
   must preserve the repository digest, not merely the image ID or a tag.
   `docker image inspect` of the full reference below must resolve to a single
   image whose `RepoDigests` contains the exact Docker Hub Python digest, with
   `Os` set to `linux` and `Architecture` set to `amd64`.
3. Write the full reference below as the only line of
   `/opt/hivra/gvisor-adapter/offline-image`. Make it a root-owned regular file
   with mode `0600`. A missing, mismatched or unverified local image is an
   error in this mode, not a reason to fall back to the registry.
4. Run the normal product host inspection and gVisor readiness check again to
   record the new adapter digest before launching. Keep the host dedicated
   during its identity transition: existing managed bindings are tied to the
   exact adapter digest. To restore normal image pulls, remove the opt-in file.

```text
python:3.13-slim@sha256:9d2e5553305c7c7b0097999bb17187c69b921ccd6bc9d40e4bb5ebe652c00285
```

## Linux Sandbox DNS

New and updated Linux Sandboxes keep their dedicated Docker bridge but use
the host's direct resolvers when a supported, root-owned resolver file is
available. The adapter mounts only that file, read-only and non-recursively.
On systemd-resolved hosts it uses the upstream file, not the host's loopback
stub. It does not choose a public resolver on the operator's behalf. If it
cannot select a usable direct configuration, Docker's default stays in place.
An existing Sandbox needs **Update**, rather than Stop and Start, to pick up
the new mount; Update keeps its workspace.

## Managed storage admission (off by default)

`HIVRA_MANAGED_GVISOR_DISK_ADMISSION_ENABLED=true` requires storage admission
for managed Create and owner Start. It does not change self-managed operations
or gate Stop and Delete. Do not enable it on a target until its storage
mapping, quota enforcement, and recovery and workload budgets have been
verified. Host preparation installs the fixed XFS probe and the exact
quota helper. There is no default budget or automatically enabled policy.

The shipped probe reads root-owned mode `0600` policy
`/opt/hivra/gvisor-adapter/storage-admission.json`. Version 1 supports
`backing: "reserved-fixed"` with a provisioner-verified, thick-backed writable
XFS mount, its exact `mountSource` and `mountUuid`, Docker's `local` log driver,
and a standalone containerd whose persistent root is on the same XFS mount.
Docker and containerd runtime state must use the same `/run` tmpfs.
Configure both services to require the XFS mount before starting so mount
failure cannot redirect persistent writes to the OS filesystem.

The policy supplies `xfsWorkspace` with `docker_socket`, `docker_root`,
`xfs_mount`, `first_project`, `last_project`, `hard_bytes` and `hard_inodes`
(and optional `docker_pid_file`). The project range and workspace filesystem
must be dedicated to this allocator. It reserves an ID before workspace use,
proves XFS project accounting, enforcement and inheritance, and rejects
drift or an identity collision without retagging an existing volume. It
does not recycle quota IDs automatically. Set `persistent` and `volatile`
with separate measured `bytes` and `inodes` values for `recovery`, `setup`
and `restart`.

The root-owned, non-symlink executable at
`/opt/hivra/gvisor-adapter/storage-admission-probe` receives four arguments: operation
(`create` or `start`), owned container name, workspace volume name and network
name. It runs under the adapter's host lock and must return fresh evidence
without changing Docker, mount or pool state. If it cannot verify every write
path, the backing topology, and the workspace quota, it must exit nonzero.
The adapter denies admission on missing or malformed probe evidence and never
pulls an image to satisfy an admitted Create.

The probe returns a single JSON object with `version: 1`, `backing: "fixed"`
or `"thin"`, `filesystems` and `pools`. Each filesystem has a real directory
`path`, grouped by kernel filesystem identity, and separate `bytes` and
`inodes` budgets. The adapter samples availability at each path with
`statvfs`. Include all storage used by Docker, containerd, runsc, logs and the
workspace. Sum distinct write costs that share a filesystem; never list
another path on the same filesystem as separate capacity.

Each budget supplies nonnegative integer `recovery`, `outstanding`,
`workspace`, `setup` and `restart` quantities, with a positive recovery
floor. Count outstanding unallocated quota commitments across running and
stopped workspaces, excluding bytes and inodes already reflected in used
space. For the workspace mount, the adapter adds live XFS commitments to any
outstanding non-workspace commitments from the probe. Create adds the new
enforced workspace quota and measured setup peak.
Start adds only the measured restart peak and does not add the retained
workspace quota again. For Create the adapter applies and reads back hard
byte and inode quotas before initializing the Docker named volume.

A thin pool entry supplies an exact `identity`, `writable: true`, and
separate `data` and `metadata` objects, each with `available` bytes and a
`budget`. Check filesystems and backing pools independently. Only use
`"fixed"` with an empty pool list when the outer storage is verified as
physically backed without an applicable thin constraint. A VM's guest
filesystem stats alone do not establish that. For a shared pool, provide an
exclusive or pre-reserved envelope; the adapter lock cannot serialize other
pool writers. The shipped probe rejects thin or unverified backing; it does
not infer fixed capacity from guest filesystem stats. No values for production
are supplied by this repository.

A typed low-disk Start refusal can settle a managed computer as stopped only
after separately verified stopped evidence. Unknown outcomes remain held.
Read off and drain existing managed bindings before updating a target's
adapter digest; refreshing a ready target while bindings pin its prior digest
can block their lifecycle calls.

## Managed target freshness

Managed Create requires target evidence no older than 15 minutes. The
`refresh-managed-gvisor-target` cron runs every five minutes when managed
launch is enabled (including an active, canonical Canary QA enrollment).
It rechecks the configured owner, connection revision, host identity,
adapter and runsc. It renews only the timestamp on that exact ready target;
it does not change the binding or take the target offline for inspection.
A failed check leaves the old evidence in place to expire. Check
`ops_cron_heartbeats` and the ops events for the cron before putting the
candidate into service. A changed host or runtime needs operator
requalification, not a manual timestamp update.

## Bounded CPU overcommit and strict 1:1 RAM admission

Every sandbox container enforces hard per-sandbox cgroup ceilings (`--cpus`,
`--memory`, and `--memory-swap` equal to `--memory`) plus proportional
`--cpu-shares` (`round(cpu * 1024)`, mapped by Docker to cgroup v2 `cpu.weight`)
on Create, Resize, and Update so one busy sandbox cannot starve siblings.

Host admission keeps RAM strictly `1:1` against both uncommitted host RAM
(`used_memory + memory <= total_memory - host_memory_reserve`) and live host
headroom (`memory <= available_memory - host_memory_reserve`). Aggregate CPU
admission accepts a bounded `cpuOvercommitRatio` in `1.0`–`4.0` (0.25
increments) while always rejecting any single sandbox larger than the host's
online core count (`cpu > total_cpu`):

- **Managed Hivra Cloud hosts:** default `3` (`3×`), configurable in `1`–`4`
  (0.25 steps) via `HIVRA_MANAGED_GVISOR_CPU_OVERCOMMIT_RATIO`.
- **Self-managed connected hosts:** default `1` (`1×`), configurable in `1`–`4`
  (0.25 steps) via the connection's `capacityPolicy.cpuCeilingDensity`.
- **Optional host-side hard cap:** operators can write a root-owned mode `0600`
  regular file at `/opt/hivra/gvisor-adapter/cpu-overcommit-max` containing a
  decimal value in `1`–`4` (e.g. `3` or `4`); any request above that ceiling
  fails closed.
- **Zero-downtime rollover:** hosts running an earlier admitted adapter digest
  continue receiving `1:1` requests without `cpuOvercommitRatio` until prepared
  with the current adapter.

## Sandbox private-range egress guard

Each gVisor sandbox bridge uses the deterministic interface prefix `hgv-`
(`hgv-<11 hex>`). Host preparation installs the pinned, root-owned script
`/opt/hivra/gvisor-adapter/hivra-gvisor-egress-guard` (`0700`) and enables
`hivra-gvisor-egress-guard.service` (`PartOf=docker.service`) to enforce
host-side `DOCKER-USER` and `INPUT` drop rules blocking cloud metadata
(`169.254.169.254`, `fd00:ec2::254`), RFC1918 LANs, sibling Docker bridges,
Tailscale CGNAT and MagicDNS (RFC 6598), link-local,
and IPv6 transition/NAT64 private ranges while keeping public internet egress
and upstream DNS working. Existing sandboxes created on earlier adapters
migrate onto `hgv-*` bridges in place during **Update**. Host preflight and
managed refresh verify both the guard digest and `--check` on current-adapter
targets.
