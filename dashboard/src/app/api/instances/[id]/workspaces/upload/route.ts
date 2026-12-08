import path from "node:path";

import { auth } from "@clerk/nextjs/server";
import { NextRequest } from "next/server";

import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit, RATE_LIMIT_PRESETS } from "@/lib/authenticated-rate-limit";
import { readBoundedFormData } from "@/lib/mcp/bounded-body";
import { sshExec } from "@/lib/hetzner/ssh";
import { buildResolveAgentContainerScript } from "@/lib/services/agent-container";
import { InstanceAccessError, ProfileService, sanitizeDockerName } from "@/lib/services/profile-service";

export const dynamic = "force-dynamic";

type RouteParams = { params: Promise<{ id: string }> };

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_UPLOAD_MULTIPART_BYTES = MAX_UPLOAD_BYTES + 256 * 1024;
const MAX_UPLOAD_FILES = 50;
const WORKSPACE_ROOT = "/workspace";

function normalizeWorkspacePath(input: string): string | null {
  const normalized = path.posix.normalize(input.trim());
  if (normalized === WORKSPACE_ROOT || normalized.startsWith(`${WORKSPACE_ROOT}/`)) {
    return normalized;
  }
  return null;
}

function sanitizeFilename(filename: string): string {
  const sanitized = path.posix.basename(filename).replace(/[\0\r\n]/g, "_").trim();
  return sanitized && sanitized !== "." && sanitized !== ".." ? sanitized : "upload";
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);

    const rateLimitError = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "workspace_upload_post",
      userId,
      ...RATE_LIMIT_PRESETS.uploadWrite,
    });
    if (rateLimitError) return rateLimitError;

    const { id: instanceId } = await params;
    const bounded = await readBoundedFormData(request, MAX_UPLOAD_MULTIPART_BYTES);
    if (!bounded.ok) {
      return apiError(
        bounded.status === 413 ? "Upload is too large for this workspace action" : "Expected multipart/form-data upload payload.",
        bounded.status,
        { failureType: bounded.status === 413 ? "workspace_upload_too_large" : "workspace_upload_invalid_form_data" },
      );
    }
    const formData = bounded.formData;
    const targetPath = normalizeWorkspacePath(String(formData.get("path") || ""));
    if (!targetPath) {
      return apiError("Upload folder must be inside /workspace", 400, {
        failureType: "workspace_upload_invalid_path",
      });
    }

    const files = formData.getAll("files").filter((entry): entry is File => entry instanceof File);
    if (files.length === 0) {
      return apiError("No files selected", 400, {
        failureType: "workspace_upload_empty",
      });
    }
    if (files.length > MAX_UPLOAD_FILES) {
      return apiError(`Too many files in a single upload (max ${MAX_UPLOAD_FILES}).`, 400, {
        failureType: "workspace_upload_too_many_files",
      });
    }

    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    if (totalBytes > MAX_UPLOAD_BYTES) {
      return apiError("Upload is too large for this workspace action", 413, {
        failureType: "workspace_upload_too_large",
        maxBytes: MAX_UPLOAD_BYTES,
      });
    }

    const { ip: hostIp, guestTarget } = await ProfileService.getGuestSshForInstance(instanceId, userId);
    const baseContainerName = `agent-${sanitizeDockerName(instanceId)}`;
    const uploaded: Array<{ name: string; path: string; size: number }> = [];

    const writerScript = [
      "import errno, os, sys",
      "root = os.path.realpath('/workspace')",
      "target_dir = sys.argv[1]",
      "filename = sys.argv[2]",
      "if '/' in filename or '\\x00' in filename or filename in ('', '.', '..'):",
      "    sys.stderr.write('HIVRA_UPLOAD_INVALID_PATH\\n')",
      "    sys.exit(21)",
      "probe = os.path.normpath(target_dir)",
      "while not os.path.exists(probe):",
      "    parent = os.path.dirname(probe)",
      "    if parent == probe:",
      "        break",
      "    probe = parent",
      "resolved_ancestor = os.path.realpath(probe)",
      "if resolved_ancestor != root and not resolved_ancestor.startswith(root + os.sep):",
      "    sys.stderr.write('HIVRA_UPLOAD_INVALID_PATH\\n')",
      "    sys.exit(21)",
      "os.makedirs(target_dir, exist_ok=True)",
      "resolved_dir = os.path.realpath(target_dir)",
      "if resolved_dir != root and not resolved_dir.startswith(root + os.sep):",
      "    sys.stderr.write('HIVRA_UPLOAD_INVALID_PATH\\n')",
      "    sys.exit(21)",
      "dest = os.path.join(resolved_dir, filename)",
      "flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW",
      "try:",
      "    fd = os.open(dest, flags, 0o644)",
      "except OSError as exc:",
      "    if exc.errno == errno.ELOOP:",
      "        sys.stderr.write('HIVRA_UPLOAD_SYMLINK_REFUSED\\n')",
      "        sys.exit(22)",
      "    raise",
      "try:",
      "    while True:",
      "        chunk = sys.stdin.buffer.read(65536)",
      "        if not chunk:",
      "            break",
      "        os.write(fd, chunk)",
      "finally:",
      "    os.close(fd)",
    ].join("\n");
    if (files.length > 1) {
      const batchScript = [
      "import errno, os, struct, sys",
      "root = os.path.realpath('/workspace')",
      "target_dir = sys.argv[1]",
      "probe = os.path.normpath(target_dir)",
      "while not os.path.exists(probe):",
      "    parent = os.path.dirname(probe)",
      "    if parent == probe:",
      "        break",
      "    probe = parent",
      "resolved_ancestor = os.path.realpath(probe)",
      "if resolved_ancestor != root and not resolved_ancestor.startswith(root + os.sep):",
      "    sys.stderr.write('HIVRA_UPLOAD_INVALID_PATH\\n')",
      "    sys.exit(21)",
      "os.makedirs(target_dir, exist_ok=True)",
      "resolved_dir = os.path.realpath(target_dir)",
      "if resolved_dir != root and not resolved_dir.startswith(root + os.sep):",
      "    sys.stderr.write('HIVRA_UPLOAD_INVALID_PATH\\n')",
      "    sys.exit(21)",
      "buf = sys.stdin.buffer",
      "def read_exact(n):",
      "    chunks = []",
      "    rem = n",
      "    while rem > 0:",
      "        part = buf.read(min(65536, rem))",
      "        if not part:",
      "            raise EOFError('truncated upload stream')",
      "        chunks.append(part)",
      "        rem -= len(part)",
      "    return b''.join(chunks)",
      "while True:",
      "    hdr = buf.read(4)",
      "    if not hdr:",
      "        break",
      "    if len(hdr) < 4:",
      "        raise EOFError('truncated upload header')",
      "    name_len = struct.unpack('>I', hdr)[0]",
      "    filename = read_exact(name_len).decode('utf-8')",
      "    data_len = struct.unpack('>Q', read_exact(8))[0]",
      "    if '/' in filename or '\\x00' in filename or filename in ('', '.', '..'):",
      "        sys.stderr.write(f'HIVRA_UPLOAD_INVALID_PATH:{filename}\\n')",
      "        sys.exit(21)",
      "    dest = os.path.join(resolved_dir, filename)",
      "    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW",
      "    try:",
      "        fd = os.open(dest, flags, 0o644)",
      "    except OSError as exc:",
      "        if exc.errno == errno.ELOOP:",
      "            sys.stderr.write(f'HIVRA_UPLOAD_SYMLINK_REFUSED:{filename}\\n')",
      "            sys.exit(22)",
      "        raise",
      "    with os.fdopen(fd, 'wb') as out_f:",
      "        rem = data_len",
      "        while rem > 0:",
      "            part = buf.read(min(65536, rem))",
      "            if not part:",
      "                raise EOFError('truncated file payload')",
      "            out_f.write(part)",
      "            rem -= len(part)",
      "    sys.stdout.write(f'HIVRA_UPLOAD_WROTE:{filename}\\n')",
      "    sys.stdout.flush()",
    ].join("\n");
      const parts: Buffer[] = [];
      const staged: Array<{ name: string; path: string; size: number }> = [];
      for (const file of files) {
        const filename = sanitizeFilename(file.name);
        const nameBuf = Buffer.from(filename, "utf8");
        const dataBuf = Buffer.from(await file.arrayBuffer());
        const nameLenBuf = Buffer.alloc(4);
        nameLenBuf.writeUInt32BE(nameBuf.length, 0);
        const dataLenBuf = Buffer.alloc(8);
        dataLenBuf.writeBigUInt64BE(BigInt(dataBuf.length), 0);
        parts.push(nameLenBuf, nameBuf, dataLenBuf, dataBuf);
        staged.push({ name: filename, path: `${targetPath}/${filename}`, size: file.size });
      }
      const result = await sshExec(
        hostIp,
        [
          "set -e",
          buildResolveAgentContainerScript(baseContainerName, { varName: "CONTAINER_NAME" }),
          `if [ -z "$CONTAINER_NAME" ]; then echo "no running agent container" >&2; exit 1; fi`,
          `TARGET_DIR=${shellQuote(targetPath)}`,
          `docker exec -u 1024:1024 -i "$CONTAINER_NAME" python3 -c ${shellQuote(batchScript)} "$TARGET_DIR"`,
        ].join("\n"),
        { stdin: Buffer.concat(parts), proxmoxHostConfig: guestTarget },
      );
      if (!result.ok) {
        const writtenNames = new Set(
          (result.stdout ?? "")
            .split("\n")
            .filter((line) => line.startsWith("HIVRA_UPLOAD_WROTE:"))
            .map((line) => line.slice("HIVRA_UPLOAD_WROTE:".length)),
        );
        for (const item of staged) {
          if (writtenNames.has(item.name)) uploaded.push(item);
        }
        if (result.stderr?.includes("HIVRA_UPLOAD_INVALID_PATH")) {
          return apiError("Upload folder must stay inside /workspace", 400, {
            failureType: "workspace_upload_invalid_path",
            uploaded,
          });
        }
        if (result.stderr?.includes("HIVRA_UPLOAD_SYMLINK_REFUSED")) {
          return apiError("Refused to overwrite symbolic link target", 400, {
            failureType: "workspace_upload_symlink_refused",
            uploaded,
          });
        }
        return apiError("File upload failed", 502, {
          failureType: "workspace_upload_remote_failed",
          uploaded,
        });
      }
      return apiSuccess({ uploaded: staged });
    }

    for (const file of files) {
      const filename = sanitizeFilename(file.name);
      const fileBuffer = Buffer.from(await file.arrayBuffer());
      const result = await sshExec(
        hostIp,
        [
          "set -e",
          buildResolveAgentContainerScript(baseContainerName, { varName: "CONTAINER_NAME" }),
          `if [ -z "$CONTAINER_NAME" ]; then echo "no running agent container" >&2; exit 1; fi`,
          `TARGET_DIR=${shellQuote(targetPath)}`,
          `FILENAME=${shellQuote(filename)}`,
          `docker exec -u 1024:1024 -i "$CONTAINER_NAME" python3 -c ${shellQuote(writerScript)} "$TARGET_DIR" "$FILENAME"`,
        ].join("\n"),
        { stdin: fileBuffer, proxmoxHostConfig: guestTarget }
      );

      if (!result.ok) {
        if (result.stderr?.includes("HIVRA_UPLOAD_INVALID_PATH")) {
          return apiError("Upload folder must stay inside /workspace", 400, {
            failureType: "workspace_upload_invalid_path",
            failedFile: filename,
            uploaded,
          });
        }
        if (result.stderr?.includes("HIVRA_UPLOAD_SYMLINK_REFUSED")) {
          return apiError("Refused to overwrite symbolic link target", 400, {
            failureType: "workspace_upload_symlink_refused",
            failedFile: filename,
            uploaded,
          });
        }
        return apiError("File upload failed", 502, {
          failureType: "workspace_upload_remote_failed",
          failedFile: filename,
          uploaded,
        });
      }

      uploaded.push({
        name: filename,
        path: `${targetPath}/${filename}`,
        size: file.size,
      });
    }

    return apiSuccess({ uploaded });
  } catch (err) {
    if (err instanceof InstanceAccessError) {
      return apiError("Instance not found", 404, {
        failureType: "workspace_upload_instance_not_found",
      });
    }
    return handleApiError(err);
  }
}
