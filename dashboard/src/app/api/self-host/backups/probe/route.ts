import { NextResponse, type NextRequest } from "next/server";
import { log as logger } from "@/lib/logger";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import {
  requireLocalAuthMode,
  requireLocalJwtSecret,
  SELF_HOST_SESSION_COOKIE,
} from "@/lib/self-host/config";
import { probeS3BackupDestination } from "@/lib/self-host/s3-probe";
import { readCookieValue, verifyLocalSessionToken } from "@/lib/self-host/session-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=self_host.backup.probe */

export async function POST(request: NextRequest) {
  try {
    requireLocalAuthMode();
    const cookieToken = readCookieValue(request.headers.get("cookie"), SELF_HOST_SESSION_COOKIE);
    const claims = await verifyLocalSessionToken({
      token: cookieToken,
      secret: requireLocalJwtSecret(),
    });
    if (!claims) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const raw = await readBoundedText(request, 16_384);
    if (!raw.ok) {
      return NextResponse.json({ error: raw.error }, { status: raw.status });
    }

    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw.text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
    }

    const result = await probeS3BackupDestination({
      endpoint: String(body.endpoint ?? ""),
      region: String(body.region ?? "auto"),
      bucket: String(body.bucket ?? ""),
      accessKey: String(body.accessKey ?? ""),
      secretKey: String(body.secretKey ?? ""),
      pathStyle: body.pathStyle === true,
      prefix: typeof body.prefix === "string" ? body.prefix : "",
    });

    logger.info("self_host.backup.probe", {
      source: "self-host/backups/probe",
      userId: claims.sub,
      ok: result.ok,
      errorCode: result.errorCode ?? null,
    });

    return NextResponse.json(result, { status: result.ok ? 200 : 400 });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Backup probe failed." },
      { status: 503 },
    );
  }
}
