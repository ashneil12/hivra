import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export type AuditVia = "web" | "mcp" | "cli" | "chat" | "workflow" | "system";

export interface AuditContextValue {
  via: AuditVia;
  requestId: string;
  actorUserId?: string | null;
  tokenId?: string | null;
  mcpCallId?: string | null;
  chatPlatform?: "slack" | "discord" | "telegram" | null;
}

const auditStorage = new AsyncLocalStorage<AuditContextValue>();

export function getAuditContext(): AuditContextValue | undefined {
  return auditStorage.getStore();
}

export function runWithAuditContext<T>(
  context: Omit<AuditContextValue, "requestId"> & { requestId?: string },
  work: () => T,
): T {
  const parent = auditStorage.getStore();
  const next: AuditContextValue = {
    via: context.via,
    requestId: context.requestId ?? parent?.requestId ?? randomUUID(),
    actorUserId: context.actorUserId !== undefined ? context.actorUserId : parent?.actorUserId ?? null,
    tokenId: context.tokenId !== undefined ? context.tokenId : parent?.tokenId ?? null,
    mcpCallId: context.mcpCallId !== undefined ? context.mcpCallId : parent?.mcpCallId ?? null,
    chatPlatform: context.chatPlatform !== undefined ? context.chatPlatform : parent?.chatPlatform ?? null,
  };
  return auditStorage.run(next, work);
}
