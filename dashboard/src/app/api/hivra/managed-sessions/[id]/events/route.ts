export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
// The browser reconnects with Last-Event-ID when this window ends, so a
// bounded function duration never loses events.
export const maxDuration = 300;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { apiError } from "@/lib/api-response";
import { log } from "@/lib/logger";
import {
  assertManagedSessionStreamable,
  ManagedSessionError,
  streamManagedSessionEvents,
  type ResolvedManagedSessionStream,
} from "@/lib/hivra/do-managed-sessions";
import { managedSessionFailure, noStore, UUID } from "../../route-support";

const EVENT_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const STREAM_WINDOW_MS = 280_000;
const HEARTBEAT_MS = 20_000;

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { userId } = await auth();
  if (!userId) return noStore(apiError("Unauthorized", 401));
  const { id } = await context.params;
  if (!UUID.test(id)) return noStore(apiError("Agent not found.", 404));
  const agentId = id.toLowerCase();
  const requested = request.headers.get("last-event-id") ?? request.nextUrl.searchParams.get("after");
  const after = requested && EVENT_ID.test(requested) ? requested : null;
  let resolvedStream: ResolvedManagedSessionStream;
  try {
    // Validate once and pass the resolved session straight to streamManagedSessionEvents
    // to avoid a duplicate Supabase query + token decrypt before first SSE byte.
    resolvedStream = await assertManagedSessionStreamable(userId, agentId);
  } catch (error) {
    return managedSessionFailure(error, "/api/hivra/managed-sessions/[id]/events");
  }

  const upstreamAbort = new AbortController();
  request.signal.addEventListener("abort", () => upstreamAbort.abort(), { once: true });
  const encoder = new TextEncoder();
  let streamOpen = true;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (text: string) => {
        if (!streamOpen) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          streamOpen = false;
          upstreamAbort.abort();
        }
      };
      const heartbeat = setInterval(() => write(": keep-alive\n\n"), HEARTBEAT_MS);
      const windowTimer = setTimeout(() => upstreamAbort.abort(), STREAM_WINDOW_MS);
      write("retry: 2000\n\n");
      try {
        for await (const event of streamManagedSessionEvents(userId, agentId, { after, signal: upstreamAbort.signal, resolved: resolvedStream })) {
          write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
        }
      } catch (error) {
        if (!upstreamAbort.signal.aborted) {
          const message = error instanceof ManagedSessionError ? error.message : "The DigitalOcean event stream stopped.";
          log.warn("DigitalOcean event relay stopped", {
            source: "hivra/managed-sessions",
            failureType: "do_event_relay_stopped",
            agentId,
            code: error instanceof ManagedSessionError ? error.code : "unknown",
          });
          write(`event: relay-error\ndata: ${JSON.stringify({ message })}\n\n`);
        }
      } finally {
        clearInterval(heartbeat);
        clearTimeout(windowTimer);
        upstreamAbort.abort();
        streamOpen = false;
        try {
          controller.close();
        } catch {
          // Controller already closed by client disconnect.
        }
      }
    },
    cancel() {
      streamOpen = false;
      upstreamAbort.abort();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
