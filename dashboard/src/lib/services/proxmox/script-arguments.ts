export function shQuote(value: string | number): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
/**
 * SEC-03 build-time VMID gate. Every builder that splices a VMID into `qm`
 * arguments or the `/run/hermes-vm-claims/<vmid>.claim` path asserts here
 * first: a non-integer or sub-100 VMID is a bug or a hostile DB/env read and
 * must fail at script-build time rather than reach a host, where it could
 * address the wrong guest or escape its quoting. Proxmox VMIDs start at 100.
 */
export function assertValidProxmoxVmid(vmid: number): void {
  if (!Number.isSafeInteger(vmid) || vmid < 100) {
    throw new Error(`Invalid Proxmox VMID: ${String(vmid)}`);
  }
}
