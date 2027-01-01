import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const MESH_MAX_ARTIFACT_BYTES = 50 * 1024 * 1024 * 1024;
export const DEFAULT_TUS_CHUNK_BYTES = 6 * 1024 * 1024;
export const TUS_THRESHOLD_BYTES = 40 * 1024 * 1024;

export async function computeFileSha256Stream(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function encodeTusMetadata(entries) {
  return Object.entries(entries)
    .filter(([, v]) => v !== undefined && v !== null && String(v).length > 0)
    .map(([k, v]) => `${k} ${Buffer.from(String(v), "utf8").toString("base64")}`)
    .join(",");
}

async function queryTusOffset(uploadUrl, token, fetchImpl) {
  const headRes = await fetchImpl(uploadUrl, {
    method: "HEAD",
    headers: {
      "Tus-Resumable": "1.0.0",
      "x-signature": token,
    },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!headRes.ok) return null;
  const rawOff = headRes.headers.get("upload-offset") ?? headRes.headers.get("Upload-Offset");
  if (rawOff === null || rawOff.trim() === "") return null;
  const off = Number(rawOff);
  return Number.isFinite(off) && off >= 0 ? off : null;
}

async function uploadViaTus({ filePath, sizeBytes, contentType, tus, fetchImpl = fetch }) {
  const endpoint = String(tus.endpoint || "");
  const token = String(tus.token || "");
  const bucketName = String(tus.bucketName || tus.bucket_name || "mesh-artifacts");
  const objectName = String(tus.objectName || tus.object_name || "");
  const chunkSize = Math.max(
    1024 * 1024,
    Number(tus.chunkSizeBytes || tus.chunk_size_bytes || DEFAULT_TUS_CHUNK_BYTES),
  );
  if (!endpoint || !token || !objectName) {
    throw new Error("Incomplete TUS upload grant from server");
  }
  const endpointParsed = new URL(endpoint);

  const metadata = encodeTusMetadata({
    bucketName,
    objectName,
    contentType: contentType || "application/octet-stream",
    cacheControl: "3600",
  });

  const createRes = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "Tus-Resumable": "1.0.0",
      "Upload-Length": String(sizeBytes),
      "Upload-Metadata": metadata,
      "x-signature": token,
      "x-upsert": "true",
    },
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  if (!createRes.ok) {
    const errText = await createRes.text().catch(() => "");
    throw new Error(`TUS upload create failed (HTTP ${createRes.status}): ${errText.slice(0, 200)}`);
  }
  const location = createRes.headers.get("location") || createRes.headers.get("Location");
  if (!location) {
    throw new Error("TUS upload create response missing Location header");
  }
  const uploadParsed = new URL(location, endpoint);
  if (uploadParsed.username || uploadParsed.password) {
    throw new Error("Refusing TUS redirect with embedded credentials");
  }
  if (uploadParsed.origin !== endpointParsed.origin) {
    throw new Error(`Refusing cross-origin TUS redirect to ${uploadParsed.origin}`);
  }
  const uploadUrl = uploadParsed.toString();

  const fh = await fs.promises.open(filePath, "r");
  let offset = 0;
  try {
    const buf = Buffer.allocUnsafe(Math.min(chunkSize, sizeBytes));
    while (offset < sizeBytes) {
      const toRead = Math.min(buf.length, sizeBytes - offset);
      const { bytesRead } = await fh.read(buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      const slice = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);

      let patchOk = false;
      let lastErr = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        let patchRes;
        try {
          patchRes = await fetchImpl(uploadUrl, {
            method: "PATCH",
            headers: {
              "Tus-Resumable": "1.0.0",
              "Upload-Offset": String(offset),
              "Content-Type": "application/offset+octet-stream",
              "x-signature": token,
            },
            body: slice,
            redirect: "error",
            signal: AbortSignal.timeout(120_000),
          });
        } catch (netErr) {
          lastErr = new Error(`TUS chunk network error at offset ${offset}: ${netErr?.message || netErr}`);
          const serverOff = await queryTusOffset(uploadUrl, token, fetchImpl).catch(() => null);
          if (serverOff !== null && serverOff > offset) {
            offset = serverOff;
            patchOk = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }

        if (patchRes.ok) {
          const rawNext = patchRes.headers.get("upload-offset") || patchRes.headers.get("Upload-Offset");
          const nextOffset = rawNext !== null ? Number(rawNext) : offset + bytesRead;
          if (!Number.isFinite(nextOffset) || nextOffset <= offset) {
            throw new Error(`TUS server returned non-advancing Upload-Offset (${rawNext}) at offset ${offset}`);
          }
          offset = nextOffset;
          patchOk = true;
          break;
        }

        if (patchRes.status === 409) {
          const serverOff = await queryTusOffset(uploadUrl, token, fetchImpl).catch(() => null);
          if (serverOff !== null && serverOff !== offset) {
            offset = serverOff;
            patchOk = true;
            break;
          }
        }

        const errText = await patchRes.text().catch(() => "");
        lastErr = new Error(`TUS chunk upload failed at offset ${offset} (HTTP ${patchRes.status}): ${errText.slice(0, 200)}`);
        if (patchRes.status < 500 && patchRes.status !== 429) break;
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
      if (!patchOk) throw lastErr || new Error("TUS chunk upload failed");
    }
  } finally {
    await fh.close();
  }

  return { protocol: "tus", bytesUploaded: offset };
}

export async function uploadFileToMeshGrant({
  filePath,
  sizeBytes,
  contentType = "application/octet-stream",
  uploadGrant,
  fetchImpl = fetch,
}) {
  if (!uploadGrant || !uploadGrant.url) {
    throw new Error("Missing presigned upload grant");
  }
  const recommended = uploadGrant.recommendedProtocol || uploadGrant.recommended_protocol;
  const shouldUseTus =
    Boolean(uploadGrant.tus) &&
    (recommended === "tus" || sizeBytes > TUS_THRESHOLD_BYTES);

  if (shouldUseTus) {
    return uploadViaTus({
      filePath,
      sizeBytes,
      contentType,
      tus: uploadGrant.tus,
      fetchImpl,
    });
  }

  const headers = {
    "Content-Type": contentType || "application/octet-stream",
    "Content-Length": String(sizeBytes),
    ...(uploadGrant.headers || {}),
  };
  const putRes = await fetchImpl(uploadGrant.url, {
    method: uploadGrant.method || "PUT",
    headers,
    body: Readable.toWeb(fs.createReadStream(filePath)),
    duplex: "half",
    redirect: "error",
  });
  if (!putRes.ok) {
    const errText = await putRes.text().catch(() => "");
    throw new Error(`Artifact upload failed (HTTP ${putRes.status}): ${errText.slice(0, 200)}`);
  }
  return { protocol: "put", bytesUploaded: sizeBytes };
}

export const DEFAULT_MAX_PEER_DOWNLOAD_BYTES = 512 * 1024 * 1024;

function assertSafeTargetPath(resolvedOut, { allowOverwriteExisting }) {
  let st = null;
  try {
    st = fs.lstatSync(resolvedOut);
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to write through symbolic link: ${resolvedOut}`);
  }
  if (!st.isFile()) {
    throw new Error(`Refusing to overwrite non-regular file: ${resolvedOut}`);
  }
  if (!allowOverwriteExisting) {
    throw new Error(`Refusing to overwrite existing file without --out: ${resolvedOut}`);
  }
}

function openExclusiveTempFile(dirPath, prefix = ".hivra-dl-") {
  const token = crypto.randomBytes(12).toString("hex");
  const tempPath = path.join(dirPath, `${prefix}${process.pid}-${token}.tmp`);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(tempPath, flags, 0o600);
  return { tempPath, fd };
}

function commitTempFileAtomically(tempPath, resolvedOut, { allowOverwriteExisting }) {
  if (!allowOverwriteExisting) {
    // Kernel-atomic non-clobbering publish: fails with EEXIST if target appeared.
    fs.linkSync(tempPath, resolvedOut);
    fs.unlinkSync(tempPath);
    return;
  }
  assertSafeTargetPath(resolvedOut, { allowOverwriteExisting: true });
  fs.renameSync(tempPath, resolvedOut);
}

export function writeTextFileAtomicallyNoFollow(
  outPath,
  text,
  { allowOverwriteExisting = true } = {},
) {
  const resolvedOut = path.resolve(outPath);
  const dirPath = path.dirname(resolvedOut);
  fs.mkdirSync(dirPath, { recursive: true });
  assertSafeTargetPath(resolvedOut, { allowOverwriteExisting });
  const { tempPath, fd } = openExclusiveTempFile(dirPath, ".hivra-txt-");
  try {
    try {
      fs.writeFileSync(fd, String(text ?? ""), "utf8");
    } finally {
      fs.closeSync(fd);
    }
    commitTempFileAtomically(tempPath, resolvedOut, { allowOverwriteExisting });
    return { outPath: resolvedOut };
  } catch (err) {
    try { fs.unlinkSync(tempPath); } catch {}
    throw err;
  }
}

function normalizeExpectedSha256(expectedSha256) {
  if (expectedSha256 === null || expectedSha256 === undefined) return null;
  if (typeof expectedSha256 !== "string") {
    throw new Error("Invalid artifact SHA-256 metadata (expected 64-char hex string)");
  }
  const trimmed = expectedSha256.trim();
  if (trimmed === "") return null;
  if (!/^[0-9a-f]{64}$/i.test(trimmed)) {
    throw new Error("Invalid artifact SHA-256 metadata (expected 64-char hex string)");
  }
  return trimmed.toLowerCase();
}

export async function downloadFileFromUrlStream({
  url,
  outPath,
  fetchImpl = fetch,
  expectedSha256 = null,
  maxBytes = DEFAULT_MAX_PEER_DOWNLOAD_BYTES,
  allowOverwriteExisting = true,
}) {
  const normalizedExpectedSha = normalizeExpectedSha256(expectedSha256);
  const effectiveMaxBytes =
    typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0
      ? Math.trunc(maxBytes)
      : DEFAULT_MAX_PEER_DOWNLOAD_BYTES;

  const resolvedOut = path.resolve(outPath);
  const dirPath = path.dirname(resolvedOut);
  fs.mkdirSync(dirPath, { recursive: true });
  assertSafeTargetPath(resolvedOut, { allowOverwriteExisting });

  const res = await fetchImpl(url, { method: "GET", redirect: "error" });
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`Download failed (HTTP ${res.status})`);
  }
  const contentLengthHeader = res.headers?.get?.("content-length");
  if (contentLengthHeader !== null && contentLengthHeader !== undefined && contentLengthHeader.trim() !== "") {
    const declaredLen = Number(contentLengthHeader);
    if (Number.isFinite(declaredLen) && declaredLen > effectiveMaxBytes) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`Download exceeds maximum allowed size (${effectiveMaxBytes} bytes)`);
    }
  }

  const reader = res.body && typeof res.body.getReader === "function" ? res.body.getReader() : null;
  const { tempPath, fd } = openExclusiveTempFile(dirPath, ".hivra-dl-");
  let fdOwned = true;
  const hash = crypto.createHash("sha256");
  let bytesWritten = 0;

  try {
    if (reader) {
      const outStream = fs.createWriteStream(tempPath, { fd, autoClose: true });
      fdOwned = false;
      const guardedReadable = new Readable({
        async read() {
          try {
            const { done, value } = await reader.read();
            if (done) {
              this.push(null);
              return;
            }
            const chunk = Buffer.from(value);
            bytesWritten += chunk.length;
            if (bytesWritten > effectiveMaxBytes) {
              await reader.cancel().catch(() => {});
              this.destroy(
                new Error(`Download exceeds maximum allowed size (${effectiveMaxBytes} bytes)`),
              );
              return;
            }
            hash.update(chunk);
            this.push(chunk);
          } catch (readErr) {
            this.destroy(readErr);
          }
        },
      });
      await pipeline(guardedReadable, outStream);
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      bytesWritten = buf.length;
      if (bytesWritten > effectiveMaxBytes) {
        throw new Error(`Download exceeds maximum allowed size (${effectiveMaxBytes} bytes)`);
      }
      hash.update(buf);
      fs.writeFileSync(fd, buf);
      fs.closeSync(fd);
      fdOwned = false;
    }

    const digest = hash.digest("hex");
    if (normalizedExpectedSha) {
      const expectedBuf = Buffer.from(normalizedExpectedSha, "hex");
      const actualBuf = Buffer.from(digest, "hex");
      if (
        expectedBuf.length !== actualBuf.length ||
        !crypto.timingSafeEqual(expectedBuf, actualBuf)
      ) {
        throw new Error(
          `Downloaded artifact SHA-256 mismatch (expected ${normalizedExpectedSha}, got ${digest})`,
        );
      }
    }

    commitTempFileAtomically(tempPath, resolvedOut, { allowOverwriteExisting });
    return {
      outPath: resolvedOut,
      bytesWritten,
      sha256: digest,
    };
  } catch (err) {
    if (fdOwned) {
      try { fs.closeSync(fd); } catch {}
      fdOwned = false;
    }
    try { fs.unlinkSync(tempPath); } catch {}
    throw err;
  }
}
