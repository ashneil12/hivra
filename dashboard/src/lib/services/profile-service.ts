import { createHash } from "node:crypto";

import { sshExec, type ProxmoxSshHostConfig } from "@/lib/hetzner/ssh";
import { redactSensitiveCommandOutput } from "@/lib/command-output-redaction";
import { reportOpsEvent } from "@/lib/ops-events";
import { supabaseAdmin } from "@/lib/supabase";
import { getHetznerInstanceStatus, buildHermesEnvLines, buildHonchoConfig, buildProviderEnv, buildProviderEnvResetMap, type AgentSettings, type HonchoSettings } from "@/lib/services/hetzner-instance-service";
import { getProxmoxInfrastructure } from "@/lib/services/proxmox-instance-service";
import { PROVIDER_ID_MAP, resolveProviderBaseUrl } from "@/lib/services/provider-config";
import { hasEnvValueLineBoundary } from "@/lib/services/env-file-lines";
import { supportsHermesAuthProvider } from "@/lib/provider-auth";
import type { A2ASettings } from "@/lib/instance-settings";
import { resolveHermesHomeDirFromConfig } from "@/lib/hermes-home";
import { normalizeModelValue } from "@/lib/models";
import { log } from "@/lib/logger";
import { isWebfreeBackend } from "@/lib/types/instance";
import { GATEWAY_SUBPROFILE_SUPERVISOR_SH_B64 } from "@/lib/services/gateway-supervisor";
import { buildManagedGatewayStatusCommand } from "@/lib/services/managed-gateway-command";
import { getHermesGuestSshTarget } from "@/lib/services/proxmox-infrastructure";

// SCRIPTURE_ANCHOR: profile-branch | John 15:5 | Verse: I am the vine. You are the branches.
const LOG_SOURCE = "profile-service";

const CADDY_FQDN_ALLOWLIST = /^[a-zA-Z0-9.-]+$/;

export interface Profile {
  id: string;
  instance_id: string;
  user_id: string;
  name: string;
  display_name: string | null;
  model: string | null;
  provider: string | null;
  system_prompt: string | null;
  gateway_port: number | null;
  status: "stopped" | "running" | "creating" | "error";
  created_at: string;
  updated_at: string;
}

export class InstanceAccessError extends Error {
  constructor() {
    super("Instance not found or unauthorized");
    this.name = "InstanceAccessError";
  }
}

/** The named profile does not exist on this instance for this user (a normal 0-row lookup). */
export class ProfileNotFoundError extends Error {
  constructor() {
    super("Profile not found");
    this.name = "ProfileNotFoundError";
  }
}

export function sanitizeDockerName(name: string): string {
  if (!name || !/^[a-zA-Z0-9_-]+$/.test(name)) {
    throw new Error(`Invalid identifier format. Only alphanumeric characters, dashes, and underscores are allowed. Got: ${name}`);
  }
  return name;
}

export class ProfileService {
  private static pickAvailablePort(usedPorts: Set<number>): number {
    for (let port = 8650; port <= 8670; port++) {
      if (!usedPorts.has(port)) {
        return port;
      }
    }

    throw new Error("No available ports for new profile. Maximum of 18 profiles reached.");
  }

  private static buildContainerName(instanceId: string): string {
    return `agent-${instanceId}`;
  }

  private static buildProfileDir(hermesHome: string, safeName: string): string {
    return `${hermesHome}/profiles/${safeName}`;
  }

  private static buildHermesBinaryResolutionLines(): string[] {
    return [
      `HERMES_BIN=/opt/venv/bin/hermes`,
      `if [ ! -x "$HERMES_BIN" ]; then`,
      `  HERMES_BIN=/opt/hermes/.venv/bin/hermes`,
      `fi`,
      `if [ ! -x "$HERMES_BIN" ]; then`,
      `  HERMES_BIN=$(command -v hermes)`,
      `fi`,
    ];
  }

  private static buildPythonBinaryResolutionLines(): string[] {
    return [
      `HERMES_AGENT_DIR="\${HERMES_WEBUI_AGENT_DIR:-\${HERMES_HOME:-}/hermes-agent}"`,
      `PYTHON_BIN=/opt/venv/bin/python`,
      `if [ ! -x "$PYTHON_BIN" ]; then`,
      `  PYTHON_BIN=/opt/hermes/.venv/bin/python`,
      `fi`,
      `if [ ! -x "$PYTHON_BIN" ] && [ -n "$HERMES_AGENT_DIR" ]; then`,
      `  PYTHON_BIN="$HERMES_AGENT_DIR/.venv/bin/python"`,
      `fi`,
      `if [ ! -x "$PYTHON_BIN" ]; then`,
      `  PYTHON_BIN=$(command -v python3 || command -v python)`,
      `fi`,
    ];
  }

  private static buildDockerPythonCommand(instanceId: string, pythonCode: string): string {
    return [
      `docker exec ${this.buildContainerName(instanceId)} sh -lc '`,
      `set -e`,
      ...this.buildPythonBinaryResolutionLines(),
      `"$PYTHON_BIN" -`,
      `' <<'PY'`,
      pythonCode.trim(),
      `PY`,
    ].join("\n");
  }

  private static buildGatewayStopContainerLines(profileDir: string, safeName: string, removePidFile = false): string[] {
    const lines = [
      ...this.buildHermesBinaryResolutionLines(),
      `if [ -f ${profileDir}/gateway-supervisor.pid ]; then`,
      `  SUP=$(tr -dc 0-9 < ${profileDir}/gateway-supervisor.pid 2>/dev/null)`,
      `  if [ -n "$SUP" ]; then kill -TERM "$SUP" 2>/dev/null || true; fi`,
      `fi`,
      `"$HERMES_BIN" -p ${safeName} gateway stop || true`,
      `if [ -f ${profileDir}/gateway.pid ]; then`,
      `  PID=$(python3 -c "import json, sys; d=sys.stdin.read().strip(); print(json.loads(d).get(\\"pid\\", \\"\\")) if d.startswith(\\"{\\") else print(d)" < ${profileDir}/gateway.pid 2>/dev/null)`,
      `  if [ -n "$PID" ]; then`,
      `    kill -9 $PID 2>/dev/null || true`,
      `  fi`,
    ];

    if (removePidFile) {
      lines.push(`  rm -f ${profileDir}/gateway.pid`);
    }

    lines.push(`fi`);
    if (removePidFile) {
      lines.push(`rm -f ${profileDir}/gateway-supervisor.pid`);
    }
    return lines;
  }

  private static buildGatewayStopScript(
    containerName: string,
    profileDir: string,
    safeName: string,
    options?: { removePidFile?: boolean; removeProfileDir?: boolean }
  ): string {
    const lines = this.buildGatewayStopContainerLines(profileDir, safeName, options?.removePidFile);

    if (options?.removeProfileDir) {
      lines.push(`rm -rf ${profileDir} || true`);
    }

    return `
docker exec ${containerName} sh -c '
  ${lines.join("\n  ")}
'
`;
  }

  private static buildGatewayStartScript(
    containerName: string,
    hermesHome: string,
    profileDir: string,
    safeName: string,
    gatewayPort: number
  ): string {
    const stopExistingGatewayLines = this.buildGatewayStopContainerLines(profileDir, safeName, true).join("\n  ");

    return `
docker exec -i ${containerName} sh << 'CONTAINEREOF'
  ${stopExistingGatewayLines}

  MAIN_KEY=$(grep "^API_SERVER_KEY" ${hermesHome}/.env 2>/dev/null | cut -d= -f2 | head -n 1 | tr -d '"\\r' || true)
  if [ -z "$MAIN_KEY" ]; then
    echo "API_SERVER_KEY missing from ${hermesHome}/.env; profile gateway cannot authenticate dashboard requests." >&2
    exit 1
  fi
  
  # Strip only API_SERVER_ overrides that need fresh values for this gateway port.
  # Messaging tokens (Telegram, Discord, Slack) are intentionally PRESERVED here.
  # They are only stripped at clone time in createProfile to prevent bot collisions.
  sed -i -E '/^(API_SERVER_(PORT|HOST|KEY|ENABLED)|PROFILE_NAME)=/d' ${profileDir}/.env 2>/dev/null || true
  rm -f ${profileDir}/gateway.pid 2>/dev/null || true
  
  # Inject explicit configuration into .env so it survives Python's load_dotenv(override=True)
  {
    echo "API_SERVER_PORT=${gatewayPort}"
    echo "API_SERVER_HOST=0.0.0.0"
    echo "API_SERVER_KEY=$MAIN_KEY"
    echo "API_SERVER_ENABLED=true"
    echo "PROFILE_NAME=${safeName}"
  } >> ${profileDir}/.env
  
  ${this.buildHermesBinaryResolutionLines().join("\n  ")}

  # .env is loaded non-executing inside gateway-supervisor.sh (never shell-sourced).

  # Launch the gateway under a self-restarting supervisor so a crash doesn't
  # silently drop this profile's cron + chat delivery until the next restart.
  echo ${GATEWAY_SUBPROFILE_SUPERVISOR_SH_B64} | base64 -d > ${profileDir}/gateway-supervisor.sh
  env HERMES_HOME=${profileDir} HERMES_BIN="$HERMES_BIN" nohup sh ${profileDir}/gateway-supervisor.sh </dev/null >> ${profileDir}/gateway.log 2>&1 &
  echo $! > ${profileDir}/gateway-supervisor.pid
  
  # Wait for the gateway to actually bind to its port (up to 15 seconds).
  # This replaces the old blind "sleep 2" which was too short.
  READY=0
  STATUS_READY=0
  STATUS_FILE=${profileDir}/gateway-status.log
  for i in $(seq 1 30); do
    if wget -qO /dev/null --timeout=1 http://127.0.0.1:${gatewayPort}/v1/models 2>/dev/null; then
      if [ -e "${hermesHome}/hermes-agent/.venv" ] || [ -L "${hermesHome}/hermes-agent/.venv" ]; then
        env HERMES_HOME=${profileDir} HERMES_WEBUI_AGENT_DIR=${hermesHome}/hermes-agent ${buildManagedGatewayStatusCommand()} > "$STATUS_FILE" 2>&1 || true
      else
        ( [ -x "$HERMES_BIN" ] && env -u UV_PROJECT_ENVIRONMENT HERMES_HOME=${profileDir} "$HERMES_BIN" gateway status ) > "$STATUS_FILE" 2>&1 || true
      fi
      if grep -q "Gateway is running" "$STATUS_FILE"; then
        READY=1
        STATUS_READY=1
        break
      fi
    fi
    sleep 0.5
  done

  if [ "$READY" != "1" ] || [ "$STATUS_READY" != "1" ]; then
    echo "Profile gateway failed to bind to port ${gatewayPort}." >&2
    if [ -f "$STATUS_FILE" ]; then
      cat "$STATUS_FILE" >&2 || true
    fi
    echo "Profile gateway env/config diagnostics:" >&2
    if [ -f ${profileDir}/.env ]; then
      awk -F= '/^(HERMES_INFERENCE_PROVIDER|OPENAI_BASE_URL|PROVIDER|LLM_PROVIDER|MODEL|HERMES_MODEL)=/ { print $1"=<set>" }' ${profileDir}/.env >&2 || true
    else
      echo "profile .env missing at ${profileDir}/.env" >&2
    fi
    if [ -f ${profileDir}/config.yaml ]; then
      awk '
        /^model:/ { in_model=1; print; next }
        in_model && /^  (default|provider|base_url):/ { print; next }
        in_model && /^[^[:space:]]/ { in_model=0 }
      ' ${profileDir}/config.yaml >&2 || true
    else
      echo "profile config.yaml missing at ${profileDir}/config.yaml" >&2
    fi
    if [ -f ${profileDir}/gateway.log ]; then
      tail -n 80 ${profileDir}/gateway.log >&2 || true
    fi
    exit 1
  fi
CONTAINEREOF
`;
  }

  /**
   * Retrieves the IPv4 address of the host running the actual agent container.
   *
   * Returns the *guest* IP for both providers — sshExec auto-bastions Proxmox
   * private IPs through PROXMOX_SSH_HOST (see hetzner/ssh.ts:isProxmoxPrivateGuestIp),
   * so callers can use the same docker-exec patterns regardless of where the
   * VM lives.
   */
  static async getHostIpForInstance(instanceId: string, userId: string): Promise<string> {
    return (await ProfileService.getGuestSshForInstance(instanceId, userId)).ip;
  }

  /**
   * The guest IP plus the `sshExec` target for it (`getHermesGuestSshTarget`):
   * the instance's host, stored VMID and id. Pass both to every guest command;
   * the IP alone names a VM on every host that shares the private prefix.
   */
  static async getGuestSshForInstance(
    instanceId: string,
    userId: string
  ): Promise<{
    ip: string;
    guestTarget: ProxmoxSshHostConfig | null;
    /** The instance row already read here, so callers can reuse its config instead of re-reading it. */
    instance?: { config: Record<string, unknown> | null };
  }> {
    sanitizeDockerName(instanceId);
    const q = supabaseAdmin!.from("hermes_instances").select("id, status, deleted_at, host_id, config, ipv4_address, proxmox_vmid, proxmox_node, gateway_url").eq("id", instanceId).eq("user_id", userId);
    const { data: instance, error } = await (typeof (q as { neq?: unknown }).neq === "function" ? q.neq("status", "deleted") : q).maybeSingle<{
      id: string; status?: string | null; deleted_at?: string | null; host_id: string | null; config: Record<string, unknown> | null;
      ipv4_address: string | null; proxmox_vmid?: number | null; proxmox_node?: string | null; gateway_url?: string | null;
    }>();

    if (error) {
      throw new Error("Instance lookup failed");
    }
    if (!instance || instance.status === "deleted" || instance.deleted_at) {
      throw new InstanceAccessError();
    }
    const guestTarget = getHermesGuestSshTarget(instance);
    const ip = await ProfileService.resolveInstanceHostIp(instance);
    return { ip, guestTarget, instance: { config: instance.config } };
  }

  private static async resolveInstanceHostIp(instance: {
    host_id: string | null;
    config: Record<string, unknown> | null;
    ipv4_address: string | null;
  }): Promise<string> {

    const proxmoxInfrastructure = getProxmoxInfrastructure(instance.config ?? undefined);
    if (proxmoxInfrastructure) {
      return proxmoxInfrastructure.privateIpv4;
    }

    if (!instance.host_id) {
      if (instance.ipv4_address) {
        return instance.ipv4_address;
      }
      throw new Error("Instance host address is unavailable");
    }

    const { data: host, error: hostErr } = await supabaseAdmin!
      .from("hermes_hosts")
      .select("hetzner_server_id, ipv4_address")
      .eq("id", instance.host_id)
      .single<{ hetzner_server_id: number | null; ipv4_address: string | null }>();

    if (hostErr || !host) {
      throw new Error(`Host record missing for instance`);
    }

    if (host.ipv4_address) {
      return host.ipv4_address;
    }

    if (!host.hetzner_server_id) {
      throw new Error(`Host has no resolvable IPv4 address`);
    }

    const hs = await getHetznerInstanceStatus(host.hetzner_server_id);
    if (!hs.ipv4) {
      throw new Error(`Host IP address not yet available`);
    }
    return hs.ipv4;
  }

  /**
   * Pass `instance` (from getGuestSshForInstance) to reuse the row already read
   * for this request instead of querying hermes_instances again.
   */
  static async getHermesHomeForInstance(
    instanceId: string,
    userId: string,
    instance?: { config: Record<string, unknown> | null }
  ): Promise<string> {
    sanitizeDockerName(instanceId);
    if (!instance) {
      const { data, error } = await supabaseAdmin!
        .from("hermes_instances")
        .select("config")
        .eq("id", instanceId)
        .eq("user_id", userId)
        .maybeSingle<{ config: Record<string, unknown> | null }>();

      if (error) {
        throw new Error("Instance lookup failed");
      }
      if (!data) {
        throw new InstanceAccessError();
      }
      instance = data;
    }

    return resolveHermesHomeDirFromConfig(instance.config as Record<string, unknown> | undefined);
  }

  static async getProfileGatewayPort(instanceId: string, userId: string, name: string): Promise<number | null> {
    const safeName = sanitizeDockerName(name);
    const { data: profile, error } = await supabaseAdmin!
      .from("profiles")
      .select("gateway_port")
      .eq("instance_id", instanceId)
      .eq("user_id", userId)
      .eq("name", safeName)
      .maybeSingle();

    if (error) {
      throw new Error("Failed to resolve profile gateway port");
    }

    return typeof profile?.gateway_port === "number" ? profile.gateway_port : null;
  }

  static async getProfileProvider(instanceId: string, userId: string, name: string): Promise<string | null> {
    const safeName = sanitizeDockerName(name);
    const { data: profile, error } = await supabaseAdmin!
      .from("profiles")
      .select("provider")
      .eq("instance_id", instanceId)
      .eq("user_id", userId)
      .eq("name", safeName)
      .maybeSingle();

    if (error) {
      throw new Error("Failed to resolve profile provider");
    }

    return typeof profile?.provider === "string" ? profile.provider : null;
  }

  /**
   * Generates a shell command chunk that uses python to patch an env file cleanly.
   * It base64 encodes the payload to avoid bash string escaping nightmares.
   *
   * `reader` names what reads the file. "shell" is a file the gateway supervisor
   * sources (`set -a; . .env`): each value is single-quoted and anything the shell
   * cannot carry is refused. "compose" is a Docker Compose env_file: each value is
   * written unquoted, the form Compose parses, and only a line break is refused,
   * because it would start a new variable.
   */
  static buildEnvPatchCommand(
    envPath: string,
    updates: Record<string, string>,
    reader: "shell" | "compose" = "shell",
  ): string {
    const shellSourced = reader === "shell";
    for (const [key, value] of Object.entries(updates)) {
      if (value !== null && value !== undefined && typeof value !== "string") {
        throw new Error(`Refusing to write ${key}: env values must be strings`);
      }
    }
    for (const [key, value] of Object.entries(updates)) {
      if (hasEnvValueLineBoundary(String(value ?? ""))) {
        throw new Error(`Refusing to write ${key}: line breaks are not supported in env values`);
      }
    }
    if (shellSourced) {
      for (const [key, value] of Object.entries(updates)) {
        if (String(value ?? "").includes("'")) {
          throw new Error(`Refusing to write ${key}: apostrophes are not supported in env values`);
        }
      }
      for (const [key, value] of Object.entries(updates)) {
        if (String(value ?? "").endsWith("\\")) {
          throw new Error(`Refusing to write ${key}: a value that ends in a backslash leaves its closing quote escaped`);
        }
      }
    }
    const assignment = shellSourced ? `k + "='" + str(v) + "'"` : `k + "=" + str(v)`;
    const updatesB64 = Buffer.from(JSON.stringify(updates)).toString("base64");
    const escapedEnvPath = envPath
      .replace(/\\/g, "\\\\")
      .replace(/'/g, "\\'")
      .replace(/\r/g, "\\r")
      .replace(/\n/g, "\\n")
      .replace(/\0/g, "\\0");

    const pythonScript = `
import json, re, sys, base64
try:
    with open('${escapedEnvPath}', 'r') as f: content = f.read()
except FileNotFoundError:
    content = ''

updates = json.loads(base64.b64decode('${updatesB64}').decode('utf-8'))
for k, v in updates.items():
    ek = re.escape(k)
    if v == '' or v is None:
        content = re.sub(r'^' + ek + r'=.*\\n?', '', content, flags=re.MULTILINE)
    else:
        line = ${assignment}
        if re.search(r'^' + ek + r'=', content, flags=re.MULTILINE):
            content = re.sub(r'^' + ek + r'=.*', lambda m: line, content, flags=re.MULTILINE)
        else:
            content += '\\n' + line + '\\n'

content = re.sub(r'\\n{2,}', '\\n', content)

with open('${escapedEnvPath}', 'w') as f:
    f.write(content.strip() + '\\n')
`;

    const b64Python = Buffer.from(pythonScript).toString("base64");
    return [
      ...this.buildPythonBinaryResolutionLines(),
      `echo "${b64Python}" | base64 -d | "$PYTHON_BIN"`,
      ``,
    ].join("\n");
  }

  /**
   * Older WebUI VM compose files accidentally pinned the webui service to
   * uid/gid 1024. That pin bypasses the image entrypoint's root-time setup
   * when profile/provider saves force-recreate the container, causing WebUI
   * to restart-loop on "sudo: a terminal is required" / "/app" setup errors.
   *
   * Remove only the webui service pin. The sidecar service may still run as
   * 1024:1024 intentionally and must be left alone.
   */
  static buildRemoveWebUIUserPinCommand(composePath: string): string {
    const pythonScript = `
from pathlib import Path

compose_path = Path(${JSON.stringify(composePath)})
try:
    lines = compose_path.read_text().splitlines()
except FileNotFoundError:
    print("removed_webui_user_pin=false compose_missing=true")
    raise SystemExit(0)

out = []
in_services = False
current_service = None
removed = False

for line in lines:
    stripped = line.strip()

    if line and not line.startswith(" ") and stripped.endswith(":"):
        in_services = stripped == "services:"
        current_service = None
    elif in_services and line.startswith("  ") and not line.startswith("    ") and stripped.endswith(":"):
        current_service = stripped[:-1].strip("'\\\"")

    if (
        in_services
        and current_service == "webui"
        and stripped in ('user: "1024:1024"', "user: '1024:1024'", "user: 1024:1024")
    ):
        removed = True
        continue

    out.append(line)

if removed:
    compose_path.write_text("\\n".join(out) + "\\n")

print(f"removed_webui_user_pin={str(removed).lower()}")
`;

    const b64Python = Buffer.from(pythonScript).toString("base64");
    return [
      ...this.buildPythonBinaryResolutionLines(),
      `echo "removed_webui_user_pin_check=starting"`,
      `echo "${b64Python}" | base64 -d | "$PYTHON_BIN"`,
      ``,
    ].join("\n");
  }

  /**
   * List all profiles on the container via SSH and sync with the database.
   */
  static async syncProfiles(instanceId: string, userId: string) {
    const { ip, guestTarget, instance } = await this.getGuestSshForInstance(instanceId, userId);
    const hermesHome = await this.getHermesHomeForInstance(instanceId, userId, instance);
    const containerName = this.buildContainerName(instanceId);

    const script = `
      docker exec ${containerName} sh -c '
        if [ ! -d ${hermesHome}/profiles ]; then
           echo "[]";
           exit 0;
        fi
        python3 -c '
        import json, os, sys
        profiles_dir = os.path.join(sys.argv[1], "profiles")
        out = []
        if os.path.isdir(profiles_dir):
            for entry in sorted(os.listdir(profiles_dir)):
                full = os.path.join(profiles_dir, entry)
                if not os.path.isdir(full):
                    continue
                running = False
                pid_file = os.path.join(full, "gateway.pid")
                if os.path.isfile(pid_file):
                    try:
                        raw = open(pid_file, "r", encoding="utf-8", errors="ignore").read().strip()
                        pid_val = json.loads(raw).get("pid") if raw.startswith("{") else raw
                        pid = int(pid_val)
                        if pid > 0:
                            os.kill(pid, 0)
                            running = True
                    except Exception:
                        running = False
                out.append({"name": entry, "running": running})
        print(json.dumps(out))
        ' "${hermesHome}"
      '
    `;

    const res = await sshExec(ip, script, { timeoutMs: 15000, proxmoxHostConfig: guestTarget });
    if (!res.ok) {
      const failureDetails = redactSensitiveCommandOutput(
        [res.error, res.stderr, res.stdout]
          .map((value) => (typeof value === "string" ? value.trim() : ""))
          .filter(Boolean)
          .join(" | ") || "unknown ssh error",
        600
      );
      throw new Error(`Failed to sync profiles: ${failureDetails}`);
    }

    const jsonStart = res.stdout.indexOf("[");
    const jsonEnd = res.stdout.lastIndexOf("]") + 1;
    if (jsonStart === -1 || jsonEnd <= jsonStart) {
      throw new Error("Failed to parse profile sync output: missing JSON array");
    }

    const rawJson = res.stdout.substring(jsonStart, jsonEnd);
    let profiles: Array<{ name: string; running: boolean }>;

    try {
      profiles = JSON.parse(rawJson);
    } catch (err) {
      throw new Error(`Failed to parse profile sync output: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }

    const { data: currentDbProfiles, error: currentDbProfilesError } = await supabaseAdmin!
      .from("profiles")
      .select("id, name, status, gateway_port")
      .eq("instance_id", instanceId);

    if (currentDbProfilesError) {
      throw new Error("Failed to load existing profiles for sync");
    }

    const dbMap = new Map((currentDbProfiles || []).map((p) => [p.name, p]));
    const usedPorts = new Set(
      (currentDbProfiles || [])
        .map((profile) => profile.gateway_port)
        .filter((port): port is number => typeof port === "number" && Number.isFinite(port))
    );

    const statusUpdates = new Map<string, { ids: string[]; names: string[] }>();
    const newProfileRows: Array<{
      instance_id: string;
      user_id: string;
      name: string;
      gateway_port: number;
      status: string;
    }> = [];

    for (const p of profiles) {
      const expectedStatus = p.running ? "running" : "stopped";
      if (dbMap.has(p.name)) {
        const dbp = dbMap.get(p.name)!;
        if (dbp.status !== expectedStatus && dbp.status !== "creating") {
          const group = statusUpdates.get(expectedStatus) ?? { ids: [], names: [] };
          group.ids.push(dbp.id);
          group.names.push(p.name);
          statusUpdates.set(expectedStatus, group);
        }
        dbMap.delete(p.name);
      } else {
        const newPort = this.pickAvailablePort(usedPorts);
        usedPorts.add(newPort);
        newProfileRows.push({
          instance_id: instanceId,
          user_id: userId,
          name: p.name,
          gateway_port: newPort,
          status: expectedStatus,
        });
      }
    }

    for (const [status, group] of statusUpdates) {
      const { error: updateError } = await supabaseAdmin!
        .from("profiles")
        .update({ status })
        .in("id", group.ids);

      if (updateError) {
        throw new Error(`Failed to update synced profile ${group.names.join(", ")}`);
      }
    }

    if (newProfileRows.length > 0) {
      const { error: insertError } = await supabaseAdmin!.from("profiles").insert(newProfileRows);

      if (insertError) {
        throw new Error(`Failed to track synced profile ${newProfileRows.map((row) => row.name).join(", ")}`);
      }
    }

    const staleProfiles = Array.from(dbMap.values()).filter(
      (dbp) => dbp.status !== "creating"
    );
    if (staleProfiles.length > 0) {
      const { error: deleteError } = await supabaseAdmin!
        .from("profiles")
        .delete()
        .in("id", staleProfiles.map((dbp) => dbp.id));
      if (deleteError) {
        throw new Error(
          `Failed to delete stale synced profile ${staleProfiles.map((dbp) => dbp.name).join(", ")}`
        );
      }
    }
  }

  static async createProfile(instanceId: string, userId: string, params: { 
    name: string; 
    cloneFrom?: string;
    provider?: string;
    apiKey?: string;
    model?: string;
    avatarUrl?: string;
    linkUserMd?: boolean;
    agentSettings?: AgentSettings;
    honchoSettings?: HonchoSettings;
  }) {
    const normalizedModel = normalizeModelValue(params.model || "", params.provider);
    const safeName = sanitizeDockerName(params.name);
    const { ip, guestTarget, instance } = await this.getGuestSshForInstance(instanceId, userId);

    let profile: { id: string; [key: string]: unknown } | null = null;
    let lastInsertError: { code?: string; message?: string } | null = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const port = await this.allocatePort(instanceId);
      const { data: inserted, error } = await supabaseAdmin!
        .from("profiles")
        .insert({
          instance_id: instanceId,
          user_id: userId,
          name: params.name,
          provider: params.provider,
          model: normalizedModel,
          avatar_url: params.avatarUrl,
          system_prompt: params.agentSettings?.systemPrompt,
          gateway_port: port,
          status: "creating"
        })
        .select()
        .single();
      if (!error && inserted) {
        profile = inserted;
        break;
      }
      lastInsertError = error;
      if (error?.code !== "23505") {
        break;
      }
    }

    if (!profile) {
      throw new Error(lastInsertError?.message ? `Could not create profile record: ${lastInsertError.message}` : "Could not create profile record");
    }

    try {
      const hermesHome = await this.getHermesHomeForInstance(instanceId, userId, instance);
      const containerName = this.buildContainerName(instanceId);

      let cloneFlag = "";
      if (params.cloneFrom && params.cloneFrom !== "default" && params.cloneFrom !== "none") {
          cloneFlag = `--clone --clone-from ${sanitizeDockerName(params.cloneFrom)}`;
      } else if (params.cloneFrom === "default") {
          cloneFlag = `--clone`;
      }

      const createScript = this.buildDockerPythonCommand(
        instanceId,
        `
import pathlib
import subprocess
import sys

safe_name = ${JSON.stringify(safeName)}
clone_flag = ${JSON.stringify(cloneFlag)}

venv_candidates = [
    pathlib.Path("/opt/venv/bin/hermes"),
    pathlib.Path("/opt/hermes/.venv/bin/hermes"),
]

hermes_bin = next((str(path) for path in venv_candidates if path.exists()), None)
if hermes_bin is None:
    hermes_bin = "hermes"

cmd = [hermes_bin, "profile", "create", safe_name]
if clone_flag:
    cmd.extend(clone_flag.split())
cmd.append("--no-alias")

completed = subprocess.run(cmd, stdout=sys.stdout, stderr=sys.stderr)
if completed.returncode != 0:
    raise SystemExit(completed.returncode)
        `
      );
      
      const res = await sshExec(ip, createScript, { timeoutMs: 30000, proxmoxHostConfig: guestTarget });
      if (!res.ok) throw new Error(res.stderr || res.stdout);

      const isCloning = !!(params.cloneFrom && params.cloneFrom !== 'none');
      if (isCloning) {
        const stripTokensScript = `docker exec ${containerName} sed -i -E '/^(TELEGRAM_BOT_TOKEN|DISCORD_BOT_TOKEN|SLACK_APP_TOKEN|SLACK_BOT_TOKEN)=/d' ${hermesHome}/profiles/${safeName}/.env 2>/dev/null || true`;
        await sshExec(ip, stripTokensScript, { timeoutMs: 10000, proxmoxHostConfig: guestTarget });
      }

      const b64 = (str: string) => Buffer.from(str).toString("base64");
      let injectScript = `\nprofile_dir="${hermesHome}/profiles/${safeName}"\n`;

      const hasProviderOverride = !!(params.provider || params.model);
      const hasApiKeyOverride = !!params.apiKey;
      const hasEnvOverrides = !!(hasApiKeyOverride || hasProviderOverride || params.agentSettings?.tavilyApiKey || params.agentSettings?.exaApiKey || params.agentSettings?.browserbaseApiKey || params.agentSettings?.browserUseApiKey);

      if (!isCloning) {
        const envLines = buildHermesEnvLines({
          containerName,
          apiServerKey: "",
          provider: params.provider || "openrouter",
          apiKey: params.apiKey,
          model: normalizedModel,
          agentSettings: params.agentSettings,
          honchoSettings: params.honchoSettings
        }).join("\n");
        injectScript += `echo "${b64(envLines)}" | base64 -d > "$profile_dir/.env"\n`;
      } else if (hasEnvOverrides) {
        const patchDict: Record<string, string> = buildProviderEnvResetMap();
        if (params.provider) {
          const hermesProvider = PROVIDER_ID_MAP[params.provider] ?? params.provider;
          patchDict['PROVIDER'] = hermesProvider;
          patchDict['LLM_PROVIDER'] = hermesProvider;
          patchDict['HERMES_INFERENCE_PROVIDER'] = hermesProvider;
        }
        if (normalizedModel) {
          patchDict['MODEL'] = normalizedModel;
          patchDict['HERMES_MODEL'] = normalizedModel;
          patchDict['HERMES_SUBAGENT_MODEL'] = normalizedModel;
        }
        const providerOverride = params.provider;
        const shouldPatchProviderEnv =
          !!providerOverride && (hasApiKeyOverride || supportsHermesAuthProvider(providerOverride));
        if (providerOverride && shouldPatchProviderEnv) {
          const providerEnvLines = buildProviderEnv(providerOverride, params.apiKey || "");
          for (const line of providerEnvLines) {
            const eqIdx = line.indexOf('=');
            if (eqIdx > 0) {
              patchDict[line.substring(0, eqIdx)] = line.substring(eqIdx + 1);
            }
          }
        }
        if (hasApiKeyOverride && params.apiKey) {
          patchDict['API_KEY'] = params.apiKey;
          patchDict['LLM_API_KEY'] = params.apiKey;
        }
        
        injectScript += ProfileService.buildEnvPatchCommand(`${hermesHome}/profiles/${safeName}/.env`, patchDict, "shell");
      }

      const honchoFileContent = buildHonchoConfig(params.honchoSettings) || "{}";

      {
        const dashProvider = params.provider || 'openrouter';
        const hermesProvider = params.provider
          ? (PROVIDER_ID_MAP[params.provider] ?? params.provider)
          : 'openrouter';
        const modelName = normalizedModel || '';
        const yamlQuoted = (v: string) => JSON.stringify(String(v).replace(/[\r\n\0]/g, ""));
        const configLines: string[] = ['model:'];
        if (modelName) configLines.push(`  default: ${yamlQuoted(modelName)}`);
        configLines.push(`  provider: ${yamlQuoted(hermesProvider)}`);

        const resolvedBaseUrl = resolveProviderBaseUrl(dashProvider, params.agentSettings?.customLlmBaseUrl);
        if (resolvedBaseUrl) {
          configLines.push(`  base_url: ${yamlQuoted(resolvedBaseUrl)}`);
        }

        const configContent = configLines.join('\n');
        injectScript += `echo "${b64(configContent)}" | base64 -d > "$profile_dir/config.yaml"\n`;
      }

      if (params.agentSettings?.subagentApiKey) {
         injectScript += `\ncat << 'EOF' >> "$profile_dir/config.yaml"\ndelegation:
  api_key: ${JSON.stringify(String(params.agentSettings.subagentApiKey).replace(/[\r\n\0]/g, ""))}
EOF\n`;
      }

      if (params.agentSettings?.systemPrompt !== undefined) {
        if (params.agentSettings.systemPrompt === "") {
          injectScript += `rm -f "$profile_dir/SOUL.md" || true\n`;
        } else {
          injectScript += `echo "${b64(params.agentSettings.systemPrompt)}" | base64 -d > "$profile_dir/SOUL.md"\n`;
        }
      }
      injectScript += `echo "${b64(honchoFileContent)}" | base64 -d > "$profile_dir/honcho.json"\n`;

      if (params.linkUserMd) {
        injectScript += `mkdir -p "$profile_dir/memories"\n`;
        injectScript += `rm -f "$profile_dir/memories/USER.md"\n`;
        injectScript += `ln -s "${hermesHome}/memories/USER.md" "$profile_dir/memories/USER.md"\n`;
        injectScript += `touch "$profile_dir/memories/MEMORY.md"\n`;
      } else {
        injectScript += `mkdir -p "$profile_dir/memories"\n`;
        injectScript += `touch "$profile_dir/memories/USER.md" "$profile_dir/memories/MEMORY.md"\n`;
      }

      const b64Inject = b64(injectScript);
      const injectRes = await sshExec(ip, `echo "${b64Inject}" | base64 -d | docker exec -i ${containerName} sh`, { timeoutMs: 30000, proxmoxHostConfig: guestTarget });
      if (!injectRes.ok) {
        log.warn("profile config injection warning", {
          source: LOG_SOURCE,
          failureType: "profile_config_injection_warn",
          instanceId,
          userId,
          profileName: params.name,
          redactedMessage: redactSensitiveCommandOutput(injectRes.stderr || "", 600),
        });
      }

      await this.startProfileGateway(instanceId, userId, safeName);
      
      return { ...profile, status: "running" };
    } catch (e) {
      const { error: rollbackError } = await supabaseAdmin!.from("profiles").delete().eq("id", profile.id);
      if (rollbackError) {
        const reason = e instanceof Error ? e.message : String(e);
        throw new Error(`Profile creation failed: ${reason}. Rollback failed to delete profile record.`, { cause: e });
      }
      throw e;
    }
  }

  static async deleteProfile(instanceId: string, userId: string, name: string) {
    const safeName = sanitizeDockerName(name);
    const { ip, guestTarget, instance } = await this.getGuestSshForInstance(instanceId, userId);
    const hermesHome = await this.getHermesHomeForInstance(instanceId, userId, instance);
    const containerName = this.buildContainerName(instanceId);
    const profileDir = this.buildProfileDir(hermesHome, safeName);
    
    const cleanupScript = `
${ProfileService.buildGatewayStopScript(containerName, profileDir, safeName, {
  removeProfileDir: true,
})} || true

docker exec ${containerName}-browser sh -c "rm -rf /workspace/profiles/${safeName}" || true
`;
    await sshExec(ip, cleanupScript, { proxmoxHostConfig: guestTarget }).catch(e => {
       log.warn("failed to erase profile from container disk (might be offline)", {
         source: LOG_SOURCE,
         failureType: "profile_disk_erase_failed",
         instanceId,
         userId,
         profileName: name,
       }, e);
    });
    
    const { error: deleteError } = await supabaseAdmin!
       .from("profiles")
       .delete()
       .eq("instance_id", instanceId)
       .eq("name", safeName);

    if (deleteError) {
      throw new Error("Failed to delete profile record");
    }

    await this.updateAgentCaddyRouting(instanceId, userId).catch((e) => {
      log.warn("failed to reload caddy after deleting profile", {
        source: LOG_SOURCE,
        failureType: "caddy_reload_after_delete_failed",
        instanceId,
        userId,
        profileName: name,
      }, e);
    });
  }

  private static async loadGatewayProfile(
    instanceId: string,
    userId: string,
    safeName: string
  ): Promise<{ id: string; gateway_port: number }> {
    const { data: profile, error } = await supabaseAdmin!
       .from("profiles")
       .select("id, gateway_port")
       .eq("instance_id", instanceId)
       .eq("user_id", userId)
       .eq("name", safeName)
       .maybeSingle<{ id: string; gateway_port: number | null }>();

    if (error) {
      throw new Error("Failed to resolve profile gateway");
    }
    if (!profile) {
      throw new ProfileNotFoundError();
    }
    if (!profile.gateway_port) {
      throw new Error("Profile has no allocated gateway port");
    }
    return { id: profile.id, gateway_port: profile.gateway_port };
  }

  static async startProfileGateway(instanceId: string, userId: string, name: string) {
    const safeName = sanitizeDockerName(name);
    const profile = await this.loadGatewayProfile(instanceId, userId, safeName);

    const { ip, guestTarget, instance } = await this.getGuestSshForInstance(instanceId, userId);
    const hermesHome = await this.getHermesHomeForInstance(instanceId, userId, instance);
    const containerName = this.buildContainerName(instanceId);
    const profileDir = this.buildProfileDir(hermesHome, safeName);

    const script = this.buildGatewayStartScript(
      containerName,
      hermesHome,
      profileDir,
      safeName,
      profile.gateway_port
    );
    const res = await sshExec(ip, script, { timeoutMs: 30000, proxmoxHostConfig: guestTarget });
    if (!res.ok) throw new Error(res.stderr || res.stdout);

    await this.updateAgentCaddyRouting(instanceId, userId);
    const { error: startStatusError } = await supabaseAdmin!
      .from("profiles")
      .update({ status: "running" })
      .eq("id", profile.id);
    if (startStatusError) {
      throw new Error("Failed to mark profile gateway as running");
    }
  }

  static async stopProfileGateway(instanceId: string, userId: string, name: string) {
    const safeName = sanitizeDockerName(name);
    await this.loadGatewayProfile(instanceId, userId, safeName);

    const { ip, guestTarget, instance } = await this.getGuestSshForInstance(instanceId, userId);
    const hermesHome = await this.getHermesHomeForInstance(instanceId, userId, instance);
    const containerName = this.buildContainerName(instanceId);
    const profileDir = this.buildProfileDir(hermesHome, safeName);

    const script = this.buildGatewayStopScript(containerName, profileDir, safeName, {
      removePidFile: true,
    });
    await sshExec(ip, script, { proxmoxHostConfig: guestTarget });
    
    const { error: stopStatusError } = await supabaseAdmin!
       .from("profiles")
       .update({ status: "stopped" })
       .eq("instance_id", instanceId)
       .eq("name", safeName);

    if (stopStatusError) {
      throw new Error("Failed to mark profile gateway as stopped");
    }
       
    await this.updateAgentCaddyRouting(instanceId, userId);
  }

  static async allocatePort(instanceId: string): Promise<number> {
     const { data: profiles } = await supabaseAdmin!
        .from("profiles")
        .select("gateway_port")
        .eq("instance_id", instanceId)
        .order("gateway_port", { ascending: true });

     const usedPorts = new Set(
       (profiles || [])
         .map((profile) => profile.gateway_port)
         .filter((port): port is number => typeof port === "number" && Number.isFinite(port))
     );

     return this.pickAvailablePort(usedPorts);
  }

  /**
   * Rebuilds and reloads the Caddy configuration on the host to reflect current profile routes.
   */
  static async updateAgentCaddyRouting(instanceId: string, userId: string) {
    const { ip, guestTarget } = await this.getGuestSshForInstance(instanceId, userId);
    const containerName = this.buildContainerName(instanceId);

    const { data: instance } = await supabaseAdmin!
       .from("hermes_instances")
       .select("subdomain, gateway_url, config, backend")
       .eq("id", instanceId)
       .eq("user_id", userId)
       .single();

    if (!instance) throw new Error("Instance not found");

    const backend = typeof instance.backend === "string" ? instance.backend : null;
    const runsLegacyCaddyStack = backend !== null && !isWebfreeBackend(backend);
    if (!runsLegacyCaddyStack) {
      log.info("skipped profile Caddy routing rebuild on webfree instance", {
        source: LOG_SOURCE,
        instanceId,
        userId,
        backend: backend ?? "<null>",
      });
      return;
    }

    const { data: profiles } = await supabaseAdmin!
       .from("profiles")
       .select("name, gateway_port")
       .eq("instance_id", instanceId)
       .not("gateway_port", "is", null);

    const profileRoutes = (profiles || []).map(p => ({ name: p.name, port: p.gateway_port! }));

    const a2aSettings = (instance.config as Record<string, unknown>)?.a2a as A2ASettings | undefined;

    let fqdn = "localhost";
    if (typeof instance.gateway_url === "string" && instance.gateway_url.trim()) {
      try {
        fqdn = new URL(instance.gateway_url).hostname;
      } catch {
      }
    }
    if (fqdn === "localhost") {
      const dnsDomain = process.env.NEXT_PUBLIC_DNS_DOMAIN_DEPLOY;
      if (dnsDomain && instance.subdomain) {
        fqdn = `${instance.subdomain}.${dnsDomain}`;
      }
    }

    if (fqdn === "localhost" || !CADDY_FQDN_ALLOWLIST.test(fqdn)) {
      throw new Error("Refusing to rebuild Caddy routing without a probeable public hostname");
    }

    const { buildAgentCaddyfile, agentPortsForBackend } = await import("@/lib/services/hetzner-instance-service");

    const ports = agentPortsForBackend(typeof instance.backend === "string" ? instance.backend : null);
    const newCaddyfile = buildAgentCaddyfile(fqdn, containerName, a2aSettings, profileRoutes, ports);

    const script = buildCaddyReloadWithHealthProbeScript({
      instanceId,
      caddyfile: newCaddyfile,
      probeFqdn: fqdn,
    });

    const res = await sshExec(ip, script, { proxmoxHostConfig: guestTarget });
    const caddyfileHash = createHash("sha256").update(newCaddyfile).digest("hex");
    const stdoutTail = redactSensitiveCommandOutput(res.stdout || "", 600);
    const stderrTail = redactSensitiveCommandOutput(res.stderr || "", 600);
    void reportOpsEvent({
      source: "profile-service.update-agent-caddy-routing",
      severity: res.ok ? "info" : "error",
      title: res.ok
        ? "Caddy routing reloaded"
        : "Caddy routing reload failed",
      message: res.ok
        ? `Caddyfile rewritten + reloaded for instance ${instanceId} (fqdn=${fqdn}, backend=${instance.backend ?? "<null>"})`
        : `Caddyfile reload failed for instance ${instanceId} — host script exited non-zero, see metadata for redacted stdout/stderr`,
      instanceId,
      userId,
      metadata: {
        fqdn,
        backend: instance.backend ?? null,
        caddyfileSha256: caddyfileHash,
        caddyfileBytes: newCaddyfile.length,
        agentPort: ports.agent,
        sidecarPort: ports.sidecar,
        profileRouteCount: profileRoutes.length,
        scriptOk: res.ok,
        stdoutTail,
        stderrTail,
      },
    });

    if (!res.ok) {
       log.error("failed to reload Caddy routing for profiles", new Error("caddy reload failed"), {
         source: LOG_SOURCE,
         failureType: "caddy_reload_failed",
         instanceId,
         userId,
         caddyfileSha256: caddyfileHash,
         redactedStderr: stderrTail,
         redactedStdout: stdoutTail,
       });
       throw new Error("Failed to reload routing layer");
    }
  }
}

function buildCaddyReloadWithHealthProbeScript(input: {
  instanceId: string;
  caddyfile: string;
  probeFqdn: string | null;
}): string {
  if (input.caddyfile.split("\n").some((line) => line === "CADDYEOF")) {
    throw new Error("Caddyfile contains the heredoc terminator line");
  }
  const probeFqdn = input.probeFqdn && CADDY_FQDN_ALLOWLIST.test(input.probeFqdn)
    ? input.probeFqdn
    : "";
  const probeBlock = probeFqdn
    ? `
# Health probe — give Caddy + the agent backend up to ~10s to settle,
# then verify the public site responds with anything that isn't a 5xx
# or a connection/TLS error. --resolve bypasses DNS so this works even
# when the agent's hostname isn't (yet) in public DNS — we only care
# about Caddy + the reverse_proxy backend, not name resolution. We
# accept any 2xx/3xx/4xx as healthy: 4xx ("/" not found, /api/health
# missing) still proves Caddy → backend round-tripped, which is the
# whole point of this probe.
HEALTH_FQDN='${probeFqdn}'
HEALTH_OK=0
HEALTH_STATUS=000
for attempt in 1 2 3 4 5; do
  HEALTH_STATUS=$(curl -k -s -o /dev/null -w '%{http_code}' --max-time 3 --resolve "\${HEALTH_FQDN}:443:127.0.0.1" "https://\${HEALTH_FQDN}/" 2>/dev/null || echo '000')
  if [ "$HEALTH_STATUS" != "000" ] && [ "$HEALTH_STATUS" -lt 500 ]; then
    HEALTH_OK=1
    break
  fi
  sleep 2
done

if [ "$HEALTH_OK" != "1" ]; then
  echo "HEALTH_PROBE_FAILED status=$HEALTH_STATUS"
  if [ -f "$INST_DIR/Caddyfile.before-reload" ]; then
    mv "$INST_DIR/Caddyfile.before-reload" "$INST_DIR/Caddyfile"
    docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || true
  else
    rm -f "$INST_DIR/Caddyfile"
  fi
  exit 1
fi
`
    : `
# Skipping health probe — no public fqdn to probe (localhost / dev).
`;

  return `
set -u
INST_DIR=/opt/hermes/instances/${input.instanceId}
mkdir -p "$INST_DIR"
cd "$INST_DIR"

# Snapshot the current Caddyfile so we can roll back if anything below
# fails. Using a deterministic name (no timestamp) so the rollback path
# is unambiguous; cleared on success at the bottom of the script.
if [ -f Caddyfile ]; then
  cp Caddyfile Caddyfile.before-reload
fi

cat > Caddyfile.new << 'CADDYEOF'
${input.caddyfile}
CADDYEOF
mv Caddyfile.new Caddyfile

cd /opt/hermes
if ! docker compose exec -T caddy caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
  echo "VALIDATE_FAILED"
  if [ -f "$INST_DIR/Caddyfile.before-reload" ]; then
    mv "$INST_DIR/Caddyfile.before-reload" "$INST_DIR/Caddyfile"
  else
    rm -f "$INST_DIR/Caddyfile"
  fi
  exit 1
fi

if ! docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
  echo "RELOAD_FAILED"
  if [ -f "$INST_DIR/Caddyfile.before-reload" ]; then
    mv "$INST_DIR/Caddyfile.before-reload" "$INST_DIR/Caddyfile"
    docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || true
  fi
  exit 1
fi
${probeBlock}
# Success — discard the rollback snapshot
rm -f "$INST_DIR/Caddyfile.before-reload"
echo "OK${probeFqdn ? " status=$HEALTH_STATUS" : ""}"
`;
}

export const __test__ = { buildCaddyReloadWithHealthProbeScript };
