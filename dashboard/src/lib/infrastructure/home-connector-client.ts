"use client";

import { z } from "zod";

const Envelope = <T extends z.ZodTypeAny>(data: T) => z.object({ success: z.literal(true), data });
const EnabledSchema = Envelope(z.object({ enabled: z.boolean() }));
const EnrolmentDtoSchema = z.object({
  connectorId: z.string().uuid(),
  hostname: z.string().min(1),
  expiresAt: z.string(),
  command: z.string().min(1),
});
const EnrolmentSchema = Envelope(z.object({ enrolment: EnrolmentDtoSchema }));
const StatusSchema = Envelope(z.object({ online: z.boolean(), revoked: z.boolean(), hostname: z.string() }));

export type HomeConnectorEnrolmentDto = z.infer<typeof EnrolmentDtoSchema>;

const HOME_CONNECTOR_TIMEOUT_MS = 15_000;

function withTimeoutSignal(signal?: AbortSignal): AbortSignal | undefined {
  if (typeof AbortSignal === "undefined" || typeof AbortSignal.timeout !== "function") {
    return signal;
  }
  const timeout = AbortSignal.timeout(HOME_CONNECTOR_TIMEOUT_MS);
  if (signal && typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, timeout]);
  }
  return signal ?? timeout;
}

/** The server's own answer: is connecting a machine on your network on here? Off on any failure. */
export async function getHomeConnectorEnabled(signal?: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch("/api/infrastructure/home-connector", {
      cache: "no-store",
      signal: withTimeoutSignal(signal),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    const parsed = EnabledSchema.safeParse(await response.json());
    return parsed.success && parsed.data.data.enabled;
  } catch {
    return false;
  }
}

export async function startHomeConnector(): Promise<HomeConnectorEnrolmentDto> {
  const response = await fetch("/api/infrastructure/home-connector", {
    method: "POST",
    cache: "no-store",
    signal: withTimeoutSignal(),
  });
  const parsed = EnrolmentSchema.safeParse(await response.json().catch(() => null));
  if (!response.ok || !parsed.success) throw new Error("Hivra could not start connecting a machine. Try again shortly.");
  return parsed.data.data.enrolment;
}

export async function getHomeConnectorStatus(connectorId: string, signal?: AbortSignal): Promise<{ online: boolean; revoked: boolean } | null> {
  const trimmed = connectorId.trim();
  if (!trimmed) return null;
  try {
    const response = await fetch(`/api/infrastructure/home-connector/${encodeURIComponent(trimmed)}`, {
      cache: "no-store",
      signal: withTimeoutSignal(signal),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const parsed = StatusSchema.safeParse(await response.json());
    return parsed.success ? parsed.data.data : null;
  } catch {
    return null;
  }
}
