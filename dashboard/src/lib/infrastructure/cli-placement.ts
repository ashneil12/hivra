import "server-only";

import type { AgentDeploymentDestination } from "@/lib/hivra/agent-placement";
import {
  getInfrastructureConnectionAuthority,
  listInfrastructureDeploymentTargets,
} from "@/lib/infrastructure/connection-store";

export async function resolveCliDeploymentDestination(
  userId: string,
  targetId?: string,
): Promise<
  | { ok: true; deployment: AgentDeploymentDestination }
  | { ok: false; status: number; error: string }
> {
  if (!targetId) {
    return { ok: true, deployment: { mode: "hivra-managed" } };
  }

  const targets = await listInfrastructureDeploymentTargets(userId);
  const target = targets.find((t) => t.id === targetId);
  if (!target) {
    return {
      ok: false,
      status: 404,
      error: "Deployment target not found for this account.",
    };
  }

  const authority = await getInfrastructureConnectionAuthority(userId, target.connectionId);
  if (!Number.isInteger(authority.revision) || authority.revision <= 0) {
    return {
      ok: false,
      status: 409,
      error: "Deployment target connection revision is unavailable.",
    };
  }

  return {
    ok: true,
    deployment: {
      mode: "self-managed",
      connectionId: target.connectionId,
      targetId: target.id,
      expectedConnectionRevision: authority.revision,
    },
  };
}
