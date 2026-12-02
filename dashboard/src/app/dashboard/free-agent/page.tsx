import { auth } from "@clerk/nextjs/server";
import { notFound } from "next/navigation";

import { LiteAgentApp } from "@/components/lite-agent/LiteAgentApp";
import { isCanonicalGitCanaryDeployment } from "@/lib/hivra/canonical-git-canary";
import { readCanaryLiteQaConfig } from "@/lib/lite-agents/canary-qa";
import { isFreeCloudAgentEnabled } from "@/lib/lite-agents/flag";

export const dynamic = "force-dynamic";

export default async function FreeAgentPage() {
  let explicitInference = false;
  const holderOpenOnCanary =
    isFreeCloudAgentEnabled() && process.env.HIVRA_LITE_REQUIRE_ENTITLEMENT === "1";

  if (isCanonicalGitCanaryDeployment() && !holderOpenOnCanary) {
    const { userId } = await auth();
    const config = userId ? await readCanaryLiteQaConfig(userId) : null;
    if (!config) notFound();
    explicitInference = config.explicitInference;
  } else {
    if (!isFreeCloudAgentEnabled()) notFound();
    await auth.protect();
  }

  return (
    <div className="flex flex-1 min-h-0 flex-col w-full">
      <LiteAgentApp explicitInference={explicitInference} />
    </div>
  );
}
