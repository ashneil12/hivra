export function resolveAppBuildId(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const raw = env.NEXT_PUBLIC_APP_BUILD_ID || env.NEXT_PUBLIC_BUILD_GENERATED_AT || "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "dev") {
    return null;
  }
  return trimmed;
}

export function isNewerAppBuild(
  currentBuildId: string | null,
  serverBuildId: string | null,
): boolean {
  return Boolean(currentBuildId && serverBuildId && currentBuildId !== serverBuildId);
}
