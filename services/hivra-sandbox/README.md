# hivra-sandbox

Launch per-instance LUKS2 encrypted cloud computers and isolated cloud sandboxes with zero standing operator access across Hetzner, AWS, GCP, DigitalOcean, Proxmox / bare-metal Linux, and Hivra Cloud.

## Quickstart

```bash
npx @hivra/sandbox providers --json
npx @hivra/sandbox create --provider hetzner --name build-box --json
npx @hivra/sandbox access grant <sandbox-id> --scope logs:read --ttl 30m --for "Support" --reason "Inspect build failure" --json
npx @hivra/sandbox access log <sandbox-id> --verify --json
npx @hivra/sandbox attestation verify <sandbox-id> --receipt ./receipt.json --json
```

## Two Honest Security Tiers

| Tier | Protection | Providers |
| --- | --- | --- |
| **Tier 1 (Default): Standard Encrypted** | Per-instance LUKS2 workspace encryption at rest, zero standing operator SSH or host guest-exec access after setup, short-lived break-glass access grants (`5m` to `4h`), and signed in-guest SHA-256 hash-chained audit logs. Does not protect against live bare-metal host root RAM inspection. | `hetzner`, `aws`, `gcp`, `digitalocean`, `proxmox`, `hivra-cloud` |
| **Tier 2 (Opt-In): Confidential Compute** | Hardware-encrypted memory (AMD SEV-SNP or Intel TDX), measured `dm-verity` guest images, remote cryptographic attestation before DEK release, and offline-verifiable customer attestation receipts protecting guest RAM and unlocked disk keys against host-root inspection. | `aws` (`sev-snp`), `gcp` (`sev-snp`, `tdx`), `proxmox` (SEV-SNP/TDX hosts), `hivra-cloud` (Enterprise) |

## Zero-Lock-In On-Ramp

Run the exact same CLI and library contract against your own cloud accounts (`--provider hetzner|aws|gcp|digitalocean|proxmox`) or switch to managed Hivra Cloud (`--provider hivra-cloud`) without changing workflows.

See [LICENSE](./LICENSE) for licensing terms.
