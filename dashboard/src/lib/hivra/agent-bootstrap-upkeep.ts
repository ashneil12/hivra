import "server-only";

import { trimTrailingSlashes } from "@/lib/string-utils";
import { getAccountMemory } from "@/lib/account-memory";
import {
  brainLinkRuntimeForType,
  isSharedMemoryCompatibleType,
} from "@/lib/agent-network/brain-compatibility";
import {
  getOrgBrainConfig,
  issueBrainNonce,
  recordBrainEnrollment,
} from "@/lib/agent-network/brain-store";
import { beginJoin } from "@/lib/agent-network/store";
import { decryptApiKey } from "@/lib/crypto";
import { seedAgentBox } from "@/lib/hivra/agent-bootstrap";
import { logHivraAgentEvent } from "@/lib/hivra/agent-events";
import { type HivraAgentExecutionContext } from "@/lib/hivra/agent-execution-context";
import { buildBoxLlmPayload, readStoredLlmConfig, type BoxLlmPayload } from "@/lib/hivra/agent-llm";
import { bankrSkillsDirForType, seedBankrSkillsOntoBox } from "@/lib/hivra/bankr-skills-seed";
import { seedBrainLinkOntoBox } from "@/lib/hivra/brain-link-seed";
import { installCuratedSkillsOnBox } from "@/lib/hivra/skill-install";
import { coerceSkillIds } from "@/lib/hivra/template-skills";
import { isAgentAwake } from "@/lib/hivra/agent-sleep-store";
import { log } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";

const MAX_IN_FLIGHT_POST_READY_SEEDS = 500;
const inFlightPostReadySeeds = new Map<string, Promise<boolean>>();

export function resetInFlightPostReadySeedsForTests(): void {
  inFlightPostReadySeeds.clear();
}

export async function maybeSeedBootstrap(
  agent: Record<string, unknown>,
  userId: string,
  authority: HivraAgentExecutionContext,
): Promise<boolean> {
  if (!supabaseAdmin) return false;
  if (agent.status !== "running" || agent.bootstrapped_at || !agent.ip) return false;
  let llm: BoxLlmPayload | null = null;
  const llmConfig = readStoredLlmConfig(agent.llm_config);
  if (llmConfig && typeof agent.llm_api_key_encrypted === "string" && agent.llm_api_key_encrypted) {
    try {
      llm = buildBoxLlmPayload(llmConfig, decryptApiKey(agent.llm_api_key_encrypted));
    } catch (e) {
      log.warn("hivra bootstrap could not decrypt llm key; seeding without llm config", {
        source: "hivra/agents/[id]",
        failureType: "hivra_agent_llm_key_decrypt_failed",
        userId,
        agentId: String(agent.id),
        errorMessage: e instanceof Error ? e.message : String(e),
      });
    }
  }

  let sharedMemoryLinkEnabled = false;
  let sharedMemoryOrgId: string | null = null;
  let sharedMemoryIdentityId: string | null = null;
  const agentType = (agent.type as string | null) ?? null;
  const brainRuntime = brainLinkRuntimeForType(agentType);
  const checkSharedMemory = Boolean(supabaseAdmin && isSharedMemoryCompatibleType(agentType));
  const [sharedMemory, personalOrgRes, mappingRes] = await Promise.all([
    getAccountMemory(userId),
    checkSharedMemory
      ? Promise.resolve(
          supabaseAdmin
            .from("hivra_orgs")
            .select("id")
            .eq("kind", "personal")
            .eq("personal_owner_user_id", userId)
            .maybeSingle(),
        ).catch(() => ({ data: null }))
      : Promise.resolve({ data: null }),
    checkSharedMemory
      ? Promise.resolve(
          supabaseAdmin
            .from("hivra_canonical_source_mappings")
            .select("agent_identity_id")
            .eq("user_id", userId)
            .eq("source_kind", "hivra")
            .eq("source_id", String(agent.id))
            .maybeSingle(),
        ).catch(() => ({ data: null }))
      : Promise.resolve({ data: null }),
  ]);
  if (checkSharedMemory && personalOrgRes?.data?.id) {
    try {
      const orgId = String(personalOrgRes.data.id);
      const identityId = mappingRes?.data?.agent_identity_id
        ? String(mappingRes.data.agent_identity_id)
        : null;
      const [brainConfig, enrollmentRes] = await Promise.all([
        getOrgBrainConfig(supabaseAdmin, orgId),
        identityId
          ? supabaseAdmin
              .from("hivra_brain_enrollments")
              .select("opted_out, status")
              .eq("agent_identity_id", identityId)
              .eq("org_id", orgId)
              .maybeSingle()
          : Promise.resolve({ data: null }),
      ]);
      if (
        brainConfig?.sharedMemoryOptedInAt &&
        !brainConfig.sharedMemoryOptedOutAt &&
        brainConfig.autoJoinPersonalDefault
      ) {
        const enrollment = enrollmentRes?.data;
        const optedOutOrRevoked =
          enrollment?.opted_out === true ||
          enrollment?.status === "opted_out" ||
          enrollment?.status === "revoked";
        if (!optedOutOrRevoked) {
          sharedMemoryLinkEnabled = true;
          sharedMemoryOrgId = orgId;
          sharedMemoryIdentityId = identityId;
        }
      }
    } catch (err) {
      log.warn("shared memory helper failed during agent bootstrap", {
        source: "hivra/agent-bootstrap-upkeep",
        userId,
        agentId: String(agent.id),
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const res = await seedAgentBox(
    {
      id: String(agent.id),
      name: (agent.name as string | null) ?? null,
      type: agentType,
      ip: (agent.ip as string | null) ?? null,
      vmid: (agent.vmid as number | null) ?? null,
      goal: (agent.goal as string | null) ?? null,
      context: (agent.context as string | null) ?? null,
      personality: (agent.personality as string | null) ?? null,
      emoji: (agent.emoji as string | null) ?? null,
      soulPromptId: (agent.soul_prompt_id as string | null) ?? null,
      llm,
      sharedMemory,
      ...(sharedMemoryLinkEnabled ? { sharedMemoryLinkEnabled: true } : {}),
    },
    authority,
  );
  if (!res.ok) return false;

  if (sharedMemoryLinkEnabled && brainRuntime && sharedMemoryOrgId && sharedMemoryIdentityId) {
    try {
      const principalId = await beginJoin(supabaseAdmin, {
        orgId: sharedMemoryOrgId,
        agentIdentityId: sharedMemoryIdentityId,
        ownerUserId: userId,
        actorUserId: userId,
      });
      const { nonce } = await issueBrainNonce(supabaseAdmin, {
        orgId: sharedMemoryOrgId,
        principalId,
        purpose: "join",
        ttlSeconds: 900,
      });
      const gatewayUrl = trimTrailingSlashes(
        process.env.NEXT_PUBLIC_APP_URL?.trim() || "https://hivra.cloud",
      );
      const linkRes = await seedBrainLinkOntoBox(
        {
          ip: (agent.ip as string | null) ?? null,
          vmid: (agent.vmid as number | null) ?? null,
        },
        {
          runtime: brainRuntime,
          gatewayUrl,
          orgId: sharedMemoryOrgId,
          principalId,
          joinNonce: nonce,
        },
        authority,
      );
      if (linkRes.ok) {
        await recordBrainEnrollment(supabaseAdmin, {
          agentIdentityId: sharedMemoryIdentityId,
          orgId: sharedMemoryOrgId,
          userId,
          principalId,
          optedOut: false,
          status: "enrolled",
          linkSeeded: true,
        });
        log.info("hivra shared memory link seeded on box", {
          source: "hivra/agents/[id]",
          userId,
          agentId: agent.id as string,
          agentType: agentType ?? null,
          runtime: brainRuntime,
        });
      } else {
        log.warn("hivra shared memory link seed failed", {
          source: "hivra/agent-bootstrap-upkeep",
          failureType: "brain_link_seed_failed",
          userId,
          agentId: String(agent.id),
          agentType: agentType ?? null,
          runtime: brainRuntime,
          errorMessage: linkRes.error,
        });
      }
    } catch (err) {
      log.warn("shared memory helper failed during agent bootstrap", {
        source: "hivra/agent-bootstrap-upkeep",
        userId,
        agentId: String(agent.id),
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const { error: bootStampErr } = await supabaseAdmin
    .from("hivra_agents")
    .update({ bootstrapped_at: new Date().toISOString() })
    .eq("id", agent.id as string);
  if (bootStampErr) {
    log.warn("failed to persist bootstrapped_at timestamp", { source: "hivra/agent-bootstrap-upkeep", userId, agentId: String(agent.id), code: bootStampErr.code });
    return false;
  }
  await logHivraAgentEvent({ userId, event: "bootstrapped", agentId: agent.id as string, agentType: agent.type as string });
  return true;
}

export async function maybeSeedBankrSkills(
  agent: Record<string, unknown>,
  userId: string,
  authority: HivraAgentExecutionContext,
): Promise<boolean> {
  if (!supabaseAdmin) return false;
  if (agent.status !== "running" || agent.bankr_skills_seeded_at || !agent.ip) return false;
  if (!bankrSkillsDirForType(agent.type as string | null)) return false;
  const res = await seedBankrSkillsOntoBox(
    {
      id: String(agent.id),
      type: (agent.type as string | null) ?? null,
      ip: (agent.ip as string | null) ?? null,
      vmid: (agent.vmid as number | null) ?? null,
    },
    authority,
  );
  if (!res.ok) return false;
  const { error: bankrStampErr } = await supabaseAdmin
    .from("hivra_agents")
    .update({ bankr_skills_seeded_at: new Date().toISOString() })
    .eq("id", agent.id as string);
  if (bankrStampErr) {
    log.warn("failed to persist bankr_skills_seeded_at timestamp", { source: "hivra/agent-bootstrap-upkeep", userId, agentId: String(agent.id), code: bankrStampErr.code });
    return false;
  }
  await logHivraAgentEvent({
    userId,
    event: "bankr_skills_seeded",
    agentId: agent.id as string,
    agentType: agent.type as string,
    detail: { count: res.count },
  });
  return true;
}

export async function maybeSeedTemplateSkills(
  agent: Record<string, unknown>,
  userId: string,
  authority: HivraAgentExecutionContext,
): Promise<boolean> {
  if (!supabaseAdmin) return false;
  if (agent.status !== "running" || agent.template_skills_seeded_at || !agent.ip) return false;
  if (!bankrSkillsDirForType(agent.type as string | null)) return false;
  const skillIds = coerceSkillIds(agent.template_skills);
  if (skillIds.length === 0) return false;
  const res = await installCuratedSkillsOnBox(
    {
      id: String(agent.id),
      type: (agent.type as string | null) ?? null,
      ip: (agent.ip as string | null) ?? null,
      vmid: (agent.vmid as number | null) ?? null,
    },
    skillIds,
    authority,
  );
  if (!res.ok) return false;
  const { error: tmplStampErr } = await supabaseAdmin
    .from("hivra_agents")
    .update({ template_skills_seeded_at: new Date().toISOString() })
    .eq("id", agent.id as string);
  if (tmplStampErr) {
    log.warn("failed to persist template_skills_seeded_at timestamp", { source: "hivra/agent-bootstrap-upkeep", userId, agentId: String(agent.id), code: tmplStampErr.code });
    return false;
  }
  await logHivraAgentEvent({
    userId,
    event: "template_skills_seeded",
    agentId: agent.id as string,
    agentType: agent.type as string,
    detail: { count: res.installed.length, installed: res.installed, skipped: res.skipped },
  });
  return true;
}

export function agentPostReadySeedNeeds(agent: Record<string, unknown>): {
  needsBootstrap: boolean;
  needsBankrSkills: boolean;
  needsTemplateSkills: boolean;
} {
  const awake = isAgentAwake(agent);
  const runningWithIp = awake && agent.status === "running" && Boolean(agent.ip);
  const supportsBoxSkills = Boolean(bankrSkillsDirForType(agent.type as string | null));
  return {
    needsBootstrap: runningWithIp && agent.type !== "linux-desktop" && !agent.bootstrapped_at,
    needsBankrSkills: runningWithIp && !agent.bankr_skills_seeded_at && supportsBoxSkills,
    needsTemplateSkills:
      runningWithIp &&
      !agent.template_skills_seeded_at &&
      supportsBoxSkills &&
      coerceSkillIds(agent.template_skills).length > 0,
  };
}

/**
 * Single-flight post-ready bootstrap & skills seeder shared between the
 * host-pushed `ready` callback and `GET /api/hivra/agents/[id]`.
 *
 * Identity bootstrap runs in parallel with skills seeding (different files),
 * while Bankr skills strictly precede template skills (same skills directory).
 * Deduplicating concurrent runs per `(userId, agentId)` lets the `ready`
 * callback start seeding immediately without duplicating SSH work if a browser
 * poll lands mid-flight.
 */
export async function runAgentPostReadySeedsOnce(
  agent: Record<string, unknown>,
  userId: string,
  context: HivraAgentExecutionContext,
): Promise<boolean> {
  const { needsBootstrap, needsBankrSkills, needsTemplateSkills } = agentPostReadySeedNeeds(agent);
  if (!needsBootstrap && !needsBankrSkills && !needsTemplateSkills) return false;
  const seedKey = `${userId}:${String(agent.id)}`;
  const existing = inFlightPostReadySeeds.get(seedKey);
  if (existing) return existing;

  const task = (async (): Promise<boolean> => {
    const seeds = await Promise.allSettled([
      needsBootstrap ? maybeSeedBootstrap(agent, userId, context) : false,
      (async () => {
        const bankrStamped = needsBankrSkills && await maybeSeedBankrSkills(agent, userId, context);
        const templateStamped = needsTemplateSkills && await maybeSeedTemplateSkills(agent, userId, context);
        return bankrStamped || templateStamped;
      })(),
    ]);
    const seedFailure = seeds.find((seed): seed is PromiseRejectedResult => seed.status === "rejected");
    if (seedFailure) throw seedFailure.reason;
    return seeds.some((seed) => seed.status === "fulfilled" && seed.value);
  })().finally(() => {
    if (inFlightPostReadySeeds.get(seedKey) === task) {
      inFlightPostReadySeeds.delete(seedKey);
    }
  });

  if (inFlightPostReadySeeds.size >= MAX_IN_FLIGHT_POST_READY_SEEDS) {
    const oldestKey = inFlightPostReadySeeds.keys().next().value;
    if (oldestKey !== undefined) inFlightPostReadySeeds.delete(oldestKey);
  }
  inFlightPostReadySeeds.set(seedKey, task);
  return task;
}

export async function runAgentBootstrapUpkeep(
  agent: Record<string, unknown>,
  userId: string,
  getExecCtx: () => Promise<HivraAgentExecutionContext>,
): Promise<boolean> {
  if (agent.status !== "running" || !agent.ip) return false;
  const needsBootstrap = !agent.bootstrapped_at && agent.type !== "linux-desktop";
  const needsSkills = !agent.bankr_skills_seeded_at;
  const needsTemplateSkills = !agent.template_skills_seeded_at && coerceSkillIds(agent.template_skills).length > 0;
  if (!needsBootstrap && !needsSkills && !needsTemplateSkills) return false;

  const execCtx = await getExecCtx();
  const results = await Promise.all([
    needsBootstrap ? maybeSeedBootstrap(agent, userId, execCtx) : false,
    needsSkills ? maybeSeedBankrSkills(agent, userId, execCtx) : false,
    needsTemplateSkills ? maybeSeedTemplateSkills(agent, userId, execCtx) : false,
  ]);
  return results.some(Boolean);
}
