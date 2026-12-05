import { auth } from "@clerk/nextjs/server";

import { LaunchJourney } from "@/components/launch/LaunchJourney";
import { canCertifyCatalog } from "@/lib/hivra/catalog-certifier-access";
import { claudeSandboxPilot } from "@/lib/hivra/claude-sandbox-pilot";
import { managedGvisorLaunchAdmittedForUser } from "@/lib/hivra/managed-gvisor-launch-config";
import { preparedProfilesForDeployment } from "@/lib/hivra/prepared-canary-computers";

export const dynamic = "force-dynamic";

export default async function LaunchPage() {
  const { userId } = await auth();
  return <LaunchJourney
    preparedProfiles={preparedProfilesForDeployment()}
    managedLinuxSandboxEligible={managedGvisorLaunchAdmittedForUser(userId)}
    catalogCertifier={canCertifyCatalog(userId)}
    claudeSandboxTargetId={claudeSandboxPilot(userId)?.target}
  />;
}
