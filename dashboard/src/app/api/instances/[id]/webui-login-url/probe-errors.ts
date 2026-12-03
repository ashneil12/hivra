export function extractProbeErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;

  const direct = (err as { code?: unknown }).code;
  if (typeof direct === "string") return direct;

  const cause = (err as { cause?: unknown }).cause;
  const causeCode = extractProbeErrorCode(cause);
  if (causeCode) return causeCode;

  const errors = (err as { errors?: unknown }).errors;
  if (Array.isArray(errors)) {
    for (const inner of errors) {
      const innerCode = extractProbeErrorCode(inner);
      if (innerCode) return innerCode;
    }
  }

  return undefined;
}

export function describeProbeError(err: unknown): {
  probeReason: string;
  probeErrorName: string;
  probeErrorCode?: string;
} {
  if (err instanceof Error) {
    return {
      probeReason: err.message || err.name,
      probeErrorName: err.name,
      probeErrorCode: extractProbeErrorCode(err),
    };
  }

  return {
    probeReason: String(err),
    probeErrorName: typeof err,
  };
}
