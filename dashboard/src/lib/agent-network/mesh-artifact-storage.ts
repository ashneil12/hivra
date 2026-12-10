import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

import { presignExportUrl, type ExportBucketConfig } from "@/lib/hivra/computer-export/r2";

export const MESH_ARTIFACTS_BUCKET = "mesh-artifacts";
export const MESH_UPLOAD_URL_TTL_SECONDS = 60 * 60;
export const MESH_DOWNLOAD_URL_TTL_SECONDS = 60 * 60;
export const MESH_TUS_THRESHOLD_BYTES = 40 * 1024 * 1024;
export const MESH_TUS_CHUNK_BYTES = 6 * 1024 * 1024;

const ACCOUNT_ID_RE = /^[0-9a-f]{32}$/;
const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

export interface MeshArtifactTusGrant {
  endpoint: string;
  bucketName: string;
  objectName: string;
  token: string;
  chunkSizeBytes: number;
}

export interface MeshArtifactUploadGrant {
  backend: "r2" | "supabase_storage";
  method: "PUT";
  url: string;
  token?: string;
  recommendedProtocol: "put" | "tus";
  tus?: MeshArtifactTusGrant;
  headers: Record<string, string>;
  expiresInSeconds: number;
}

export interface MeshArtifactDownloadGrant {
  backend: "r2" | "supabase_storage";
  url: string;
  expiresInSeconds: number;
}

export function readMeshArtifactR2Config(
  env: Record<string, string | undefined> = process.env,
): ExportBucketConfig | null {
  const accountId = env.HIVRA_MESH_ARTIFACTS_R2_ACCOUNT_ID?.trim() ?? "";
  const accessKeyId = env.HIVRA_MESH_ARTIFACTS_R2_ACCESS_KEY_ID?.trim() ?? "";
  const secretAccessKey = env.HIVRA_MESH_ARTIFACTS_R2_SECRET_ACCESS_KEY?.trim() ?? "";
  const bucket = env.HIVRA_MESH_ARTIFACTS_R2_BUCKET?.trim() ?? "";
  if (ACCOUNT_ID_RE.test(accountId) && accessKeyId && secretAccessKey && BUCKET_RE.test(bucket)) {
    return { accountId, accessKeyId, secretAccessKey, bucket };
  }
  return null;
}

export function buildMeshArtifactStorageKey(orgId: string, artifactId: string, safeFilename: string): string {
  const cleanOrg = String(orgId || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "");
  const cleanId = String(artifactId || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  const cleanName = String(safeFilename || "file").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 100) || "file";
  return `${cleanOrg}/${cleanId}/${cleanName}`;
}

function deriveTusEndpoint(signedUrl: string): string | null {
  try {
    const parsed = new URL(signedUrl);
    return `${parsed.origin}/storage/v1/upload/resumable/sign`;
  } catch {
    return null;
  }
}

export async function createMeshArtifactUploadUrl(
  db: SupabaseClient,
  input: { storageKey: string; contentType: string; sizeBytes?: number },
  env: Record<string, string | undefined> = process.env,
): Promise<MeshArtifactUploadGrant> {
  const r2 = readMeshArtifactR2Config(env);
  if (r2) {
    const url = presignExportUrl(r2, {
      method: "PUT",
      key: input.storageKey,
      expiresSeconds: MESH_UPLOAD_URL_TTL_SECONDS,
    });
    return {
      backend: "r2",
      method: "PUT",
      url,
      recommendedProtocol: "put",
      headers: { "Content-Type": input.contentType || "application/octet-stream" },
      expiresInSeconds: MESH_UPLOAD_URL_TTL_SECONDS,
    };
  }

  const storage = (db as unknown as { storage?: SupabaseClient["storage"] }).storage;
  if (!storage || typeof storage.from !== "function") {
    throw new Error("Object storage is not configured for large mesh artifacts");
  }
  const { data, error } = await storage
    .from(MESH_ARTIFACTS_BUCKET)
    .createSignedUploadUrl(input.storageKey, { upsert: true });
  if (error || !data?.signedUrl) {
    throw new Error(`Could not sign mesh artifact upload URL: ${error?.message ?? "no url"}`);
  }
  const tusEndpoint = data.token ? deriveTusEndpoint(data.signedUrl) : null;
  const tus: MeshArtifactTusGrant | undefined =
    tusEndpoint && data.token
      ? {
          endpoint: tusEndpoint,
          bucketName: MESH_ARTIFACTS_BUCKET,
          objectName: input.storageKey,
          token: data.token,
          chunkSizeBytes: MESH_TUS_CHUNK_BYTES,
        }
      : undefined;
  const recommendedProtocol: "put" | "tus" =
    tus && typeof input.sizeBytes === "number" && input.sizeBytes > MESH_TUS_THRESHOLD_BYTES
      ? "tus"
      : "put";

  return {
    backend: "supabase_storage",
    method: "PUT",
    url: data.signedUrl,
    ...(data.token ? { token: data.token } : {}),
    recommendedProtocol,
    ...(tus ? { tus } : {}),
    headers: { "Content-Type": input.contentType || "application/octet-stream" },
    expiresInSeconds: MESH_UPLOAD_URL_TTL_SECONDS,
  };
}

export async function createMeshArtifactDownloadUrl(
  db: SupabaseClient,
  input: { storageBackend: "r2" | "supabase_storage"; storageKey: string },
  env: Record<string, string | undefined> = process.env,
): Promise<MeshArtifactDownloadGrant> {
  if (input.storageBackend === "r2") {
    const r2 = readMeshArtifactR2Config(env);
    if (!r2) throw new Error("R2 storage is not configured for this mesh artifact");
    const url = presignExportUrl(r2, {
      method: "GET",
      key: input.storageKey,
      expiresSeconds: MESH_DOWNLOAD_URL_TTL_SECONDS,
    });
    return { backend: "r2", url, expiresInSeconds: MESH_DOWNLOAD_URL_TTL_SECONDS };
  }

  const storage = (db as unknown as { storage?: SupabaseClient["storage"] }).storage;
  if (!storage || typeof storage.from !== "function") {
    throw new Error("Object storage is not configured for mesh artifacts");
  }
  const { data, error } = await storage
    .from(MESH_ARTIFACTS_BUCKET)
    .createSignedUrl(input.storageKey, MESH_DOWNLOAD_URL_TTL_SECONDS);
  if (error || !data?.signedUrl) {
    throw new Error(`Could not sign mesh artifact download URL: ${error?.message ?? "no url"}`);
  }
  return {
    backend: "supabase_storage",
    url: data.signedUrl,
    expiresInSeconds: MESH_DOWNLOAD_URL_TTL_SECONDS,
  };
}
