/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { render, screen, waitFor } from "@testing-library/react";
import { useAuth, useClerk } from "@clerk/nextjs";
import FinishSignIn from "../FinishSignIn";

jest.mock("@clerk/nextjs", () => ({ useAuth: jest.fn(), useClerk: jest.fn() }));

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));

const create = jest.fn();
const signOut = jest.fn();
const setActive = jest.fn();

function clerkLoaded(session: unknown = null) {
  jest.mocked(useClerk).mockReturnValue({
    loaded: true,
    session,
    signOut,
    setActive,
    client: { signIn: { create } },
  } as never);
}

beforeEach(() => {
  mockPush.mockClear();
  jest.mocked(useAuth).mockReturnValue({ isLoaded: true } as never);
  create.mockResolvedValue({ status: "complete", createdSessionId: "sess_new" });
  signOut.mockResolvedValue(undefined);
  setActive.mockResolvedValue(undefined);
  clerkLoaded();
});

it("waits for Clerk's loaded auth state before activating the ticket", async () => {
  jest.mocked(useAuth).mockReturnValue({ isLoaded: false } as never);
  const { rerender } = render(<FinishSignIn ticket="ticket_123" />);

  expect(create).not.toHaveBeenCalled();

  jest.mocked(useAuth).mockReturnValue({ isLoaded: true } as never);
  rerender(<FinishSignIn ticket="ticket_123" />);

  await waitFor(() => expect(create).toHaveBeenCalledWith({ strategy: "ticket", ticket: "ticket_123" }));
});

it("activates the ticket session through Clerk's decorated navigation", async () => {
  render(<FinishSignIn ticket="ticket_123" />);

  await waitFor(() => expect(create).toHaveBeenCalledWith({ strategy: "ticket", ticket: "ticket_123" }));
  await waitFor(() => expect(setActive).toHaveBeenCalledTimes(1));
  const params = setActive.mock.calls[0][0] as {
    session?: string;
    navigate?: (input: { session: unknown; decorateUrl: (url: string) => string }) => void;
  };
  expect(params.session).toBe("sess_new");
  expect(params.navigate).toEqual(expect.any(Function));

  const decorateUrl = jest.fn((url: string) => `decorated:${url}`);
  const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
  try {
    params.navigate?.({ session: {}, decorateUrl });
  } finally {
    consoleError.mockRestore();
  }
  expect(decorateUrl).toHaveBeenCalledWith("/dashboard");
  expect(screen.queryByText("That sign-in link has expired")).not.toBeInTheDocument();
});

it("keeps Clerk's undecorated dashboard navigation inside the active ticket session with full-document navigation", async () => {
  const navigateMock = jest.fn();
  render(<FinishSignIn ticket="ticket_123" onNavigate={navigateMock} />);

  await waitFor(() => expect(setActive).toHaveBeenCalledTimes(1));
  const params = setActive.mock.calls[0][0] as {
    navigate?: (input: { session: unknown; decorateUrl: (url: string) => string }) => void;
  };
  params.navigate?.({ session: {}, decorateUrl: (url) => url });

  expect(navigateMock).toHaveBeenCalledWith("/dashboard");
  expect(mockPush).not.toHaveBeenCalled();
});

it.each([
  ["javascript: URL", "javascript:alert(1)"],
  ["protocol-relative URL", "//evil.example/phish"],
  ["backslash-relative URL", "/\\evil.example/phish"],
  ["dot-segment protocol-relative bypass", "/a/..//evil.example/phish"],
  ["untrusted https:// host", "https://evil.example/phish"],
  ["public-suffix clerk spoof", "https://accounts.co.uk/evil"],
  ["unconfigured wildcard hivra subdomain", "https://evil.hivra.cloud/phish"],
  ["unconfigured wildcard clerk.accounts.dev host", "https://evil.clerk.accounts.dev/phish"],
  ["cross-origin http:// URL", "http://evil.example/dashboard"],
  ["userinfo https:// URL", "https://user:pass@hivra.cloud/dashboard"],
])("rejects unsafe Clerk redirect destination (%s) and falls back to /dashboard", async (_label, badUrl) => {
  const navigateMock = jest.fn();
  render(<FinishSignIn ticket="ticket_123" onNavigate={navigateMock} />);

  await waitFor(() => expect(setActive).toHaveBeenCalledTimes(1));
  const params = setActive.mock.calls[0][0] as {
    navigate?: (input: { session: unknown; decorateUrl: (url: string) => string }) => void;
  };
  params.navigate?.({ session: {}, decorateUrl: () => badUrl });

  expect(navigateMock).toHaveBeenCalledWith("/dashboard");
  expect(mockPush).not.toHaveBeenCalled();
});

it("allows trusted Clerk FAPI https:// handshake URLs during Clerk finish", async () => {
  const navigateMock = jest.fn();
  render(<FinishSignIn ticket="ticket_123" onNavigate={navigateMock} />);

  await waitFor(() => expect(setActive).toHaveBeenCalledTimes(1));
  const params = setActive.mock.calls[0][0] as {
    navigate?: (input: { session: unknown; decorateUrl: (url: string) => string }) => void;
  };
  params.navigate?.({
    session: {},
    decorateUrl: () => "https://clerk.hivra.cloud/v1/client/handshake?redirect=%2Fdashboard",
  });

  expect(navigateMock).toHaveBeenCalledWith(
    "https://clerk.hivra.cloud/v1/client/handshake?redirect=%2Fdashboard",
  );
  expect(mockPush).not.toHaveBeenCalled();
});

it("decodes NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY host, accepts that exact host, rejects other clerk.accounts.dev hosts, and scrubs the Clerk finish URL", async () => {
  const originalKey = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
  process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = `pk_test_${Buffer.from("team-preview.clerk.accounts.dev$").toString("base64")}`;
  window.history.replaceState({}, "", "/desktop/finish?ticket=ticket_secret_123");
  try {
    const navigateMock = jest.fn();
    render(<FinishSignIn ticket="ticket_secret_123" onNavigate={navigateMock} />);

    await waitFor(() => expect(setActive).toHaveBeenCalledTimes(1));
    expect(window.location.pathname).toBe("/desktop/finish");
    expect(window.location.search).toBe("");
    const params = setActive.mock.calls[0][0] as {
      navigate?: (input: { session: unknown; decorateUrl: (url: string) => string }) => void;
    };
    params.navigate?.({
      session: {},
      decorateUrl: () => "https://team-preview.clerk.accounts.dev/v1/client/handshake?redirect=%2Fdashboard",
    });
    expect(navigateMock).toHaveBeenCalledWith(
      "https://team-preview.clerk.accounts.dev/v1/client/handshake?redirect=%2Fdashboard",
    );

    navigateMock.mockClear();
    params.navigate?.({
      session: {},
      decorateUrl: () => "https://other-team.clerk.accounts.dev/v1/client/handshake",
    });
    expect(navigateMock).toHaveBeenCalledWith("/dashboard");
  } finally {
    if (originalKey == null) delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
    else process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = originalKey;
    window.history.replaceState({}, "", "/");
  }
});

it("signs out an existing web-view session without triggering afterSignOutUrl redirect before using the ticket", async () => {
  clerkLoaded({ id: "sess_old" });
  render(<FinishSignIn ticket="ticket_123" />);

  await waitFor(() => expect(setActive).toHaveBeenCalled());
  expect(signOut).toHaveBeenCalledTimes(1);
  expect(signOut).toHaveBeenCalledWith(expect.any(Function));
  expect(signOut.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]);
});

it.each([
  ["an incomplete attempt", { status: "needs_identifier", createdSessionId: null }],
  ["a missing session id", { status: "complete", createdSessionId: null }],
])("shows the expired-link recovery for %s", async (_name, attempt) => {
  create.mockResolvedValue(attempt);
  render(<FinishSignIn ticket="ticket_123" />);

  expect(await screen.findByRole("heading", { name: "That sign-in link has expired" })).toBeInTheDocument();
  expect(setActive).not.toHaveBeenCalled();
  expect(screen.getByRole("link", { name: "Sign in here instead" })).toHaveAttribute("href", "/sign-in");
});

it("shows the expired-link recovery when the ticket exchange fails", async () => {
  create.mockRejectedValue(new Error("invalid ticket"));
  render(<FinishSignIn ticket="ticket_123" />);

  expect(await screen.findByRole("heading", { name: "That sign-in link has expired" })).toBeInTheDocument();
  expect(setActive).not.toHaveBeenCalled();
});
