import {
  CANARY_MEMORY_OVERCOMMIT_PROVISIONER_VERSIONS,
  type CanaryMemoryOvercommit,
} from "@/lib/infrastructure/host-capacity-policy";
import canaryMemoryOvercommitRelease from "../../../provisioner-releases/2026.11.28.2.json";
import zswapAdmissionRelease from "../../../provisioner-releases/2026.12.29.2.json";
import hermesRestartRecoveryRelease from "../../../provisioner-releases/2027.01.02.1.json";

export interface WakeOvercommitAdmission {
  grant: CanaryMemoryOvercommit;
  helperSha256: string;
  helperSha256ByVersion?: Record<string, string>;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

export function resolveCanaryOvercommitAdmission(grant: CanaryMemoryOvercommit): WakeOvercommitAdmission {
  const helper = canaryMemoryOvercommitRelease.files.find((file) => file.path === "hivra-host-capacity-admission");
  const zswapHelper = zswapAdmissionRelease.files.find((file) => file.path === "hivra-host-capacity-admission");
  if (!helper || !zswapHelper) throw new Error("Canary admission helper is not sealed.");
  return {
    grant,
    helperSha256: helper.sha256,
    helperSha256ByVersion: {
      [zswapAdmissionRelease.version]: zswapHelper.sha256,
      [hermesRestartRecoveryRelease.version]: zswapHelper.sha256,
    },
  };
}

export function buildCanaryOvercommitVersionCheckShell(
  overcommit: WakeOvercommitAdmission,
  shellQuote: (value: string) => string,
): string {
  if (!SHA256_RE.test(overcommit.helperSha256)) throw new Error("Invalid Canary admission helper digest.");
  const entries = Object.entries(overcommit.helperSha256ByVersion ?? {});
  for (const [, digest] of entries) {
    if (!SHA256_RE.test(digest)) throw new Error("Invalid Canary admission helper digest.");
  }
  const byVersionCase = entries.length > 0
    ? `    case "$CANARY_PROVISIONER_VERSION" in\n${entries.map(([ver, sha]) => `      ${shellQuote(ver)}) EXPECTED_HELPER_SHA=${shellQuote(sha)} ;;`).join("\n")}\n    esac\n`
    : "";
  return `    CANARY_PROVISIONER_VERSION="$(tr -d '[:space:]' < "$PROVISIONER_DIR/VERSION")"
    case "$CANARY_PROVISIONER_VERSION" in
      ${CANARY_MEMORY_OVERCOMMIT_PROVISIONER_VERSIONS.map(shellQuote).join("|")}) ;;
      *) return 1 ;;
    esac
    EXPECTED_HELPER_SHA=${shellQuote(overcommit.helperSha256)}
${byVersionCase}    [ "$(sha256sum "$PROVISIONER_DIR/hivra-host-capacity-admission" | cut -d ' ' -f1)" = "$EXPECTED_HELPER_SHA" ] || return 1
`;
}
