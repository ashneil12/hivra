# hivra-sandbox

Launch per-instance LUKS2 encrypted cloud computers and isolated cloud sandboxes with zero standing operator access across Hetzner, AWS, GCP, DigitalOcean, Proxmox / bare-metal Linux, and Hivra Cloud.

<p align="center">
  <img src="docs/assets/demo.gif" alt="Hivra Sandbox CLI providers, honest encryption tiers, and offline cryptographic verification demo" width="860" />
  <br />
  <sub>Real CLI execution: <code>hivra-sandbox providers</code>, honest Tier 1 vs Tier 2 security guarantees, offline Ed25519 lockdown receipt attestation, and tamper-evident SHA-256 audit chain verification.</sub>
</p>

## Two Honest Security Tiers

| Tier | Protection | Honest Boundary | Providers |
| --- | --- | --- | --- |
| **Tier 1 (Default): Standard Encrypted** | Per-instance LUKS2 workspace encryption at rest (`aes-xts-plain64`, 512-bit), zero standing operator SSH / cloud-init / serial / guest-exec access after setup, short-lived break-glass access grants (`5m` to `4h`), and signed in-guest SHA-256 hash-chained audit logs. | Protects disks at rest and removes standing operator access. **Does not** protect against live bare-metal host root RAM inspection. | `hetzner`, `aws`, `gcp`, `digitalocean`, `proxmox`, `hivra-cloud` |
| **Tier 2 (Opt-In): Confidential Compute** | Hardware-encrypted memory (AMD SEV-SNP or Intel TDX), measured guest images, remote cryptographic attestation before DEK release, and offline-verifiable customer attestation receipts. | Protects guest RAM and unlocked disk keys against host-root memory inspection once hardware attestation verifies. | `aws` (`sev-snp`), `gcp` (`sev-snp`, `tdx`), `proxmox` (SEV-SNP/TDX hosts), `hivra-cloud` |

## 60-Second Quick Start (Fresh Clone, Node 20+)

Every command below runs from a cold `git clone` with zero external dependencies and zero cloud accounts required for offline inspection and cryptographic verification:

```bash
git clone https://github.com/ashneil12/hivra-sandbox.git
cd hivra-sandbox

# Option A: run the CLI directly from the checkout (works offline)
node bin/hivra-sandbox.mjs --version
node bin/hivra-sandbox.mjs providers
node bin/hivra-sandbox.mjs tiers

# Option B: install the `hivra-sandbox` command globally from source
npm install -g .
hivra-sandbox --version
hivra-sandbox providers --json
```

## Offline Cryptographic Verification (Copy-Paste Walkthrough)

Generate a signed Tier 1 Lockdown Receipt and a 2-entry Ed25519 SHA-256 hash-chained audit log locally, then verify both offline with the CLI:

```bash
node --input-type=module -e '
  import { generateKeyPairSync } from "node:crypto";
  import fs from "node:fs";
  import {
    AUDIT_CHAIN_GENESIS_PREV_HASH,
    createSignedAuditEntry,
    createSignedLockdownReceipt,
  } from "./src/index.mjs";

  const dir = "/tmp/hivra-sandbox-demo";
  fs.mkdirSync(dir, { recursive: true });
  const id = "11111111-1111-4111-8111-111111111111";
  const keys = generateKeyPairSync("ed25519");
  const priv = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const pub = keys.publicKey.export({ type: "spki", format: "pem" }).toString();

  const lockdown = createSignedLockdownReceipt({
    instanceId: id,
    luksActive: true,
    luksUuid: "22222222-2222-4222-8222-222222222222",
    sshKeysPurged: true,
    cloudInitDisabled: true,
    qgaExecDisabled: true,
    serialConsoleDisabled: true,
    accessdSha256: "a".repeat(64),
  }, priv);

  const e1 = createSignedAuditEntry({
    instanceId: id,
    seq: 1,
    actorClass: "system",
    channel: "lockdown",
    summary: { event: "lockdown_complete" },
    prevHash: AUDIT_CHAIN_GENESIS_PREV_HASH,
    guestPrivateKeyPem: priv,
  });
  const e2 = createSignedAuditEntry({
    instanceId: id,
    seq: 2,
    actorClass: "break_glass",
    grantId: "bg_demo_1",
    channel: "logs_read",
    summary: { lines: 40 },
    prevHash: e1.entryHash,
    guestPrivateKeyPem: priv,
  });

  fs.writeFileSync(`${dir}/guest.pub.pem`, pub);
  fs.writeFileSync(`${dir}/receipt.json`, JSON.stringify(lockdown, null, 2));
  fs.writeFileSync(`${dir}/audit-log.json`, JSON.stringify({ entries: [e1, e2] }, null, 2));
  console.log("Wrote signed receipt and audit log to", dir);
'

node bin/hivra-sandbox.mjs attestation verify 11111111-1111-4111-8111-111111111111 --receipt /tmp/hivra-sandbox-demo/receipt.json
node bin/hivra-sandbox.mjs audit verify 11111111-1111-4111-8111-111111111111 --log /tmp/hivra-sandbox-demo/audit-log.json --guest-pubkey-file /tmp/hivra-sandbox-demo/guest.pub.pem
```

## CLI Command Reference

Run with `node bin/hivra-sandbox.mjs <command>` from the repo root, or `hivra-sandbox <command>` after `npm install -g .`:

```bash
# Offline inspection and cryptographic verification
hivra-sandbox providers [--json]
hivra-sandbox tiers [--json]
hivra-sandbox attestation verify <id> --receipt <file> [--guest-pubkey-sha256 <hex>] [--accessd-sha256 <hex>] [--amd-root <pem>] [--intel-root <pem>] [--release-key <pem>] [--json]
hivra-sandbox audit verify <id> --log <file> --guest-pubkey-file <pem> [--json]
hivra-sandbox --version [--json]
hivra-sandbox --help

# Cloud provider lifecycle (set provider env token such as HETZNER_API_TOKEN or HIVRA_API_KEY)
hivra-sandbox create --provider <hetzner|aws|gcp|digitalocean|proxmox|hivra-cloud> [--confidential sev-snp|tdx] [--ephemeral-shred] [--name <name>] [--json]
hivra-sandbox access grant <id> --scope logs:read --ttl 30m --for "Support" --reason "Inspect build failure" [--provider hivra-cloud] [--json]
hivra-sandbox access list <id> [--provider hivra-cloud] [--json]
hivra-sandbox access revoke <grant-id> [--provider hivra-cloud] [--accessd-url <url>] [--json]
hivra-sandbox access log <id> [--verify --guest-pubkey-file <pem>] [--provider hivra-cloud] [--accessd-url <url>] [--json]
hivra-sandbox stop <id> --provider <provider> [--json]
hivra-sandbox destroy <id> --provider <provider> [--crypto-shred|--no-crypto-shred] [--json]
```

## Programmatic Node ESM Exports

Import directly from the checkout or via package subpath exports (`./driver`, `./crypto`, `./guest`, `./providers`):

```js
import {
  createDefaultProviderRegistry,
  describeTierGuarantees,
  buildEncryptedCloudInit,
  mintBreakGlassToken,
  verifyBreakGlassToken,
  verifyConfidentialReceipt,
  verifyAuditChain,
} from "./src/index.mjs";
```

## Included Components

| Component | Path | What it provides |
| --- | --- | --- |
| **Standalone CLI** | `bin/hivra-sandbox.mjs`, `src/cli.mjs` | Zero-dep CLI for provider capabilities, honest security tiers, offline attestation/audit verification, and lifecycle management |
| **Cryptography & Attestation** | `src/crypto/` | X25519 DEK envelope sealing, Ed25519 break-glass tokens (`5m` to `4h`), SHA-256 hash-chained audit logs, and AMD SEV-SNP / Intel TDX DCAP v4 offline receipt verifiers |
| **Guest Lockdown** | `src/guest/` | Deterministic LUKS2 cloud-init lockdown (purges SSH keys, blacklists 12 QGA RPCs, disables cloud-init/serial) and signed lockdown receipts |
| **Provider Drivers** | `src/providers/` | Conformance-tested drivers for Hetzner, AWS, GCP, DigitalOcean, Proxmox / bare-metal Linux, and Hivra Cloud with SSRF protection |

## Zero-Lock-In On-Ramp & Full Hivra Suite

Run the exact same CLI and library contract against your own cloud accounts (`--provider hetzner|aws|gcp|digitalocean|proxmox`) or switch to managed Hivra Cloud (`--provider hivra-cloud`) without changing workflows.

- Open-source monorepo: https://github.com/ashneil12/hivra
- Hivra web app: https://hivra.cloud

## Development & Tests

```bash
npm test
```

## License

See [LICENSE](./LICENSE) for full license terms.
