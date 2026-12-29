export async function readBoundedArrayBuffer(
  request: Request | Response,
  maxBytes: number,
): Promise<{ ok: true; buffer: ArrayBuffer } | { ok: false; status: 413 | 400; error: string }> {
  const headerLen = Number(request.headers?.get?.("content-length") || 0);
  if (Number.isFinite(headerLen) && headerLen > maxBytes) {
    await request.body?.cancel?.().catch(() => undefined);
    return { ok: false, status: 413, error: "Request body too large." };
  }
  if (!request.body || typeof request.body.getReader !== "function") {
    try {
      const buf = await request.arrayBuffer();
      if (buf.byteLength > maxBytes) {
        return { ok: false, status: 413, error: "Request body too large." };
      }
      return { ok: true, buffer: buf };
    } catch {
      return { ok: false, status: 400, error: "Failed to read request body." };
    }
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
  const merged = Buffer.concat(chunks);
  return { ok: true, buffer: merged.buffer.slice(merged.byteOffset, merged.byteOffset + merged.byteLength) };
}

export async function readBoundedText(
  request: Request | Response,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; status: 413 | 400; error: string }> {
  const headerLen = Number(request.headers?.get?.("content-length") || 0);
  if (Number.isFinite(headerLen) && headerLen > maxBytes) {
    await request.body?.cancel?.().catch(() => undefined);
    return { ok: false, status: 413, error: "Request body too large." };
  }
  if (!request.body || typeof request.body.getReader !== "function") {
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

export async function readBoundedFormData(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; formData: FormData } | { ok: false; status: 413 | 400; error: string }> {
  const headerLen = Number(request.headers?.get?.("content-length") || 0);
  if (Number.isFinite(headerLen) && headerLen > maxBytes) {
    await request.body?.cancel?.().catch(() => undefined);
    return { ok: false, status: 413, error: "Upload payload too large." };
  }
  const contentType = request.headers?.get?.("content-type") || "";
  if (request.body && typeof request.body.getReader === "function" && contentType.includes("boundary=")) {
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
            return { ok: false, status: 413, error: "Upload payload too large." };
          }
          chunks.push(value);
        }
      }
    } catch {
      return { ok: false, status: 400, error: "Failed to read upload body." };
    }
    try {
      const formData = await new Response(Buffer.concat(chunks), {
        headers: { "content-type": contentType },
      }).formData();
      return { ok: true, formData };
    } catch {
      return { ok: false, status: 400, error: "Invalid multipart form data." };
    }
  }
  try {
    const formData = await request.formData();
    return { ok: true, formData };
  } catch {
    return { ok: false, status: 400, error: "Invalid multipart form data." };
  }
}
