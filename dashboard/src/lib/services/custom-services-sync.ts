import "server-only";

import {
  CUSTOM_SERVICE_MANIFEST_CONTAINER_DIR,
  CUSTOM_SERVICE_SLUG_REGEX,
  normalizeCustomServiceWorkingDir,
  type PublicCustomService,
} from "@/lib/custom-services";
import { buildHostCaddyReloadScript } from "@/lib/services/hetzner-instance-builders";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export interface CustomServiceScaffoldFile {
  workingDir: string;
  filename: string;
  content: string;
}

export interface CustomServicesLiveSyncInput {
  instanceId: string;
  containerName: string;
  caddyfile: string;
  manifestJson: string;
  scaffold?: CustomServiceScaffoldFile;
}

export type SupervisorMountState = "present" | "absent" | "unknown";
export type StarterScaffoldState = "created" | "skipped_existing" | "none";

export function buildCustomServicesLiveSyncScript(
  input: CustomServicesLiveSyncInput,
): string {
  const manifestB64 = Buffer.from(input.manifestJson, "utf8").toString("base64");
  const caddyB64 = Buffer.from(input.caddyfile, "utf8").toString("base64");
  const gatewayContainer = `${input.containerName}-gateway`;

  const scaffoldLines: string[] = [];
  if (input.scaffold) {
    const dirCheck = normalizeCustomServiceWorkingDir(input.scaffold.workingDir);
    if (!dirCheck.ok) {
      throw new Error(dirCheck.error);
    }
    if (!/^[A-Za-z0-9._-]+$/.test(input.scaffold.filename)) {
      throw new Error("Invalid starter filename");
    }
    const contentB64 = Buffer.from(input.scaffold.content, "utf8").toString("base64");
    const targetDir = dirCheck.value;
    const targetFile = `${targetDir}/${input.scaffold.filename}`;
    const innerScript = [
      "set -e",
      `mkdir -p ${shellQuote(targetDir)}`,
      `if [ ! -e ${shellQuote(targetFile)} ]; then`,
      `  printf '%s' ${shellQuote(contentB64)} | base64 -d > ${shellQuote(targetFile)}`,
      `  chmod 755 ${shellQuote(targetFile)}`,
      '  echo "STARTER_SCAFFOLDED=created"',
      "else",
      '  echo "STARTER_SCAFFOLDED=skipped_existing"',
      "fi",
    ].join("; ");
    scaffoldLines.push(
      `docker exec -u 1024:1024 ${shellQuote(gatewayContainer)} sh -c ${shellQuote(innerScript)} || true`,
    );
  }

  return [
    "set -euo pipefail",
    `INSTANCE_DIR=/opt/hermes/instances/${shellQuote(input.instanceId)}`,
    'MANIFEST_DIR="$INSTANCE_DIR/custom-services"',
    'MANIFEST="$MANIFEST_DIR/manifest.json"',
    'CADDY="$INSTANCE_DIR/Caddyfile"',
    'mkdir -p "$MANIFEST_DIR"',
    'chmod 755 "$MANIFEST_DIR"',
    'LOCK_FILE="$INSTANCE_DIR/.custom-services.lock"',
    'exec 9>"$LOCK_FILE"',
    'flock -w 30 9',
    'MANIFEST_TMP="$(mktemp "$MANIFEST_DIR/manifest.json.tmp.XXXXXX")"',
    'MANIFEST_BACKUP=""',
    'CADDY_TMP="$(mktemp "$INSTANCE_DIR/Caddyfile.tmp.XXXXXX")"',
    'CADDY_BACKUP=""',
    'cleanup_temps() { rm -f "$MANIFEST_TMP" "$CADDY_TMP" "$MANIFEST_BACKUP" "$CADDY_BACKUP"; }',
    'trap cleanup_temps EXIT',
    'if [ -f "$MANIFEST" ]; then MANIFEST_BACKUP="$(mktemp "$MANIFEST_DIR/manifest.json.bak.XXXXXX")"; cp -a "$MANIFEST" "$MANIFEST_BACKUP"; fi',
    'if [ -f "$CADDY" ]; then CADDY_BACKUP="$(mktemp "$INSTANCE_DIR/Caddyfile.bak.XXXXXX")"; cp -a "$CADDY" "$CADDY_BACKUP"; fi',
    `printf '%s' ${shellQuote(manifestB64)} | base64 -d > "$MANIFEST_TMP"`,
    'chmod 644 "$MANIFEST_TMP"',
    `printf '%s' ${shellQuote(caddyB64)} | base64 -d > "$CADDY_TMP"`,
    'mv -f "$CADDY_TMP" "$CADDY"',
    'mv -f "$MANIFEST_TMP" "$MANIFEST"',
    "rollback_all() {",
    '  if [ -n "$MANIFEST_BACKUP" ] && [ -f "$MANIFEST_BACKUP" ]; then',
    '    mv -f "$MANIFEST_BACKUP" "$MANIFEST"',
    "  else",
    '    rm -f "$MANIFEST"',
    "  fi",
    '  if [ -n "$CADDY_BACKUP" ] && [ -f "$CADDY_BACKUP" ]; then',
    '    mv -f "$CADDY_BACKUP" "$CADDY"',
    "    (cd /opt/hermes && docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1) || true",
    "  fi",
    "}",
    "if ! (",
    buildHostCaddyReloadScript({ optionalCompose: true }),
    "); then",
    "  rollback_all",
    "  echo CUSTOM_SERVICES_CADDY_RELOAD_FAILED >&2",
    "  exit 1",
    "fi",
    'rm -f "$CADDY_BACKUP" "$MANIFEST_BACKUP"',
    ...scaffoldLines,
    `MOUNTS="$(docker inspect --format '{{range .Mounts}}{{.Destination}} {{end}}' ${shellQuote(gatewayContainer)} 2>/dev/null || true)"`,
    `if printf ' %s ' "$MOUNTS" | grep -q ' ${CUSTOM_SERVICE_MANIFEST_CONTAINER_DIR} '; then`,
    '  echo "SUPERVISOR_MOUNT=present"',
    "else",
    '  echo "SUPERVISOR_MOUNT=absent"',
    "fi",
    'echo "CUSTOM_SERVICES_SYNC_OK"',
  ].join("\n");
}

export function parseSupervisorMountState(stdout: string): SupervisorMountState {
  if (/^SUPERVISOR_MOUNT=present$/m.test(stdout)) return "present";
  if (/^SUPERVISOR_MOUNT=absent$/m.test(stdout)) return "absent";
  return "unknown";
}

export function parseStarterScaffoldState(stdout: string): StarterScaffoldState {
  if (/^STARTER_SCAFFOLDED=created$/m.test(stdout)) return "created";
  if (/^STARTER_SCAFFOLDED=skipped_existing$/m.test(stdout)) return "skipped_existing";
  return "none";
}

export interface CustomServiceProbeResult {
  listening: boolean;
  loopbackOnly?: boolean;
  logTail: string;
}

export function buildCustomServicesProbeScript(input: {
  containerName: string;
  services: ReadonlyArray<Pick<PublicCustomService, "slug" | "port">>;
}): string {
  const gatewayContainer = `${input.containerName}-gateway`;
  const payload = input.services
    .filter(
      (svc) =>
        CUSTOM_SERVICE_SLUG_REGEX.test(svc.slug) &&
        Number.isInteger(svc.port) &&
        svc.port >= 1024 &&
        svc.port <= 65535,
    )
    .map((svc) => ({ slug: svc.slug, port: svc.port }));

  const pyScript = [
    "import json, os, socket, sys",
    "from pathlib import Path",
    "services = json.loads(sys.argv[1])",
    'base_home = Path(os.environ.get("HERMES_HOME", "/home/hermes/.hermes"))',
    "try:",
    "    net_ip = socket.gethostbyname(socket.gethostname())",
    "except OSError:",
    '    net_ip = "127.0.0.1"',
    "def can_connect(host, port):",
    "    try:",
    "        with socket.create_connection((host, port), timeout=1.0):",
    "            return True",
    "    except OSError:",
    "        return False",
    "out = {}",
    "for svc in services:",
    '    slug = svc["slug"]',
    '    port = int(svc["port"])',
    "    net_ok = can_connect(net_ip, port)",
    '    loop_ok = True if net_ok else can_connect("127.0.0.1", port)',
    '    log_path = base_home / "logs" / ("custom-service-" + slug + ".log")',
    '    log_tail = ""',
    "    if log_path.is_file():",
    "        try:",
    '            with log_path.open("rb") as fh:',
    "                fh.seek(0, os.SEEK_END)",
    "                size = fh.tell()",
    "                fh.seek(max(0, size - 65536))",
    '                raw = fh.read().decode("utf-8", errors="replace")',
    '            log_tail = "\\n".join(raw.splitlines()[-20:])[-2000:]',
    "        except OSError:",
    '            log_tail = ""',
    '    out[slug] = {"listening": net_ok, "loopbackOnly": (not net_ok and loop_ok), "logTail": log_tail}',
    'print("HIVRA_CUSTOM_SERVICES_PROBE " + json.dumps(out))',
  ].join("\n");

  return `set -euo pipefail
docker exec ${shellQuote(gatewayContainer)} python3 -c ${shellQuote(pyScript)} ${shellQuote(JSON.stringify(payload))}
`;
}

export function parseCustomServicesProbeOutput(
  stdout: string,
): Record<string, CustomServiceProbeResult> {
  const marker = "HIVRA_CUSTOM_SERVICES_PROBE ";
  const line = stdout
    .split(/\r?\n/)
    .reverse()
    .find((entry) => entry.startsWith(marker));
  if (!line) return {};
  try {
    const parsed = JSON.parse(line.slice(marker.length)) as Record<string, unknown>;
    const results: Record<string, CustomServiceProbeResult> = {};
    for (const [slug, raw] of Object.entries(parsed)) {
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const record = raw as Record<string, unknown>;
        results[slug] = {
          listening: record.listening === true,
          loopbackOnly: record.loopbackOnly === true,
          logTail: typeof record.logTail === "string" ? record.logTail : "",
        };
      }
    }
    return results;
  } catch {
    return {};
  }
}
