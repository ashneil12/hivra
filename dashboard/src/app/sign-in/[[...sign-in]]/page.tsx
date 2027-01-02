import { SignIn } from "@clerk/nextjs";
import { headers } from "next/headers";
import { FunnelHeader } from "@/components/layout/LandingHeader";
import { AUTH_CARD_ELEMENTS, authCardAppearance } from "@/components/auth/auth-card-appearance";
import funnelStyles from "@/components/public-site/public-site.module.css";
import { PLANS, type PlanKey } from "@/lib/subscription";
import { safeInternalPath } from "@/lib/safe-internal-path";
import { resolveAuthHomeHref } from "@/lib/desktop-shell";
import { isLocalAuthMode } from "@/lib/self-host/config";
import { buildAgentLaunchHref, launchProfileForAgentType } from "@/lib/hivra/launch-navigation";
import { buildAgentTypeQuery, resolveWelcomeAgentTypeKey } from "@/lib/welcome-agent-catalog";

function resolveRedirectPath(raw: unknown, requestHost: string | null): string | undefined {
  const direct = safeInternalPath(raw);
  if (direct) return direct;
  if (typeof raw !== "string" || !requestHost || !/^https?:\/\//i.test(raw)) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.host !== requestHost || parsed.username || parsed.password) return undefined;
    return safeInternalPath(`${parsed.pathname}${parsed.search}${parsed.hash}`) ?? undefined;
  } catch {
    return undefined;
  }
}

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>
}) {
  const [resolvedParams, headerStore] = await Promise.all([searchParams, headers()]);
  const planParam = typeof resolvedParams?.plan === "string" ? resolvedParams.plan : undefined;
  const plan = planParam && planParam in PLANS ? (planParam as PlanKey) : undefined;
  const agentTypeParam = typeof resolvedParams?.agentType === "string" ? resolvedParams.agentType : undefined;
  const agentTypeQuery = buildAgentTypeQuery(resolveWelcomeAgentTypeKey(agentTypeParam));
  const requestHost = headerStore.get("x-forwarded-host") ?? headerStore.get("host");
  const requestedRedirect = resolveRedirectPath(resolvedParams?.redirect_url, requestHost);
  // An agent a link asked for opens its plan in Launch. Otherwise Home: it
  // lists a returning owner's agents and computers, and offers Launch to an
  // account that has none yet.
  const agentLaunch = !plan && launchProfileForAgentType(agentTypeParam) ? buildAgentLaunchHref(agentTypeParam) : undefined;
  const redirectUrl = plan
    ? `/get-started/activate?plan=${plan}${agentTypeQuery}`
    : requestedRedirect ?? agentLaunch ?? "/dashboard";
  let signUpUrl = "/sign-up";
  if (plan) {
    signUpUrl = `/get-started?plan=${plan}${agentTypeQuery}`;
  } else if (requestedRedirect && !isLocalAuthMode()) {
    signUpUrl = `/sign-up?redirect_url=${encodeURIComponent(requestedRedirect)}`;
  } else if (agentLaunch) {
    signUpUrl = `/sign-up?agentType=${encodeURIComponent(agentTypeParam ?? "")}`;
  }

  const homeHref = resolveAuthHomeHref(isLocalAuthMode(), headerStore.get("user-agent"));

  return (
    <>
      <FunnelHeader homeHref={homeHref} />
      <div className={`flex flex-col items-center justify-center w-full relative p-4 md:p-8 ${funnelStyles.funnelPage}`}>
        <div className="relative z-10 flex flex-col items-center w-full max-w-md">
          <SignIn
            {...(plan || requestedRedirect || agentLaunch ? { forceRedirectUrl: redirectUrl } : {})}
            fallbackRedirectUrl={redirectUrl}
            signUpUrl={signUpUrl}
            appearance={authCardAppearance({
              headerTitle: "serif text-[2.5rem] font-light text-[var(--ink-black)] leading-none mb-2 text-center",
              headerSubtitle: `${AUTH_CARD_ELEMENTS.headerSubtitle} text-center`,
              formButtonPrimary: `${AUTH_CARD_ELEMENTS.formButtonPrimary} text-center flex justify-center`,
              socialButtonsBlockButton: `${AUTH_CARD_ELEMENTS.socialButtonsBlockButton} flex items-center justify-center`,
              socialButtonsBlockButtonText: `${AUTH_CARD_ELEMENTS.socialButtonsBlockButtonText} text-center flex-1`,
            })}
          />
          <div style={{ marginTop: "3rem", paddingBottom: "3rem" }} className="px-6 flex items-center justify-center w-full gap-6 text-center text-[var(--text-muted)] font-mono text-[10px] uppercase tracking-wider">
            <a href="/terms" target="_blank" rel="noopener noreferrer" className="underline hover:text-[var(--ink-black)] transition-colors py-2">Terms</a>
            <span className="opacity-50">•</span>
            <a href="/privacy" target="_blank" rel="noopener noreferrer" className="underline hover:text-[var(--ink-black)] transition-colors py-2">Privacy</a>
          </div>
        </div>
      </div>
    </>
  );
}
