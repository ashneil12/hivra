import "server-only";

export interface PreRowLaunchSetupTasks<TProxyKey, TPoolId, TSlotPlan> {
  mintManagedProxyKey: (() => Promise<TProxyKey>) | null;
  revokeManagedProxyKey: ((key: TProxyKey) => Promise<void>) | null;
  resolvePoolId: () => Promise<TPoolId>;
  resolveSlotPlan: () => Promise<TSlotPlan>;
}

export interface PreRowLaunchSetupResult<TProxyKey, TPoolId, TSlotPlan> {
  proxyKey: TProxyKey | null;
  poolId: TPoolId;
  slotPlan: TSlotPlan;
}

/**
 * Overlap independent pre-row launch setup calls (managed proxy key minting,
 * pool resolution, and plan slot lookup). If a sibling fails after a managed
 * proxy key was minted, revoke that key before rethrowing so no key leaks.
 */
export async function overlapPreRowLaunchSetup<TProxyKey, TPoolId, TSlotPlan>(
  tasks: PreRowLaunchSetupTasks<TProxyKey, TPoolId, TSlotPlan>,
): Promise<PreRowLaunchSetupResult<TProxyKey, TPoolId, TSlotPlan>> {
  const [proxyKeyResult, poolIdResult, slotPlanResult] = await Promise.allSettled([
    tasks.mintManagedProxyKey ? tasks.mintManagedProxyKey() : Promise.resolve(null),
    tasks.resolvePoolId(),
    tasks.resolveSlotPlan(),
  ]);

  if (proxyKeyResult.status === "rejected") {
    throw proxyKeyResult.reason;
  }

  const proxyKey = proxyKeyResult.value;
  if (poolIdResult.status === "rejected") {
    if (proxyKey !== null && tasks.revokeManagedProxyKey) {
      await tasks.revokeManagedProxyKey(proxyKey).catch(() => undefined);
    }
    throw poolIdResult.reason;
  }
  if (slotPlanResult.status === "rejected") {
    if (proxyKey !== null && tasks.revokeManagedProxyKey) {
      await tasks.revokeManagedProxyKey(proxyKey).catch(() => undefined);
    }
    throw slotPlanResult.reason;
  }

  return {
    proxyKey,
    poolId: poolIdResult.value,
    slotPlan: slotPlanResult.value,
  };
}

export interface PostRowLaunchPrepTasks<TTunnel, TVmidLedger, TMemoryOvercommit> {
  /** Journaled Cloudflare named-tunnel provisioning, or null when unconfigured. */
  provisionTunnel: (() => Promise<TTunnel>) | null;
  /** Cross-plane Proxmox VMID reference ledger lookup. */
  buildVmidLedger: () => Promise<TVmidLedger>;
  /** Optional Canary memory overcommit policy read. */
  readMemoryOvercommit: () => Promise<TMemoryOvercommit>;
  /** Optional launch-operation bind + 202 accept (must settle before allocation or error return). */
  bindLaunchOperation?: (() => Promise<void>) | null;
  /** Best-effort post-row side effects (audit event, card-trial sleep, telemetry flush). */
  postRowSideEffects?: ReadonlyArray<() => Promise<unknown>>;
  /** Cleanup hook called if tunnel provisioning succeeded while a sibling required branch failed. */
  cleanupTunnelOnSiblingFailure?: ((tunnel: TTunnel) => Promise<void>) | null;
}

export type PostRowLaunchPrepResult<TTunnel, TVmidLedger, TMemoryOvercommit> =
  | {
      ok: true;
      tunnel: TTunnel | null;
      vmidLedger: TVmidLedger;
      memoryOvercommit: TMemoryOvercommit;
    }
  | {
      ok: false;
      failedBranch: "tunnel" | "vmid_ledger" | "memory_overcommit" | "launch_operation_bind";
      error: unknown;
      createdTunnel: TTunnel | null;
      siblingTunnelCleanupOk: boolean;
    };

/**
 * Overlap independent post-row / pre-allocation preparation steps so Cloudflare
 * route setup, VMID ledger reads, Canary overcommit lookup, launch-operation
 * binding, and best-effort lifecycle/telemetry side effects run concurrently
 * instead of serially.
 *
 * All started branches are awaited via Promise.allSettled before returning on
 * success or failure so no late write can race cancellation or error cleanup.
 */
export async function overlapPostRowLaunchPreparation<TTunnel, TVmidLedger, TMemoryOvercommit>(
  tasks: PostRowLaunchPrepTasks<TTunnel, TVmidLedger, TMemoryOvercommit>,
): Promise<PostRowLaunchPrepResult<TTunnel, TVmidLedger, TMemoryOvercommit>> {
  const sideEffects = tasks.postRowSideEffects ?? [];
  const [tunnelResult, vmidLedgerResult, memoryOvercommitResult, bindResult] = await Promise.allSettled([
    tasks.provisionTunnel ? tasks.provisionTunnel() : Promise.resolve(null),
    tasks.buildVmidLedger(),
    tasks.readMemoryOvercommit(),
    tasks.bindLaunchOperation ? tasks.bindLaunchOperation() : Promise.resolve(undefined),
    ...sideEffects.map((effect) => effect()),
  ]);

  if (tunnelResult.status === "rejected") {
    return {
      ok: false,
      failedBranch: "tunnel",
      error: tunnelResult.reason,
      createdTunnel: null,
      siblingTunnelCleanupOk: true,
    };
  }

  const createdTunnel = tunnelResult.value;
  const failSibling = async (
    failedBranch: "launch_operation_bind" | "vmid_ledger" | "memory_overcommit",
    error: unknown,
  ): Promise<PostRowLaunchPrepResult<TTunnel, TVmidLedger, TMemoryOvercommit>> => {
    let siblingTunnelCleanupOk = true;
    if (createdTunnel !== null && tasks.cleanupTunnelOnSiblingFailure) {
      try {
        await tasks.cleanupTunnelOnSiblingFailure(createdTunnel);
      } catch {
        siblingTunnelCleanupOk = false;
      }
    }
    return {
      ok: false,
      failedBranch,
      error,
      createdTunnel,
      siblingTunnelCleanupOk,
    };
  };

  if (bindResult.status === "rejected") {
    return failSibling("launch_operation_bind", bindResult.reason);
  }
  if (vmidLedgerResult.status === "rejected") {
    return failSibling("vmid_ledger", vmidLedgerResult.reason);
  }
  if (memoryOvercommitResult.status === "rejected") {
    return failSibling("memory_overcommit", memoryOvercommitResult.reason);
  }

  return {
    ok: true,
    tunnel: createdTunnel,
    vmidLedger: vmidLedgerResult.value,
    memoryOvercommit: memoryOvercommitResult.value,
  };
}
