import crypto from "node:crypto";
import { NextResponse } from "next/server";
import type { EncryptedSandboxErrorCode } from "./types";

export type EncryptedAccessApiErrorCode =
  | EncryptedSandboxErrorCode
  | "validation_error"
  | "unauthorized"
  | "forbidden"
  | "insufficient_scope"
  | "owner_signature_invalid"
  | "not_found"
  | "conflict"
  | "unsupported_media_type"
  | "payload_too_large"
  | "rate_limited"
  | "service_unavailable"
  | "internal_error";

export const FORBIDDEN_PUBLIC_RUNTIME_PATTERN = /(?:gvisor|runsc|proxmox|vercel)/i;

export class EncryptedAccessError extends Error {
  readonly status: number;
  readonly code: EncryptedAccessApiErrorCode;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(options: {
    status: number;
    code: EncryptedAccessApiErrorCode;
    message: string;
    retryable?: boolean;
    details?: Record<string, unknown>;
  }) {
    super(sanitizeEncryptedAccessErrorMessage(options.message));
    this.name = "EncryptedAccessError";
    this.status = options.status;
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
  }
}

export function generateEncryptedRequestId(): string {
  return `req_${crypto.randomBytes(6).toString("hex")}`;
}

export function sanitizeEncryptedAccessErrorMessage(
  raw: string | null | undefined,
  fallback = "The request could not be completed.",
): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return fallback;
  const noEmDash = trimmed.replace(/\s*—\s*/g, ". ");
  if (!FORBIDDEN_PUBLIC_RUNTIME_PATTERN.test(noEmDash)) {
    return noEmDash;
  }
  if (
    noEmDash
      .split(/[^a-z0-9_]+/i)
      .some((token) => token.includes("_") && FORBIDDEN_PUBLIC_RUNTIME_PATTERN.test(token))
  ) {
    return fallback;
  }
  const sanitized = noEmDash
    .replace(/managed\s+gvisor/gi, "managed isolated cloud sandbox")
    .replace(/gvisor/gi, "isolated cloud sandbox")
    .replace(/runsc/gi, "sandbox runtime")
    .replace(/proxmox/gi, "host")
    .replace(/vercel/gi, "hosting");
  return FORBIDDEN_PUBLIC_RUNTIME_PATTERN.test(sanitized) ? fallback : sanitized;
}

export function encryptedApiJsonResponse(
  body: unknown,
  options: {
    status?: number;
    requestId: string;
  },
): NextResponse {
  const response = NextResponse.json(body, { status: options.status ?? 200 });
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("X-Request-Id", options.requestId);
  return response;
}

export function encryptedApiErrorResponse(options: {
  status: number;
  code: EncryptedAccessApiErrorCode;
  message: string;
  requestId: string;
  retryable?: boolean;
  details?: Record<string, unknown>;
  wwwAuthenticate?: string;
}): NextResponse {
  const response = NextResponse.json(
    {
      error: {
        code: options.code,
        message: sanitizeEncryptedAccessErrorMessage(options.message),
        requestId: options.requestId,
        retryable: options.retryable ?? false,
        ...(options.details ? { details: options.details } : {}),
      },
    },
    { status: options.status },
  );
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("X-Request-Id", options.requestId);
  if (options.wwwAuthenticate) {
    response.headers.set("WWW-Authenticate", options.wwwAuthenticate);
  } else if (options.status === 401) {
    response.headers.set("WWW-Authenticate", 'Bearer realm="Hivra API"');
  }
  return response;
}

export function encryptedErrorToResponse(
  error: unknown,
  requestId: string,
): NextResponse {
  if (error instanceof EncryptedAccessError) {
    return encryptedApiErrorResponse({
      status: error.status,
      code: error.code,
      message: error.message,
      requestId,
      retryable: error.retryable,
      details: error.details,
    });
  }
  return encryptedApiErrorResponse({
    status: 500,
    code: "internal_error",
    message: "An unexpected error occurred while processing the security request.",
    requestId,
    retryable: true,
  });
}
