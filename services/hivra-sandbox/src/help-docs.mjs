import {
  createHelpResolver,
  formatRootHelp,
  OSS_CLOUD_FOOTER,
} from "./cli-ergonomics.mjs";

export const SANDBOX_HELP_RESOLVER = createHelpResolver({
  bin: "hivra-sandbox",
  rootHelp: formatRootHelp({
    title: "hivra-sandbox: encrypted cloud computers and isolated cloud sandboxes with zero standing operator access",
    usage: [
      "hivra-sandbox providers [--json]",
      "hivra-sandbox tiers [--json]",
      "hivra-sandbox create [--provider <hivra-cloud|hetzner|aws|gcp|digitalocean|proxmox>] [--confidential sev-snp|tdx] [--ephemeral-shred] [--name <name>] [--json]",
      "hivra-sandbox access <grant|list|revoke|log> <id> [options] [--json]",
      "hivra-sandbox audit verify <id> --log <file> --guest-pubkey-file <pem> [--json]",
      "hivra-sandbox attestation verify <id> --receipt <file> [options] [--json]",
      "hivra-sandbox stop <id> [--provider <provider>] [--json]",
      "hivra-sandbox destroy <id> [--provider <provider>] [--crypto-shred|--no-crypto-shred] [--dry-run] [--yes|--force] [--json]",
      "hivra-sandbox <command> --help [--json]",
      "hivra-sandbox --version [--json]",
    ],
    commands: [
      ["providers", "List supported cloud/bare-metal providers and confidential computing capabilities"],
      ["tiers", "Inspect Tier 1 (encrypted disk) vs Tier 2 (confidential SEV-SNP/TDX) guarantees"],
      ["create", "Provision an encrypted cloud sandbox on Hivra Cloud or BYO providers"],
      ["access", "Manage temporary break-glass access grants (grant, list, revoke, log)"],
      ["audit", "Verify tamper-evident guest audit hash chains offline"],
      ["attestation", "Verify Tier 1 lockdown receipts or Tier 2 confidential hardware quotes offline"],
      ["stop", "Stop a running sandbox"],
      ["destroy", "Destroy a sandbox with optional cryptographic disk shredding (--dry-run, --yes)"],
    ],
    examples: [
      "hivra-sandbox providers --json",
      "hivra-sandbox tiers --json",
      "hivra-sandbox destroy sb-123 --dry-run --json",
    ],
    notes: [
      "Defaults: --provider defaults to hivra-cloud (HIVRA_API_KEY). BYO providers (hetzner, aws, gcp, digitalocean, proxmox) require --accessd-sha256 <64-hex> (guest /usr/local/lib/hivra/hivra-accessd.mjs digest), --cp-pubkey-file <pem> (or --control-plane-pubkey-file <pem>), plus --enrollment-url <https://...> or --ephemeral-shred, and a provider token env var (HETZNER_API_TOKEN, AWS_AUTH_HEADER, GCP_ACCESS_TOKEN, DIGITALOCEAN_API_TOKEN, PROXMOX_API_TOKEN).",
    ],
    footer: OSS_CLOUD_FOOTER,
  }),
  subcommands: {
    providers: {
      summary: "List supported providers and confidential computing capabilities",
      usage: ["hivra-sandbox providers [--json]"],
      options: [["--json", "Output structured JSON"]],
      examples: ["hivra-sandbox providers", "hivra-sandbox providers --json"],
    },
    tiers: {
      summary: "Show security tier guarantees (standard-encrypted, SEV-SNP, TDX)",
      usage: ["hivra-sandbox tiers [--json]"],
      options: [["--json", "Output structured JSON"]],
      examples: ["hivra-sandbox tiers", "hivra-sandbox tiers --json"],
    },
    create: {
      summary: "Create an encrypted sandbox on Hivra Cloud or a BYO provider",
      usage: [
        "hivra-sandbox create [--provider <hivra-cloud|hetzner|aws|gcp|digitalocean|proxmox>]",
        "                     [--confidential sev-snp|tdx] [--ephemeral-shred] [--name <name>]",
        "                     [--cp-pubkey-file <pem>] [--enrollment-url <https://...>] [--accessd-sha256 <hex>] [--json]",
      ],
      options: [
        ["--provider <name>", "Target provider (default: hivra-cloud)"],
        ["--confidential <mode>", "Optional Tier 2 mode: sev-snp or tdx"],
        ["--name <name>", "Human-readable sandbox label"],
        ["--ephemeral-shred", "Use RAM-only ephemeral LUKS2 keys (BYO)"],
        ["--cp-pubkey-file <pem>", "Control-plane Ed25519 SPKI public key PEM (BYO)"],
        ["--enrollment-url <url>", "HTTPS enrollment callback URL (BYO)"],
        ["--accessd-sha256 <hex>", "Pinned 64-hex SHA-256 of guest hivra-accessd.mjs (BYO)"],
        ["--json", "Output structured JSON"],
      ],
      examples: [
        "hivra-sandbox create --name dev-box --json",
        "hivra-sandbox create --provider hetzner --ephemeral-shred --cp-pubkey-file ./cp.pub.pem --accessd-sha256 <64-hex> --json",
      ],
    },
    access: {
      summary: "Manage temporary break-glass access grants and access logs",
      usage: [
        "hivra-sandbox access grant <id> --scope <scopes> [--ttl 30m] --for <label> --reason <reason> [--provider hivra-cloud] [--json]",
        "hivra-sandbox access list <id> [--provider hivra-cloud] [--json]",
        "hivra-sandbox access revoke <grant-id> [--provider hivra-cloud] [--accessd-url <url>] [--json]",
        "hivra-sandbox access log <id> [--verify --guest-pubkey-file <pem>] [--provider hivra-cloud] [--accessd-url <url>] [--json]",
      ],
      options: [
        ["--scope <scopes>", "Comma-separated scopes (grant)"],
        ["--ttl <duration>", "Grant TTL between 5m and 4h (default: 30m)"],
        ["--for <label>", "Grantee label (grant)"],
        ["--reason <text>", "Audit reason (required for grant)"],
        ["--verify", "Verify signed guest audit chain (log)"],
        ["--json", "Output structured JSON"],
      ],
      examples: [
        'hivra-sandbox access grant sb-123 --scope logs:read --ttl 30m --for "Support" --reason "Inspect build failure" --json',
        "hivra-sandbox access list sb-123 --json",
        "hivra-sandbox access revoke grant-456 --json",
      ],
    },
    audit: {
      summary: "Verify tamper-evident guest audit hash chains offline",
      usage: ["hivra-sandbox audit verify <id> --log <file> --guest-pubkey-file <pem> [--json]"],
      options: [
        ["--log <file>", "Path to exported JSON audit log"],
        ["--guest-pubkey-file <pem>", "Guest Ed25519 public key PEM"],
        ["--json", "Output structured JSON"],
      ],
      examples: [
        "hivra-sandbox audit verify sb-123 --log ./audit.json --guest-pubkey-file ./guest.pub.pem --json",
      ],
    },
    attestation: {
      summary: "Verify Tier 1 lockdown receipts or Tier 2 confidential hardware quotes offline",
      usage: [
        "hivra-sandbox attestation verify <id> --receipt <file> [--guest-pubkey-sha256 <hex>] [--guest-pubkey-file <pem>]",
        "                                 [--accessd-sha256 <hex>] [--amd-root <pem>] [--intel-root <pem>] [--release-key <pem>] [--json]",
      ],
      options: [
        ["--receipt <file>", "Path to lockdown or confidential receipt JSON"],
        ["--guest-pubkey-sha256 <hex>", "Pin expected guest public key SHA-256 (Tier 1)"],
        ["--guest-pubkey-file <pem>", "Pin expected guest public key PEM (Tier 1)"],
        ["--amd-root / --intel-root", "Trusted hardware root PEM (Tier 2)"],
        ["--release-key <pem>", "Trusted release signing key PEM (Tier 2)"],
        ["--json", "Output structured JSON"],
      ],
      examples: [
        "hivra-sandbox attestation verify sb-123 --receipt ./receipt.json --json",
        "hivra-sandbox attestation verify sb-123 --receipt ./receipt.json --guest-pubkey-file ./guest.pub.pem --json",
      ],
    },
    stop: {
      summary: "Stop a running sandbox",
      usage: ["hivra-sandbox stop <id> [--provider <provider>] [--json]"],
      options: [
        ["--provider <name>", "Target provider (default: hivra-cloud)"],
        ["--json", "Output structured JSON"],
      ],
      examples: [
        "hivra-sandbox stop sb-123",
        "hivra-sandbox stop sb-123 --json",
      ],
    },
    destroy: {
      summary: "Destroy a sandbox with optional cryptographic disk shredding",
      usage: ["hivra-sandbox destroy <id> [--provider <provider>] [--crypto-shred|--no-crypto-shred] [--dry-run] [--yes|--force] [--json]"],
      options: [
        ["--provider <name>", "Target provider (default: hivra-cloud)"],
        ["--crypto-shred", "Cryptographically shred LUKS2 keyslots (default)"],
        ["--no-crypto-shred", "Skip cryptographic shredding"],
        ["--dry-run", "Preview destroy plan without calling provider"],
        ["--yes / --force", "Explicit non-interactive confirmation flag"],
        ["--json", "Output structured JSON"],
      ],
      examples: [
        "hivra-sandbox destroy sb-123 --dry-run --json",
        "hivra-sandbox destroy sb-123 --yes --json",
      ],
    },
  },
});

export const CLI_HELP_TEXT = SANDBOX_HELP_RESOLVER.getRootHelp().trimEnd();

export function formatProvidersTable(providers) {
  const header = [
    "PROVIDER".padEnd(14),
    "ENCRYPTION".padEnd(14),
    "ZERO-ACCESS".padEnd(13),
    "CONFIDENTIAL MODES".padEnd(26),
    "SHRED",
  ].join(" ");
  const sep = "-".repeat(header.length);
  const rows = providers.map((p) => {
    const conf = (p.confidentialModes || []).filter((m) => m !== "none");
    const confLabel = conf.length > 0 ? conf.join(", ") : "none (Tier 1 only)";
    return [
      String(p.provider).padEnd(14),
      String(p.encryptionAtRest).padEnd(14),
      String(p.zeroStandingAccess ? "yes" : "no").padEnd(13),
      confLabel.padEnd(26),
      p.supportsEphemeralShred ? "yes" : "no",
    ].join(" ");
  });
  return [header, sep, ...rows];
}

export function formatTiersTable(tiers) {
  const lines = [
    "Hivra Sandbox Security Tiers (honest hardware boundary):",
    "",
  ];
  for (const t of tiers) {
    const label =
      t.tier === "standard-encrypted"
        ? "Tier 1 (Default): standard-encrypted"
        : t.tier === "confidential-sev-snp"
          ? "Tier 2 (Opt-In):  confidential-sev-snp (AMD SEV-SNP)"
          : "Tier 2 (Opt-In):  confidential-tdx (Intel TDX)";
    lines.push(label);
    lines.push(`  Disk encrypted at rest (LUKS2):          ${t.diskEncryptedAtRest ? "yes" : "no"}`);
    lines.push(`  Zero standing operator access:           ${t.zeroStandingOperatorAccess ? "yes" : "no"}`);
    lines.push(`  Hardware memory encryption:              ${t.hardwareMemoryEncryption ? "yes (attested)" : "no"}`);
    lines.push(
      `  Protects against host-root RAM readout:  ${t.protectsAgainstHostRootRamInspection ? "yes (attested)" : "no"}`,
    );
    lines.push("");
  }
  return lines.slice(0, -1);
}

export function formatAttestationResult(targetId, res) {
  if (res.valid) {
    const tierLabel =
      res.tier === "standard-encrypted"
        ? res.guestPubkeyPinned
          ? "standard-encrypted, pinned guest key"
          : "standard-encrypted, unpinned self-signed receipt"
        : res.tier || res.hardware || "verified";
    const lines = [
      `Attestation: VALID (${tierLabel})`,
      `  Instance: ${targetId}`,
    ];
    if (res.payload?.guestPubkeySha256) {
      lines.push(`  Guest pubkey SHA-256: ${res.payload.guestPubkeySha256}`);
    }
    if (res.payload?.accessdSha256) {
      lines.push(`  accessd SHA-256:      ${res.payload.accessdSha256}`);
    }
    if (res.measurementDigest) {
      lines.push(`  Measurement digest:   ${res.measurementDigest}`);
    }
    if (res.tier === "standard-encrypted" && !res.guestPubkeyPinned) {
      lines.push(
        "  Note:                 Guest key is unpinned; pass --guest-pubkey-sha256 <hex> or --guest-pubkey-file <pem> to pin.",
      );
    }
    return lines;
  }
  const lines = [
    `Attestation: INVALID (${res.reason || "verification_failed"})`,
    `  Instance: ${targetId}`,
  ];
  if (res.detail) {
    lines.push(`  Detail:   ${res.detail}`);
  }
  return lines;
}

export function formatAuditResult(targetId, res) {
  if (res.valid) {
    return [
      "Audit chain: VALID",
      `  Instance:    ${targetId}`,
      `  Entries:     ${res.entryCount}`,
      `  Latest seq:  ${res.latestSeq}`,
      `  Latest hash: ${res.latestHash}`,
    ];
  }
  return [
    `Audit chain: INVALID (${res.reason || "verification_failed"})`,
    `  Instance:      ${targetId}`,
    `  Broken at seq: ${res.brokenAtSeq ?? "unknown"}`,
    `  Verified seq:  ${res.latestSeq}`,
  ];
}
