/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";

import SignInPage from "../page";

const mockSignIn = jest.fn();
const mockHeaders = jest.fn(async () => new Headers({ host: "hivra.cloud" }));

jest.mock("next/headers", () => ({
  headers: () => mockHeaders(),
}));

jest.mock("@clerk/nextjs", () => ({
  SignIn: (props: Record<string, unknown>) => {
    mockSignIn(props);
    return <div data-testid="mock-sign-in">Sign In</div>;
  },
}));

describe("SignInPage", () => {
  const originalAuthMode = process.env.HIVRA_AUTH_MODE;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.HIVRA_AUTH_MODE;
    mockHeaders.mockResolvedValue(new Headers({ host: "hivra.cloud" }));
  });

  afterAll(() => {
    if (originalAuthMode === undefined) delete process.env.HIVRA_AUTH_MODE;
    else process.env.HIVRA_AUTH_MODE = originalAuthMode;
  });

  it("does not render a back button that navigates away from auth", async () => {
    const page = await SignInPage({
      searchParams: Promise.resolve({}),
    });

    render(page);

    expect(screen.queryByText(/back to entry/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /back/i })).not.toBeInTheDocument();
  });

  it("returns plan-intent sign-ins to activation instead of the generic welcome page", async () => {
    const page = await SignInPage({
      searchParams: Promise.resolve({ plan: "fleet" }),
    });

    render(page);

    expect(mockSignIn).toHaveBeenCalled();
    expect(mockSignIn.mock.calls[0][0]).toMatchObject({
      forceRedirectUrl: "/get-started/activate?plan=fleet",
      fallbackRedirectUrl: "/get-started/activate?plan=fleet",
      signUpUrl: "/get-started?plan=fleet",
    });
  });

  it("preserves first-agent intent through plan sign-in redirects", async () => {
    const page = await SignInPage({
      searchParams: Promise.resolve({ plan: "operator", agentType: "claude-code" }),
    });

    render(page);

    expect(mockSignIn.mock.calls[0][0]).toMatchObject({
      forceRedirectUrl: "/get-started/activate?plan=operator&agentType=claude-code",
      fallbackRedirectUrl: "/get-started/activate?plan=operator&agentType=claude-code",
      signUpUrl: "/get-started?plan=operator&agentType=claude-code",
    });
  });

  it("returns a hosted sign-in to Home, never the retired welcome flow", async () => {
    render(await SignInPage({ searchParams: Promise.resolve({}) }));

    expect(mockSignIn.mock.calls[0][0]).toMatchObject({
      fallbackRedirectUrl: "/dashboard",
      signUpUrl: "/sign-up",
    });
    expect(mockSignIn.mock.calls[0][0]).not.toHaveProperty("forceRedirectUrl");
  });

  it("opens the agent a link asked for in Launch, through sign-in or sign-up", async () => {
    render(await SignInPage({ searchParams: Promise.resolve({ agentType: "codex" }) }));

    expect(mockSignIn.mock.calls[0][0]).toMatchObject({
      forceRedirectUrl: "/dashboard/launch?kind=agent&start=1&profile=codex",
      fallbackRedirectUrl: "/dashboard/launch?kind=agent&start=1&profile=codex",
      signUpUrl: "/sign-up?agentType=codex",
    });
  });

  it("links the funnel brand home on hosted sign-in", async () => {
    render(await SignInPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByRole("link", { name: "Hivra home" })).toHaveAttribute("href", "/");
  });

  it("does not offer a home link that loops back to sign-in under local auth", async () => {
    process.env.HIVRA_AUTH_MODE = "local";
    render(await SignInPage({ searchParams: Promise.resolve({}) }));
    expect(screen.queryByRole("link", { name: "Hivra home" })).not.toBeInTheDocument();
    expect(screen.getByText("Hivra")).toBeInTheDocument();
  });

  it("returns self-hosted operators to the control plane instead of legacy onboarding", async () => {
    process.env.HIVRA_AUTH_MODE = "local";
    const page = await SignInPage({ searchParams: Promise.resolve({}) });

    render(page);

    expect(mockSignIn.mock.calls[0][0]).toMatchObject({
      fallbackRedirectUrl: "/dashboard",
    });
    expect(mockSignIn.mock.calls[0][0]).not.toHaveProperty("forceRedirectUrl");
  });

  it("preserves a safe deep link through sign in", async () => {
    process.env.HIVRA_AUTH_MODE = "local";
    const page = await SignInPage({
      searchParams: Promise.resolve({ redirect_url: "/dashboard/computers?launch=1" }),
    });

    render(page);

    expect(mockSignIn.mock.calls[0][0]).toMatchObject({
      forceRedirectUrl: "/dashboard/computers?launch=1",
      fallbackRedirectUrl: "/dashboard/computers?launch=1",
    });
  });

  it("passes the complete Venice Claim return path to Clerk", async () => {
    const returnPath = "/dashboard/launch?agent=hermes&inference=venice&ref=venice&code=VENICE";
    render(await SignInPage({ searchParams: Promise.resolve({ redirect_url: returnPath }) }));

    expect(mockSignIn.mock.calls[0][0]).toMatchObject({
      forceRedirectUrl: returnPath,
      fallbackRedirectUrl: returnPath,
      signUpUrl: `/sign-up?redirect_url=${encodeURIComponent(returnPath)}`,
    });
  });

  it("does not force a return URL over Clerk's hosted Venice redirect", async () => {
    const redirectUrl = "https://canary.example.test/dashboard/launch?agent=hermes&inference=venice&ref=venice&code=VENICE";
    render(await SignInPage({ searchParams: Promise.resolve({ redirect_url: redirectUrl }) }));

    expect(mockSignIn.mock.calls[0][0]).toMatchObject({ fallbackRedirectUrl: "/dashboard" });
    expect(mockSignIn.mock.calls[0][0]).not.toHaveProperty("forceRedirectUrl");
  });

  it("preserves a same-origin Clerk redirect_url into signUpUrl so new visitors keep their chosen agent", async () => {
    const returnPath = "/dashboard/launch?kind=agent&start=1&profile=codex";
    render(await SignInPage({
      searchParams: Promise.resolve({ redirect_url: `https://hivra.cloud${returnPath}` }),
    }));

    expect(mockSignIn.mock.calls[0][0]).toMatchObject({
      forceRedirectUrl: returnPath,
      fallbackRedirectUrl: returnPath,
      signUpUrl: `/sign-up?redirect_url=${encodeURIComponent(returnPath)}`,
    });
  });

  it("rejects cross-origin absolute redirect_url values", async () => {
    render(await SignInPage({
      searchParams: Promise.resolve({ redirect_url: "https://attacker.example/dashboard/launch" }),
    }));

    expect(mockSignIn.mock.calls[0][0]).toMatchObject({
      fallbackRedirectUrl: "/dashboard",
      signUpUrl: "/sign-up",
    });
    expect(mockSignIn.mock.calls[0][0]).not.toHaveProperty("forceRedirectUrl");
  });

  it.each([
    ["a backslash after the leading slash", "/\\attacker.example"],
    ["an encoded backslash", "/%5Cattacker.example"],
    ["a literal tab after the leading slash", "/\t/attacker.example"],
    ["an encoded tab", "/%09/attacker.example"],
    ["an encoded newline", "/%0A/attacker.example"],
    ["an encoded protocol-relative prefix", "/%2F%2Fattacker.example"],
    ["a dot segment before a protocol-relative prefix", "/.//attacker.example"],
    ["an encoded dot segment before a protocol-relative prefix", "/%2e//attacker.example"],
    ["a double-dot segment before a protocol-relative prefix", "/..//attacker.example"],
    ["a double-dot segment after a dashboard path", "/dashboard/..//attacker.example"],
  ])("does not send sign-in to a redirect using %s", async (_label, redirectUrl) => {
    process.env.HIVRA_AUTH_MODE = "local";
    render(await SignInPage({ searchParams: Promise.resolve({ redirect_url: redirectUrl }) }));

    expect(mockSignIn.mock.calls[0][0]).toMatchObject({
      fallbackRedirectUrl: "/dashboard",
    });
    expect(mockSignIn.mock.calls[0][0]).not.toHaveProperty("forceRedirectUrl");
  });

  it("keeps a wake return target through sign in", async () => {
    render(await SignInPage({
      searchParams: Promise.resolve({ redirect_url: "/wake/33333333-3333-4333-8333-333333333333" }),
    }));

    expect(mockSignIn.mock.calls[0][0]).toMatchObject({
      forceRedirectUrl: "/wake/33333333-3333-4333-8333-333333333333",
      fallbackRedirectUrl: "/wake/33333333-3333-4333-8333-333333333333",
    });
  });

  it("rejects external redirect targets", async () => {
    process.env.HIVRA_AUTH_MODE = "local";
    const page = await SignInPage({
      searchParams: Promise.resolve({ redirect_url: "//attacker.example" }),
    });

    render(page);

    expect(mockSignIn.mock.calls[0][0]).toMatchObject({
      fallbackRedirectUrl: "/dashboard",
    });
    expect(mockSignIn.mock.calls[0][0]).not.toHaveProperty("forceRedirectUrl");
  });

  it("keeps a Hivra home bar above the form and lets Clerk use the full column", async () => {
    const page = await SignInPage({ searchParams: Promise.resolve({}) });

    render(page);

    expect(screen.getByRole("link", { name: "Hivra home" })).toHaveAttribute("href", "/");
    expect(mockSignIn.mock.calls[0][0].appearance.elements).toMatchObject({
      rootBox: "w-full",
      cardBox: "w-full max-w-full",
    });
  });

  it("themes the Clerk card from tokens, so it stays legible in dark mode", async () => {
    render(await SignInPage({ searchParams: Promise.resolve({}) }));
    const { elements, variables } = mockSignIn.mock.calls[0][0].appearance;
    expect(variables).toMatchObject({
      colorBackground: "var(--hg-glass-strong)",
      colorForeground: "var(--hg-text)",
      colorPrimaryForeground: "var(--hg-on-accent)",
    });
    expect(variables).not.toHaveProperty("colorText");
    expect(JSON.stringify(elements)).not.toMatch(/bg-white|text-white|bg-black/);
    expect(elements.formButtonPrimary).toMatch(/text-\[var\(--hg-on-accent\)\].*text-center flex justify-center/);
  });

  it("marks the funnel bar as web chrome that a desktop app replaces", async () => {
    render(await SignInPage({ searchParams: Promise.resolve({}) }));
    const bar = screen.getByRole("link", { name: "Hivra home" }).closest("header");
    expect(bar).toHaveAttribute("data-web-chrome");
  });

  it("hides the marketing home link inside desktop WebViews", async () => {
    mockHeaders.mockResolvedValueOnce(
      new Headers({
        host: "hivra.cloud",
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 HivraDesktop/0.3.0",
      })
    );
    render(await SignInPage({ searchParams: Promise.resolve({}) }));
    expect(screen.queryByRole("link", { name: "Hivra home" })).not.toBeInTheDocument();
  });

});
