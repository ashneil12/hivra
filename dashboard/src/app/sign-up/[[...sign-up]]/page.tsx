import { auth } from "@clerk/nextjs/server";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { FunnelHeader } from "@/components/layout/LandingHeader";
import { authCardAppearance } from "@/components/auth/auth-card-appearance";
import funnelStyles from "@/components/public-site/public-site.module.css";
import { isFreePlanClosed } from "@/lib/billing/free-plan-closure";
import { CONNECTED_SERVER_ELIGIBILITY, HOSTED_COMPUTE_NEEDS_PLAN, HOSTED_COMPUTE_NEEDS_PLAN_SENTENCE } from "@/lib/blog/plan-facts";
import { resolveAuthHomeHref } from "@/lib/desktop-shell";
import { buildAgentLaunchHref } from "@/lib/hivra/launch-navigation";
import { isHivraMemoryEnabled } from "@/lib/memory/flag";
import { safeInternalPath } from "@/lib/safe-internal-path";
import { isLocalAuthMode } from "@/lib/self-host/config";
import HeardAboutSignUp from "./HeardAboutSignUp";
import styles from "./sign-up.module.css";

// Paid sign-ups start on /get-started, which carries the plan through
// checkout. Internal keys (operator/fleet) match the PLANS map.
const PAID_SIGNUP_PLANS = new Set(["operator", "fleet"]);

export default async function SignUpPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>
}) {
  if (isLocalAuthMode()) {
    redirect("/sign-in");
    return null;
  }

  const [resolvedParams, headerStore] = await Promise.all([searchParams, headers()]);
  const rawPlan = typeof resolvedParams?.plan === "string" ? resolvedParams.plan : undefined;
  const plan = rawPlan && PAID_SIGNUP_PLANS.has(rawPlan) ? rawPlan : undefined;

  if (plan) {
    redirect(`/get-started?plan=${plan}`);
  }

  // A new account goes straight to Launch. A free account works with a computer
  // or server the person connects; a computer Hivra Cloud runs needs a paid plan
  // (Launch says so before anything starts, and an agent a link asked for opens
  // its plan). The older reservation links (from=reserve) land here the same way.
  const agentType = typeof resolvedParams?.agentType === "string" ? resolvedParams.agentType : null;
  // The public /memory page sends people here with next=memory; they land on their memory key, not Launch.
  const memoryIntent = resolvedParams?.next === "memory" && isHivraMemoryEnabled();
  const requestedRedirect = memoryIntent ? null : safeInternalPath(resolvedParams?.redirect_url);
  const redirectUrl = memoryIntent ? "/dashboard/memory" : requestedRedirect ?? buildAgentLaunchHref(agentType);

  // Public "start" links come here whether or not the visitor has an account;
  // one who is already signed in goes on to Launch.
  const { userId } = await auth();
  if (userId) {
    redirect(redirectUrl);
  }

  const homeHref = resolveAuthHomeHref(isLocalAuthMode(), headerStore.get("user-agent"));

  return (
    <>
      <FunnelHeader homeHref={homeHref} />
      <main id="main-content" className={funnelStyles.funnelPage} style={{
        display: "grid",
        placeItems: "center",
        padding: "2rem",
        position: "relative"
      }}>
        <div style={{ position: "relative", zIndex: 10, width: "100%", maxWidth: "420px" }}>
          {/* Ash's words for this page (11-reserve.md), then the shared sentence that Hivra runs no free computer
              (21 Oct 2026). /reserve and /reserved are redirects to here. */}
          <div className={styles.intro}>
            <h1>Create your Hivra account.</h1>
            <p>
              Run a supported AI agent on a persistent computer, use a computer without an agent or bring your own
              infrastructure.
            </p>
            <p>{isFreePlanClosed() ? `${HOSTED_COMPUTE_NEEDS_PLAN_SENTENCE} ${CONNECTED_SERVER_ELIGIBILITY}` : HOSTED_COMPUTE_NEEDS_PLAN}</p>
          </div>
          {/* "How did you hear about Hivra?" sits above the card and rides into Clerk (R8). */}
          <HeardAboutSignUp
            fallbackRedirectUrl={redirectUrl}
            {...(requestedRedirect ? {
              forceRedirectUrl: requestedRedirect,
              signInUrl: `/sign-in?redirect_url=${encodeURIComponent(requestedRedirect)}`,
            } : {})}
            appearance={authCardAppearance({
              headerTitle: "serif text-[2.2rem] font-normal text-[var(--ink-black)] leading-none mb-2",
            })}
          />
          <p className={styles.legal}>
            By continuing, you agree to the <a href="/terms" target="_blank" rel="noopener noreferrer">Terms of Service</a> and acknowledge the{" "}
            <a href="/privacy" target="_blank" rel="noopener noreferrer">Privacy Policy</a>.
          </p>
        </div>
      </main>
    </>
  );
}
