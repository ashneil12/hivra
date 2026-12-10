import {
  type InfrastructureProvider,
  type ManagesServers,
  type ProviderPowerAction,
  type ProviderServer,
  type ProviderSnapshot,
  type ProviderVerificationResult,
  type RunsGuestCommands,
} from "./provider-contract";
import {
  fingerprintProviderCredential,
  ProviderError,
  ProviderHttpClient,
  stripTrailingSlashesLinear,
} from "./provider-http-client";

export const PROXMOX_REQUIRED_PRIVILEGES = [
  "VM.Audit",
  "VM.PowerMgmt",
  "VM.Config.CPU",
  "VM.Config.Memory",
  "VM.Config.Disk",
  "VM.Snapshot",
  "VM.Clone",
  "VM.Allocate",
  "Datastore.AllocateSpace",
] as const;

export interface ParsedProxmoxApiToken {
  tokenId: string;
  secret: string;
  fingerprint: string;
}

const TOKEN_ID_PATTERN = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+![A-Za-z0-9._-]+$/;

export function parseProxmoxApiToken(raw: string): ParsedProxmoxApiToken {
  const trimmed = String(raw || "").trim();
  const eq = trimmed.indexOf("=");
  if (eq <= 0) {
    throw new ProviderError({
      provider: "Proxmox",
      code: "unauthorized",
      message: "Proxmox API token must be formatted as user@realm!tokenid=secret.",
    });
  }
  const tokenId = trimmed.slice(0, eq).trim();
  const secret = trimmed.slice(eq + 1).trim();
  if (!TOKEN_ID_PATTERN.test(tokenId) || secret.length < 8) {
    throw new ProviderError({
      provider: "Proxmox",
      code: "unauthorized",
      message: "Invalid Proxmox API token format. Expected user@realm!tokenid=secret.",
    });
  }
  return {
    tokenId,
    secret,
    fingerprint: fingerprintProviderCredential("proxmox", `${tokenId}=${secret}`),
  };
}

export interface ProxmoxApiClientOptions {
  baseUrl: string;
  apiToken: string;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

interface PveEnvelope<T> {
  data: T;
}

export class ProxmoxApiClient implements InfrastructureProvider, ManagesServers, RunsGuestCommands {
  readonly key = "proxmox";
  readonly name = "Proxmox VE";
  readonly tokenFingerprint: string;

  private readonly http: ProviderHttpClient;
  private readonly sleepImpl: (ms: number) => Promise<void>;

  constructor(options: ProxmoxApiClientOptions) {
    const parsedToken = parseProxmoxApiToken(options.apiToken);
    this.tokenFingerprint = parsedToken.fingerprint;
    const cleanRoot = stripTrailingSlashesLinear(options.baseUrl.trim());
    const apiBase = cleanRoot.endsWith("/api2/json") ? cleanRoot : `${cleanRoot}/api2/json`;
    this.sleepImpl = options.sleepImpl ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.http = new ProviderHttpClient({
      provider: "Proxmox",
      baseUrl: apiBase,
      headers: {
        Authorization: `PVEAPIToken=${parsedToken.tokenId}=${parsedToken.secret}`,
      },
      fetchImpl: options.fetchImpl,
      sleepImpl: this.sleepImpl,
    });
  }

  async verify(): Promise<ProviderVerificationResult> {
    const versionRes = await this.http.request<PveEnvelope<{ version?: string; release?: string }>>(
      "GET",
      "/version",
    );
    const permsRes = await this.http.request<PveEnvelope<Record<string, Record<string, number>>>>(
      "GET",
      "/access/permissions",
    );
    const effectivePerms: Record<string, number> = {};
    for (const scope of ["/", "/vms", "/nodes", "/storage"]) {
      const bucket = permsRes.data?.[scope];
      if (!bucket) continue;
      for (const [priv, granted] of Object.entries(bucket)) {
        if (granted === 1) effectivePerms[priv] = 1;
      }
    }
    const missing = PROXMOX_REQUIRED_PRIVILEGES.filter((priv) => effectivePerms[priv] !== 1);
    const version = versionRes.data?.version || versionRes.data?.release || null;
    return {
      ok: missing.length === 0,
      version,
      missingPrivileges: missing,
      summary:
        missing.length === 0
          ? `Connected to Proxmox VE${version ? ` ${version}` : ""} with all required VM privileges.`
          : `Connected to Proxmox VE, but missing token privileges: ${missing.join(", ")}.`,
    };
  }

  async listServers(): Promise<ProviderServer[]> {
    const res = await this.http.request<
      PveEnvelope<
        Array<{
          vmid: number;
          name?: string;
          status?: string;
          node?: string;
          maxcpu?: number;
          maxmem?: number;
          type?: string;
        }>
      >
    >("GET", "/cluster/resources?type=vm");

    return (res.data ?? [])
      .filter((item) => item.type === "qemu")
      .map((vm) => ({
        id: String(vm.vmid),
        name: vm.name || `vm-${vm.vmid}`,
        status: vm.status || "unknown",
        node: vm.node,
        cpus: vm.maxcpu,
        memoryMb: typeof vm.maxmem === "number" ? Math.round(vm.maxmem / 1048576) : undefined,
      }));
  }

  private async resolveNodeForVm(vmid: string): Promise<string> {
    const servers = await this.listServers();
    const found = servers.find((s) => s.id === String(vmid));
    if (!found?.node) {
      throw new ProviderError({
        provider: "Proxmox",
        code: "not_found",
        status: 404,
        message: `QEMU VM ${vmid} was not found on this Proxmox cluster.`,
      });
    }
    return found.node;
  }

  async powerAction(serverId: string, action: ProviderPowerAction): Promise<{ taskId: string | null }> {
    const node = await this.resolveNodeForVm(serverId);
    const res = await this.http.request<PveEnvelope<string>>(
      "POST",
      `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(serverId)}/status/${action}`,
    );
    return { taskId: typeof res.data === "string" ? res.data : null };
  }

  async listSnapshots(serverId: string): Promise<ProviderSnapshot[]> {
    const node = await this.resolveNodeForVm(serverId);
    const res = await this.http.request<
      PveEnvelope<Array<{ name: string; snaptime?: number; description?: string }>>
    >("GET", `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(serverId)}/snapshot`);
    return (res.data ?? [])
      .filter((s) => s.name !== "current")
      .map((s) => ({
        id: `${serverId}-${s.name}`,
        name: s.name,
        createdAt: (() => {
          if (typeof s.snaptime !== "number" || !Number.isFinite(s.snaptime)) return null;
          const d = new Date(s.snaptime * 1000);
          return Number.isFinite(d.getTime()) ? d.toISOString() : null;
        })(),
        description: s.description ?? null,
      }));
  }

  async createSnapshot(serverId: string, name: string): Promise<{ taskId: string | null }> {
    const node = await this.resolveNodeForVm(serverId);
    const res = await this.http.request<PveEnvelope<string>>(
      "POST",
      `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(serverId)}/snapshot`,
      { snapname: name },
    );
    return { taskId: typeof res.data === "string" ? res.data : null };
  }

  async deleteSnapshot(serverId: string, snapshotName: string): Promise<{ taskId: string | null }> {
    const node = await this.resolveNodeForVm(serverId);
    const res = await this.http.request<PveEnvelope<string>>(
      "DELETE",
      `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(serverId)}/snapshot/${encodeURIComponent(snapshotName)}`,
    );
    return { taskId: typeof res.data === "string" ? res.data : null };
  }

  async execGuestCommand(
    serverId: string,
    command: string[],
    options: { timeoutMs?: number } = {},
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    if (command.length === 0) {
      throw new ProviderError({
        provider: "Proxmox",
        code: "request_failed",
        message: "Guest command array must not be empty.",
      });
    }
    const node = await this.resolveNodeForVm(serverId);
    const execRes = await this.http.request<PveEnvelope<{ pid: number }>>(
      "POST",
      `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(serverId)}/agent/exec`,
      { command },
    );
    const pid = execRes.data?.pid;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
      throw new ProviderError({
        provider: "Proxmox",
        code: "invalid_response",
        message: "Proxmox QEMU Guest Agent did not return a process PID.",
      });
    }

    const timeoutMs =
      typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : 30_000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const statusRes = await this.http.request<
        PveEnvelope<{
          exited: number;
          exitcode?: number;
          signal?: number;
          "out-data"?: string;
          "err-data"?: string;
        }>
      >(
        "GET",
        `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(serverId)}/agent/exec-status?pid=${pid}`,
      );
      if (statusRes.data?.exited === 1) {
        return {
          exitCode: statusRes.data.exitcode ?? (typeof statusRes.data.signal === "number" ? 128 + statusRes.data.signal : 0),
          stdout: statusRes.data["out-data"] ?? "",
          stderr: statusRes.data["err-data"] ?? "",
        };
      }
      await this.sleepImpl(250);
    }

    throw new ProviderError({
      provider: "Proxmox",
      code: "unavailable",
      message: `QEMU Guest Agent command timed out on VM ${serverId}.`,
    });
  }
}
