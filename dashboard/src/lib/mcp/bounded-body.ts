export async function readBoundedText(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; status: 413 | 400; error: string }> {
  const headerLen = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(headerLen) && headerLen > maxBytes) {
    return { ok: false, status: 413, error: "Request body too large." };
  }
  if (!request.body) {
    const text = await request.text().catch(() => "");
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      return { ok: false, status: 413, error: "Request body too large." };
    }
    return { ok: true, text };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, status: 413, error: "Request body too large." };
        }
        chunks.push(value);
      }
    }
  } catch {
    return { ok: false, status: 400, error: "Failed to read request body." };
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}
