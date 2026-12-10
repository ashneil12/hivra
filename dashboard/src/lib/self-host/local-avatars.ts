import "server-only";

import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { detectImageType } from "@/lib/image-magic-bytes";

export const LOCAL_AVATAR_FILENAME_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|jpeg|webp|gif)$/i;

export function resolveLocalAvatarDir(): string {
  const configured = process.env.HIVRA_LOCAL_AVATAR_DIR?.trim();
  return configured ? path.resolve(configured) : path.join(os.tmpdir(), "hivra-local-avatars");
}

export function isValidLocalAvatarFilename(filename: string): boolean {
  return LOCAL_AVATAR_FILENAME_RE.test(filename);
}

export async function saveLocalAvatar(input: {
  fileName: string;
  buffer: Buffer;
}): Promise<string> {
  if (!isValidLocalAvatarFilename(input.fileName)) {
    throw new Error("Invalid avatar filename.");
  }

  const avatarDir = resolveLocalAvatarDir();
  const preStat = await lstat(avatarDir).catch(() => null);
  if (preStat && (!preStat.isDirectory() || preStat.isSymbolicLink())) {
    throw new Error("Avatar storage path is not a plain directory.");
  }
  await mkdir(avatarDir, { recursive: true, mode: 0o700 });
  const postStat = await lstat(avatarDir);
  if (!postStat.isDirectory() || postStat.isSymbolicLink()) {
    throw new Error("Avatar storage path is not a plain directory.");
  }
  const realDir = await realpath(avatarDir);
  const destination = path.resolve(realDir, input.fileName);

  if (!destination.startsWith(`${realDir}${path.sep}`)) {
    throw new Error("Avatar path escaped storage directory.");
  }

  await writeFile(destination, input.buffer, { mode: 0o600, flag: "wx" });
  return `/api/self-host/avatars/${input.fileName}`;
}

export async function readLocalAvatar(
  fileName: string,
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  if (!isValidLocalAvatarFilename(fileName)) {
    return null;
  }

  const avatarDir = resolveLocalAvatarDir();
  let realDir: string;
  try {
    const dirStat = await lstat(avatarDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return null;
    realDir = await realpath(avatarDir);
  } catch {
    return null;
  }

  const candidate = path.resolve(realDir, fileName);
  if (!candidate.startsWith(`${realDir}${path.sep}`)) {
    return null;
  }

  let buffer: Buffer;
  try {
    buffer = await readFile(candidate);
  } catch {
    return null;
  }

  const detected = detectImageType(buffer);
  if (!detected) {
    return null;
  }

  return {
    buffer,
    mimeType: detected.mimeType,
  };
}
