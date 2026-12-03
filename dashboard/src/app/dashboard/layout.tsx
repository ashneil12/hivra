import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { auth, currentUser } from "@clerk/nextjs/server";

import { ClientLayoutWrapper } from "@/components/layout/ClientLayoutWrapper";
import { LocaleProvider } from "@/components/i18n/LocaleProvider";
import { PostHogIdentify } from "@/app/providers/PostHogIdentify";
import { AuthClerkProvider } from "@/components/auth/AuthClerkProvider";
import { LOCALE_COOKIE_NAME, resolveRequestLocale } from "@/lib/i18n-core";
import { isOpsAdminEmailConfigured, isOpsAdminUser, verifiedPrimaryEmailOf } from "@/lib/ops-access";
import { isLocalBridgeEnabled } from "@/lib/local-bridge/flag";
import { detectDesktopPlatformFromHeaders, resolveSidebarDesktopDownload } from "@/lib/desktop/detect-platform";
import { getDesktopDownloads } from "@/lib/public-project-links";

export const metadata: Metadata = {
  title: "Dashboard",
  robots: {
    index: false,
    follow: false,
  },
};

interface CachedLayoutUser {
  id: string | null;
  firstName: string;
  email: string;
  verifiedPrimaryEmail: string | null;
  expiresAt: number;
}

const LAYOUT_USER_CACHE_TTL_MS = 60_000;
const LAYOUT_USER_CACHE_MAX = 500;
const layoutUserCache = new Map<string, CachedLayoutUser>();

async function resolveLayoutUser(
  userId: string | null,
  sessionClaims: Record<string, unknown> | null | undefined,
): Promise<{ id: string | null; firstName: string; email: string; verifiedPrimaryEmail: string | null }> {
  const claimEmail = typeof sessionClaims?.email === "string" ? sessionClaims.email.trim() : "";
  const claimFirstName = typeof sessionClaims?.first_name === "string"
    ? sessionClaims.first_name.trim()
    : typeof sessionClaims?.firstName === "string"
      ? sessionClaims.firstName.trim()
      : "";
  const claimEmailVerified = sessionClaims?.email_verified === true;
  if (userId && claimEmail && (!isOpsAdminEmailConfigured() || claimEmailVerified)) {
    return {
      id: userId,
      firstName: claimFirstName || "Operator",
      email: claimEmail,
      verifiedPrimaryEmail: claimEmailVerified ? claimEmail : null,
    };
  }

  const useCache = Boolean(userId) && process.env.NODE_ENV !== "test";
  const now = Date.now();
  if (useCache && userId) {
    const cached = layoutUserCache.get(userId);
    if (cached && cached.expiresAt > now) {
      return cached;
    }
  }

  const user = await currentUser();
  const resolved = {
    id: user?.id ?? userId,
    firstName: user?.firstName || "Operator",
    email: user?.primaryEmailAddress?.emailAddress || user?.emailAddresses?.[0]?.emailAddress || "",
    verifiedPrimaryEmail: verifiedPrimaryEmailOf(user),
  };

  if (useCache && userId && user) {
    if (layoutUserCache.size >= LAYOUT_USER_CACHE_MAX) {
      for (const [k, v] of layoutUserCache.entries()) {
        if (v.expiresAt <= now) layoutUserCache.delete(k);
      }
      if (layoutUserCache.size >= LAYOUT_USER_CACHE_MAX) {
        const oldestKey = layoutUserCache.keys().next().value;
        if (oldestKey !== undefined) layoutUserCache.delete(oldestKey);
      }
    }
    layoutUserCache.set(userId, { ...resolved, expiresAt: now + LAYOUT_USER_CACHE_TTL_MS });
  }
  return resolved;
}

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const authState = await auth();
  await auth.protect();
  const userId = authState.userId;
  const sessionClaims = (authState as { sessionClaims?: Record<string, unknown> | null }).sessionClaims;
  const [user, cookieStore, headerStore] = await Promise.all([
    resolveLayoutUser(userId, sessionClaims),
    cookies(),
    headers(),
  ]);
  const locale = resolveRequestLocale({
    cookieLocale: cookieStore.get(LOCALE_COOKIE_NAME)?.value,
    acceptLanguage: headerStore.get("accept-language"),
  });
  const userEmail = user.email;
  const showOpsLink = isOpsAdminUser({
    userId: userId || user.id || null,
    email: user.verifiedPrimaryEmail,
  });

  const downloads = getDesktopDownloads();
  const detectedPlatform = detectDesktopPlatformFromHeaders(headerStore);
  const { macDownloadHref, desktopDownload } = resolveSidebarDesktopDownload(downloads, detectedPlatform);

  return (
    <AuthClerkProvider>
      <PostHogIdentify />
      <LocaleProvider initialLocale={locale}>
        <ClientLayoutWrapper
          userName={user.firstName}
          userEmail={userEmail}
          resourceOwnerKey={userId || user.id || undefined}
          showOpsLink={showOpsLink}
          macDownloadHref={macDownloadHref}
          desktopDownload={desktopDownload}
          localBridgeEnabled={isLocalBridgeEnabled()}
        >
          {children}
        </ClientLayoutWrapper>
      </LocaleProvider>
    </AuthClerkProvider>
  );
}
