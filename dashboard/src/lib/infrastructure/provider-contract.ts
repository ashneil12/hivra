export type ProviderPowerAction = "start" | "stop" | "shutdown" | "reboot";

export interface ProviderServer {
  id: string;
  name: string;
  status: string;
  node?: string;
  cpus?: number;
  memoryMb?: number;
}

export interface ProviderSnapshot {
  id: string;
  name: string;
  createdAt?: string | null;
  description?: string | null;
}

export interface ProviderVerificationResult {
  ok: boolean;
  summary: string;
  version?: string | null;
  missingPrivileges?: string[];
}

export interface ProviderDependent {
  kind: "computer" | "target" | "backup";
  id: string;
  name: string;
}

export interface ProviderDisconnectPlan {
  dependents: ProviderDependent[];
  warning: string | null;
}

export interface InfrastructureProvider {
  readonly key: string;
  readonly name: string;
  verify(): Promise<ProviderVerificationResult>;
  listDependents?(): Promise<ProviderDisconnectPlan>;
}

export interface ManagesServers {
  listServers(): Promise<ProviderServer[]>;
  powerAction(serverId: string, action: ProviderPowerAction): Promise<{ taskId: string | null }>;
  listSnapshots(serverId: string): Promise<ProviderSnapshot[]>;
  createSnapshot(serverId: string, name: string): Promise<{ taskId: string | null }>;
  deleteSnapshot(serverId: string, snapshotName: string): Promise<{ taskId: string | null }>;
}

export interface RunsGuestCommands {
  execGuestCommand(
    serverId: string,
    command: string[],
    options?: { timeoutMs?: number },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export interface StoresBackups {
  probeBucket(): Promise<{ ok: boolean; detail: string }>;
}
