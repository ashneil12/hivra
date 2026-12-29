import "server-only";

import { z } from "zod";
import {
  AUDIT_ACTOR_CLASSES,
  BREAK_GLASS_GRANTEE_TYPES,
  BREAK_GLASS_MAX_TTL_SECONDS,
  BREAK_GLASS_MIN_TTL_SECONDS,
  BREAK_GLASS_SCOPES,
  BREAK_GLASS_TOKEN_PATTERN,
  createBreakGlassGrantForOwner,
  listBreakGlassGrantsForOwner,
  readInstanceAttestationForOwner,
  readUnifiedAccessLogForOwner,
  revokeBreakGlassGrantForOwner,
} from "@/lib/security/encrypted-sandboxes";

const EncryptionPostureArgsSchema = z.object({
  targetType: z.enum(["computer", "sandbox"]),
  targetId: z.string().trim().min(1).max(120),
}).strict();

const ListAccessGrantsArgsSchema = z.object({
  targetType: z.enum(["computer", "sandbox"]),
  targetId: z.string().trim().min(1).max(120),
  limit: z.number().int().min(1).max(100).optional(),
}).strict();

const ReadAccessLogArgsSchema = z.object({
  targetType: z.enum(["computer", "sandbox"]),
  targetId: z.string().trim().min(1).max(120),
  verify: z.boolean().default(true),
  limit: z.number().int().min(1).max(1000).optional(),
  actorClass: z.enum(AUDIT_ACTOR_CLASSES).optional(),
}).strict();

const RevokeAccessGrantArgsSchema = z.object({
  grantId: z.string().uuid(),
  targetType: z.enum(["computer", "sandbox"]).optional(),
  targetId: z.string().trim().min(1).max(120).optional(),
}).strict();

const RequestAccessGrantArgsSchema = z.object({
  targetType: z.enum(["computer", "sandbox"]),
  targetId: z.string().trim().min(1).max(120),
  scopes: z.array(z.enum(BREAK_GLASS_SCOPES)).min(1).max(BREAK_GLASS_SCOPES.length),
  ttlSeconds: z
    .number()
    .int()
    .min(BREAK_GLASS_MIN_TTL_SECONDS)
    .max(BREAK_GLASS_MAX_TTL_SECONDS)
    .default(1800),
  granteeType: z.enum(BREAK_GLASS_GRANTEE_TYPES).default("hivra_support"),
  granteeLabel: z.string().trim().min(1).max(120),
  granteeActorId: z.string().trim().min(1).max(120).optional(),
  reason: z.string().trim().min(1).max(500),
}).strict();

export interface EncryptedAccessMcpResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

export interface EncryptedAccessMcpContext {
  userId: string;
  hubUrl: string;
  checkRateLimit?: (routeKey: string, limit: number, windowMs: number) => string | null;
  resolveInstanceId: (userId: string, identifier: string) => Promise<string>;
  toolResult: (data: unknown, isError?: boolean) => EncryptedAccessMcpResult;
}

export async function handleEncryptedAccessMcpTool(
  name: string,
  args: unknown,
  ctx: EncryptedAccessMcpContext,
): Promise<EncryptedAccessMcpResult | null> {
  switch (name) {
    case "hivra_get_encryption_posture": {
      const parsed = EncryptionPostureArgsSchema.safeParse(args);
      if (!parsed.success) {
        return ctx.toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
      }
      const instanceId = await ctx.resolveInstanceId(ctx.userId, parsed.data.targetId);
      const posture = await readInstanceAttestationForOwner({
        userId: ctx.userId,
        instanceId,
        expectedTargetType: parsed.data.targetType,
      });
      return ctx.toolResult(posture);
    }

    case "hivra_list_access_grants": {
      const parsed = ListAccessGrantsArgsSchema.safeParse(args);
      if (!parsed.success) {
        return ctx.toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
      }
      const instanceId = await ctx.resolveInstanceId(ctx.userId, parsed.data.targetId);
      const listed = await listBreakGlassGrantsForOwner({
        userId: ctx.userId,
        instanceId,
        expectedTargetType: parsed.data.targetType,
        limit: parsed.data.limit,
      });
      return ctx.toolResult(listed);
    }

    case "hivra_read_access_log": {
      const parsed = ReadAccessLogArgsSchema.safeParse(args);
      if (!parsed.success) {
        return ctx.toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
      }
      const instanceId = await ctx.resolveInstanceId(ctx.userId, parsed.data.targetId);
      const logResult = await readUnifiedAccessLogForOwner({
        userId: ctx.userId,
        instanceId,
        expectedTargetType: parsed.data.targetType,
        verify: parsed.data.verify,
        limit: parsed.data.limit,
        actorClass: parsed.data.actorClass ?? null,
      });
      return ctx.toolResult(logResult);
    }

    case "hivra_revoke_access_grant": {
      const limited = ctx.checkRateLimit?.("cli_access_grant_revoke", 30, 60_000);
      if (limited) return ctx.toolResult({ error: limited }, true);
      const parsed = RevokeAccessGrantArgsSchema.safeParse(args);
      if (!parsed.success) {
        return ctx.toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
      }
      const expectedInstanceId = parsed.data.targetId
        ? await ctx.resolveInstanceId(ctx.userId, parsed.data.targetId)
        : undefined;
      const revoked = await revokeBreakGlassGrantForOwner({
        userId: ctx.userId,
        grantId: parsed.data.grantId,
        ...(expectedInstanceId ? { expectedInstanceId } : {}),
        ...(parsed.data.targetType ? { expectedTargetType: parsed.data.targetType } : {}),
      });
      return ctx.toolResult(revoked);
    }

    case "hivra_request_access_grant": {
      const limited = ctx.checkRateLimit?.("cli_access_grant_request", 10, 60_000);
      if (limited) return ctx.toolResult({ error: limited }, true);
      const parsed = RequestAccessGrantArgsSchema.safeParse(args);
      if (!parsed.success) {
        return ctx.toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
      }
      const instanceId = await ctx.resolveInstanceId(ctx.userId, parsed.data.targetId);
      // Security invariant: MCP NEVER mints directly and NEVER receives raw hbg_ tokens.
      const created = await createBreakGlassGrantForOwner({
        userId: ctx.userId,
        instanceId,
        expectedTargetType: parsed.data.targetType,
        hubOrigin: ctx.hubUrl,
        authChannel: "mcp",
        sessionOrigin: "cli",
        body: {
          mode: "pending_approval",
          scopes: parsed.data.scopes,
          ttlSeconds: parsed.data.ttlSeconds,
          granteeType: parsed.data.granteeType,
          granteeLabel: parsed.data.granteeLabel,
          ...(parsed.data.granteeActorId ? { granteeActorId: parsed.data.granteeActorId } : {}),
          reason: parsed.data.reason,
        },
      });
      if (created.kind !== "pending_approval") {
        return ctx.toolResult(
          {
            error: "MCP temporary access requests must create a pending approval request.",
            code: "step_up_required",
          },
          true,
        );
      }
      const safePayload = {
        grantId: created.grant.grantId,
        status: created.grant.status,
        targetType: created.grant.targetType,
        targetId: created.grant.instanceId,
        approvalUrl: created.approvalUrl,
        expiresAt: created.approvalExpiresAt,
        requestedTtlSeconds: created.grant.requestedTtlSeconds,
        scopes: created.grant.scopes,
        grantee: created.grant.grantee,
        reason: created.grant.reason,
        message: created.message,
      };
      if (BREAK_GLASS_TOKEN_PATTERN.test(JSON.stringify(safePayload))) {
        return ctx.toolResult({ error: "Refused to return break-glass token material to MCP." }, true);
      }
      return ctx.toolResult(safePayload);
    }

    default:
      return null;
  }
}
