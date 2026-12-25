import { assertValidProxmoxVmid, shQuote } from "./script-arguments";

export function buildProxmoxStatusScript(vmid: number): string {
  assertValidProxmoxVmid(vmid);
  return `#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
if result="$(qm status ${shQuote(vmid)} 2>&1)"; then
  [[ "$result" =~ ^status:[[:blank:]]+(running|stopped|paused|starting|prelaunch)$ ]] || exit 1
  echo "STATUS \${BASH_REMATCH[1]}"
else
  missing="^Configuration file 'nodes/[A-Za-z0-9_.-]+/qemu-server/${vmid}[.]conf' does not exist$"
  [[ "$result" =~ $missing ]] || exit 1
  qm list | awk '
    NR == 1 { valid = ($1 == "VMID" && $2 == "NAME" && $3 == "STATUS"); next }
    $1 !~ /^[0-9]+$/ || NF < 3 || $1 == ${vmid} { valid = 0 }
    END { exit !valid }
  '
  echo "STATUS missing"
fi
`;
}
// Batched variant. One `qm list` SSH call per host gives us the status of
// every VM on that host; the previous shape (one `qm status <vmid>` SSH
// per VM) made the dashboard's instance-list endpoint pay N × SSH-RTT.
//
// `qm list` columns are: VMID, NAME, STATUS, MEM(MB), BOOTDISK(GB), PID
// Only the direct status check can confirm a missing VM.
export function buildProxmoxStatusBatchScript(): string {
  return `#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
qm list | awk '
  NR == 1 {
    if ($1 != "VMID" || $2 != "NAME" || $3 != "STATUS") exit 1
    next
  }
  { print $1 " " $3 }
  END { if (!NR) exit 1 }
'
`;
}
