import type { Metadata } from "next";
import { headers } from "next/headers";
import PublicSite from "@/components/public-site/PublicSite";
import { detectDesktopPlatformFromHeaders } from "@/lib/desktop/detect-platform";
import { absoluteTitle, buildWebsiteMetadata } from "@/lib/metadata";
import { paidKvmSleepAvailable } from "@/lib/hivra/paid-kvm-sleep-availability";
import editorial from "../../components/public-editorial/secondary-site.module.css";
import DownloadPage from "./DownloadPage";

// The finished browser title from the website pack, so it skips the layout's " | Hivra" suffix (absoluteTitle).
const TITLE = "Download Hivra | Desktop Availability";
const DESCRIPTION = "Find Hivra desktop downloads, system requirements, and browser access.";

// buildWebsiteMetadata sets only canonical, Open Graph and Twitter fields, so the
// page title and description must be set here or the site defaults show instead.
export const metadata: Metadata = {
  title: absoluteTitle(TITLE),
  description: DESCRIPTION,
  ...buildWebsiteMetadata({ path: "/download", title: TITLE, description: DESCRIPTION }),
};

export const dynamic = "force-dynamic";

export default async function DownloadRoute() {
  const [paidSleep, headerStore] = await Promise.all([paidKvmSleepAvailable(), headers()]);
  const detectedPlatform = detectDesktopPlatformFromHeaders(headerStore);
  return (
    <PublicSite className={editorial.page} data-page="download">
      <DownloadPage paidSleep={paidSleep} detectedPlatform={detectedPlatform} />
    </PublicSite>
  );
}
