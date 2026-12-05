"use client";

import {
  createContext,
  type FormEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

import { safeInternalPath } from "@/lib/safe-internal-path";

interface LocalUser {
  createdAt: Date;
  emailAddresses: Array<{ emailAddress: string; id: string }>;
  firstName: string;
  fullName: string;
  id: string;
  lastName: null;
  lastSignInAt: Date;
  primaryEmailAddress: { emailAddress: string; id: string };
}

interface LocalAuthContextValue {
  accessToken: string | null;
  isLoaded: boolean;
  user: LocalUser | null;
}

const LocalAuthContext = createContext<LocalAuthContextValue>({
  accessToken: null,
  isLoaded: false,
  user: null,
});

function parseUser(value: unknown): LocalUser | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.id !== "string" || typeof candidate.firstName !== "string") return null;
  const emails = Array.isArray(candidate.emailAddresses) ? candidate.emailAddresses : [];
  const primary = candidate.primaryEmailAddress;
  if (!primary || typeof primary !== "object") return null;
  return {
    ...(candidate as unknown as LocalUser),
    createdAt: new Date(typeof candidate.createdAt === "string" ? candidate.createdAt : 0),
    lastSignInAt: new Date(typeof candidate.lastSignInAt === "string" ? candidate.lastSignInAt : Date.now()),
    emailAddresses: emails as LocalUser["emailAddresses"],
    primaryEmailAddress: primary as LocalUser["primaryEmailAddress"],
  };
}

export function ClerkProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<LocalAuthContextValue>({
    accessToken: null,
    isLoaded: false,
    user: null,
  });

  useEffect(() => {
    let cancelled = false;
    fetch("/api/self-host/auth/session", { cache: "no-store" })
      .then(async (response) => {
        const body = await response.json().catch(() => ({}));
        if (cancelled) return;
        setState({
          accessToken: response.ok && typeof body.accessToken === "string" ? body.accessToken : null,
          isLoaded: true,
          user: response.ok ? parseUser(body.user) : null,
        });
      })
      .catch(() => {
        if (!cancelled) setState({ accessToken: null, isLoaded: true, user: null });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return <LocalAuthContext.Provider value={state}>{children}</LocalAuthContext.Provider>;
}

export function useUser() {
  const state = useContext(LocalAuthContext);
  return {
    isLoaded: state.isLoaded,
    isSignedIn: Boolean(state.user),
    user: state.user,
  };
}

export function useAuth() {
  const state = useContext(LocalAuthContext);
  return {
    getToken: async () => state.accessToken,
    isLoaded: state.isLoaded,
    isSignedIn: Boolean(state.user),
    sessionId: state.user ? "hivra-local-session" : null,
    userId: state.user?.id ?? null,
  };
}

export function useSession() {
  const state = useContext(LocalAuthContext);
  const getToken = useCallback(async () => state.accessToken, [state.accessToken]);
  const session = useMemo(
    () => state.user ? { id: "hivra-local-session", getToken } : null,
    [getToken, state.user],
  );
  return {
    isLoaded: state.isLoaded,
    isSignedIn: Boolean(state.user),
    session,
  };
}

/**
 * The desktop app's ticket sign-in (app/desktop/finish) is a hosted-only
 * flow: a self-hosted install signs in with its local operator account, so
 * this stand-in is never loaded and never signs anyone in.
 */
export function useClerk() {
  return {
    loaded: false,
    session: null,
    client: null,
    signOut: async () => {},
    setActive: async () => {},
  };
}

/**
 * Clerk's useReverification retries a request after its "confirm it's you"
 * dialog. A local operator has no such dialog, and the server shim answers
 * that check for any signed-in operator, so requests go straight through.
 */
export function useReverification<Fetcher extends (...args: never[]) => unknown>(fetcher: Fetcher): Fetcher {
  return fetcher;
}

function safeRedirect(value: unknown, fallback: string): string {
  return safeInternalPath(value) ?? fallback;
}

function LocalOperatorSignIn(props: Record<string, unknown>) {
  const [mode, setMode] = useState<"signin" | "setup">("signin");
  const [setupCodeRequired, setSetupCodeRequired] = useState(false);
  const [setupCode, setSetupCode] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/self-host/auth/setup", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) return;
        const body = await response.json().catch(() => ({}));
        if (!cancelled && body?.needsSetup === true) {
          setMode("setup");
          setSetupCodeRequired(body?.setupCodeRequired === true);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);

    if (mode === "setup") {
      if (password.length < 12) {
        setError("Password must contain at least 12 characters.");
        return;
      }
      if (password !== confirmPassword) {
        setError("Passwords do not match.");
        return;
      }
    }

    setSubmitting(true);
    try {
      const endpoint = mode === "setup" ? "/api/self-host/auth/setup" : "/api/self-host/auth/login";
      const payload =
        mode === "setup"
          ? { name, email, password, ...(setupCodeRequired ? { setupCode } : {}) }
          : { email, password };
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (mode === "signin" && body?.needsSetup === true) {
          setMode("setup");
          if (typeof body?.setupCodeRequired === "boolean") {
            setSetupCodeRequired(body.setupCodeRequired);
          }
          setError("Create your local operator account to finish setup.");
          return;
        }
        setError(typeof body.error === "string" ? body.error : mode === "setup" ? "Setup failed." : "Sign in failed.");
        return;
      }
      window.location.assign(
        safeRedirect(props.forceRedirectUrl ?? props.fallbackRedirectUrl, "/dashboard"),
      );
    } catch {
      setError("Could not reach this Hivra installation.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form
      onSubmit={submit}
      style={{
        width: "100%",
        border: "1px solid var(--hg-stroke)",
        borderRadius: "var(--hg-radius-xl)",
        background: "var(--hg-glass-strong)",
        backdropFilter: "blur(var(--hg-glass-blur)) saturate(1.3)",
        WebkitBackdropFilter: "blur(var(--hg-glass-blur)) saturate(1.3)",
        boxShadow: "var(--hg-shadow-lg)",
        padding: "2rem",
      }}
    >
      <p style={{ fontSize: 11, fontWeight: 600, letterSpacing: "0.05em", textTransform: "uppercase", color: "var(--hg-text-3)", marginBottom: 12 }}>
        Independent Hivra
      </p>
      <h1 className="serif" style={{ fontSize: "2.35rem", lineHeight: 1, marginBottom: 10 }}>
        {mode === "setup" ? "Create your Hivra operator." : "Open local Hivra."}
      </h1>
      <p style={{ color: "var(--text-secondary)", fontSize: 13, lineHeight: 1.6, marginBottom: 24 }}>
        {mode === "setup"
          ? "Set up the single operator account for this self-hosted installation. Credentials are hashed and stored only on this server."
          : "Use the local operator created during setup. This is not a Hivra Cloud account, and the credentials stay on this installation."}
      </p>
      {mode === "setup" && setupCodeRequired ? (
        <>
          <label className="mono" htmlFor="hivra-local-setup-code" style={{ display: "block", fontSize: 9, letterSpacing: "0.14em", textTransform: "uppercase", marginBottom: 7 }}>
            Setup code
          </label>
          <input
            id="hivra-local-setup-code"
            name="setupCode"
            type="text"
            autoComplete="one-time-code"
            placeholder="XXXX-XXXX-XXXX"
            required
            value={setupCode}
            onChange={(event) => setSetupCode(event.target.value)}
            style={{ width: "100%", border: "1px solid var(--etched-border)", background: "transparent", padding: "12px 14px", marginBottom: 6, fontFamily: "monospace", letterSpacing: "0.08em" }}
          />
          <p style={{ color: "var(--text-secondary)", fontSize: 11, margin: "0 0 18px" }}>
            Run <code>hivra-panel setup-code</code> on your server.
          </p>
        </>
      ) : null}
      {mode === "setup" ? (
        <>
          <label className="mono" htmlFor="hivra-local-name" style={{ display: "block", fontSize: 9, letterSpacing: "0.14em", textTransform: "uppercase", marginBottom: 7 }}>
            Operator name
          </label>
          <input
            id="hivra-local-name"
            name="name"
            type="text"
            autoComplete="name"
            required
            value={name}
            onChange={(event) => setName(event.target.value)}
            style={{ width: "100%", border: "1px solid var(--etched-border)", background: "transparent", padding: "12px 14px", marginBottom: 18 }}
          />
        </>
      ) : null}
      <label className="mono" htmlFor="hivra-local-email" style={{ display: "block", fontSize: 9, letterSpacing: "0.14em", textTransform: "uppercase", marginBottom: 7 }}>
        Operator email
      </label>
      <input
        id="hivra-local-email"
        name="email"
        type="email"
        autoComplete="username"
        required
        value={email}
        onChange={(event) => setEmail(event.target.value)}
        style={{ width: "100%", border: "1px solid var(--hg-stroke-strong)", borderRadius: "var(--hg-radius-md)", background: "var(--hg-fill-1)", padding: "12px 14px", marginBottom: 18 }}
      />
      <label className="mono" htmlFor="hivra-local-password" style={{ display: "block", fontSize: 9, letterSpacing: "0.14em", textTransform: "uppercase", marginBottom: 7 }}>
        {mode === "setup" ? "Password (12+ characters)" : "Password"}
      </label>
      <input
        id="hivra-local-password"
        name="password"
        type="password"
        autoComplete={mode === "setup" ? "new-password" : "current-password"}
        required
        minLength={mode === "setup" ? 12 : undefined}
        value={password}
        onChange={(event) => setPassword(event.target.value)}
        style={{ width: "100%", border: "1px solid var(--hg-stroke-strong)", borderRadius: "var(--hg-radius-md)", background: "var(--hg-fill-1)", padding: "12px 14px", marginBottom: 18 }}
      />
      {mode === "setup" ? (
        <>
          <label className="mono" htmlFor="hivra-local-confirm-password" style={{ display: "block", fontSize: 9, letterSpacing: "0.14em", textTransform: "uppercase", marginBottom: 7 }}>
            Confirm password
          </label>
          <input
            id="hivra-local-confirm-password"
            name="confirmPassword"
            type="password"
            autoComplete="new-password"
            required
            minLength={12}
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
            style={{ width: "100%", border: "1px solid var(--etched-border)", background: "transparent", padding: "12px 14px", marginBottom: 18 }}
          />
        </>
      ) : null}
      {error ? <p role="alert" style={{ color: "var(--red)", fontSize: 12, marginBottom: 14 }}>{error}</p> : null}
      <button
        type="submit"
        disabled={submitting}
        style={{ width: "100%", border: 0, borderRadius: "var(--hg-radius-md)", background: "var(--hg-accent)", color: "var(--hg-on-accent)", padding: "13px 18px", fontSize: 14, fontWeight: 600, cursor: submitting ? "wait" : "pointer", opacity: submitting ? 0.7 : 1 }}
      >
        {submitting
          ? (mode === "setup" ? "Creating operator…" : "Signing in…")
          : (mode === "setup" ? "Create operator & open Hivra" : "Open command center")}
      </button>
      {mode === "signin" ? (
        <p style={{ color: "var(--text-secondary)", fontSize: 11, lineHeight: 1.55, margin: "16px 0 0" }}>
          New installation? Finish setup in the Hivra app, or run the self-host setup command from your clone first.
        </p>
      ) : null}
    </form>
  );
}

export function SignIn(props: Record<string, unknown>) {
  return <LocalOperatorSignIn {...props} />;
}

export function SignUp(props: Record<string, unknown>) {
  return <LocalOperatorSignIn {...props} fallbackRedirectUrl={props.fallbackRedirectUrl ?? "/dashboard"} />;
}

export function UserButton() {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      title="Sign out"
      aria-label="Sign out"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        await fetch("/api/self-host/auth/logout", { method: "POST" }).catch(() => undefined);
        window.location.assign("/sign-in");
      }}
      style={{
        width: 30,
        height: 30,
        borderRadius: "50%",
        border: "1px solid var(--etched-border)",
        background: "var(--ink-black)",
        color: "white",
        fontSize: 11,
        fontWeight: 700,
        cursor: busy ? "wait" : "pointer",
      }}
    >
      H
    </button>
  );
}
