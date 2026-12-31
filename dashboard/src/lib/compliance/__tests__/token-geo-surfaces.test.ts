/**
 * Completeness check for the open-source hivra-cloud/hivra repository:
 * Commercial billing, token-geo, and hosted payment routes live in private
 * ashneil12/hivra-cloud. Every remaining API route in this public repository
 * that mentions a token, wallet, deposit, Bankr or crypto must be classified
 * below so no commercial token-action route can be added here by mistake.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const API = path.resolve(__dirname, "../../../app/api");

function source(route: string) {
  return readFileSync(path.join(API, route, "route.ts"), "utf8");
}

const EVALUATOR_DECIDES_WITHOUT_A_REQUEST = [
  "cron/refresh-token-holdings",
  "cron/refresh-active-deposit-quotes",
];

const NEVER_GATED = [
  "cron/yearly-token-sweep",
  "cron/managed-venice-token-reconciliation",
];

const NOT_A_NEW_TOKEN_ACTION: Record<string, string> = {
  "cron/reconcile-crypto-topups": "Settles crypto top-ups that were already started. Settlement never consults the policy.",
  "internal/billing/crypto/top-up/settle":
    "Settles one crypto top-up that was already started, called by the internal settlement job. Settlement never consults the policy.",
  "cron/refresh-token-tiers":
    "Applies tiers from existing entitlements and holdings. A new qualification row is created only inside the evaluator, and the 1-token base tier is listed as not gated in TOKEN-GEO-POLICY.md.",
  "cron/yearly-token-expiry":
    "Moves existing yearly years to grace and expired, and emails the holder. It starts no payment. The emails send a holder in a listed country to card renewal.",
  "hivra/agents/[id]/bankr-wallet": "An agent's wallet is the user's own Bankr account. TOKEN-GEO-POLICY.md lists agent wallets under Not covered.",
  "hivra/agents/[id]/bankr-wallet/connect": "Connects the user's own Bankr account to an agent. Agent wallets are listed under Not covered.",
  "hivra/agents/[id]/bankr-wallet/set-destination": "Sets where an agent wallet withdraws to. Agent wallets are listed under Not covered, and exits are never gated.",
  "hivra/agents/[id]/bankr-wallet/withdraw": "An agent wallet withdrawal. Agent wallets are listed under Not covered, and exits are never gated.",
  "instances/[id]/bankr-wallet": "An agent's wallet is the user's own Bankr account. TOKEN-GEO-POLICY.md lists agent wallets under Not covered.",
  "instances/[id]/bankr-wallet/connect": "Connects the user's own Bankr account to an agent. Agent wallets are listed under Not covered.",
  "instances/[id]/bankr-wallet/withdraw": "An agent wallet withdrawal. Agent wallets are listed under Not covered, and exits are never gated.",
  "instances/[id]/bankr-wallet/withdraw-destination": "Sets where an agent wallet withdraws to. Agent wallets are listed under Not covered, and exits are never gated.",
  "hivra/agents": "Creates and lists agents. It names Bankr only to seed the Bankr skill suite onto the agent's computer.",
  "hivra/agents/[id]": "Reads and manages one agent. It names Bankr only to seed skills and to reconcile the agent's wallet settings.",
  "hivra/agents/[id]/skills/install": "Installs a skill on an agent's computer. It starts no payment.",
  "hivra/templates/shared/[token]": "The [token] in the path is a share link, not a crypto token.",
  "infrastructure/connections/[id]/digitalocean/token": "A cloud provider API token for the user's own infrastructure account, not a crypto token.",
  "infrastructure/connections/[id]/digitalocean/token-expiry": "A cloud provider API token for the user's own infrastructure account, not a crypto token.",
  "infrastructure/connections/[id]/hetzner-cloud/token": "A cloud provider API token for the user's own infrastructure account, not a crypto token.",
  "mobile/push-tokens": "A push notification device token, not a crypto token.",
  "agent-network/brain/token": "Exchanges an Ed25519 challenge signature for a short-lived shared-memory gateway bearer token, not a crypto token.",
  "infrastructure/lan-hosts/claim-token": "Issues a short-lived single-use HTTPS pairing credential for a spare-laptop Host Node, not a crypto token.",
  "v1/tools/[slug]": "OpenAPI v1 tool runner; forwards caller auth/host headers and has no crypto/token-holding action.",
  "oauth/token": "OAuth 2.1 PKCE bearer token exchange for remote MCP clients, not a crypto token.",
};

function routeDirectories(dir: string = API, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "__tests__") continue;
    const child = path.join(dir, entry.name);
    if (existsSync(path.join(child, "route.ts"))) found.push(path.relative(API, child));
    routeDirectories(child, found);
  }
  return found;
}

const TOKEN_PATH = /token|wallet|deposit|bankr|crypto|hermesos|conversion|convert/i;
const TOKEN_SOURCE =
  /@\/lib\/billing\/(?:token-|yearly-|managed-venice-token|wallet-verification|deposit-quotes|bankr-|crypto-)|yearly-token|token-geo|hivra-token|bankr/i;

function tokenRoutes(): string[] {
  return routeDirectories()
    .filter((route) => TOKEN_PATH.test(route) || TOKEN_SOURCE.test(source(route)))
    .sort();
}

describe("token geo-policy surfaces (public core repo)", () => {
  it("contains no commercial billing or token-geo routes", () => {
    expect(existsSync(path.join(API, "billing"))).toBe(false);
    expect(existsSync(path.join(API, "token-geo"))).toBe(false);
  });

  it.each(EVALUATOR_DECIDES_WITHOUT_A_REQUEST)("%s leaves a new qualification to the evaluator", (route) => {
    const text = source(route);
    expect(text).toContain("evaluateAndRecordTokenTierEligibility");
    expect(text).not.toMatch(/token-geo|x-vercel-ip-country|tokenGeo/);
  });

  it.each(NEVER_GATED)("%s never consults the token geo-policy", (route) => {
    expect(source(route)).not.toMatch(/token-geo|x-vercel-ip-country/);
  });

  it.each(Object.keys(NOT_A_NEW_TOKEN_ACTION))("%s is not a new token action and never consults the policy", (route) => {
    expect(source(route)).not.toMatch(/token-geo|x-vercel-ip-country/);
  });
});

describe("every remaining token-pattern route is classified", () => {
  const classified = new Map<string, string[]>();
  const lists: Array<[string, readonly string[]]> = [
    ["EVALUATOR_DECIDES_WITHOUT_A_REQUEST", EVALUATOR_DECIDES_WITHOUT_A_REQUEST],
    ["NEVER_GATED", NEVER_GATED],
    ["NOT_A_NEW_TOKEN_ACTION", Object.keys(NOT_A_NEW_TOKEN_ACTION)],
  ];
  for (const [name, routes] of lists) {
    for (const route of routes) classified.set(route, [...(classified.get(route) ?? []), name]);
  }

  it("leaves no route that mentions a token, wallet, deposit, Bankr or crypto out of every list", () => {
    const unclassified = tokenRoutes().filter((route) => !classified.has(route));
    expect(unclassified).toEqual([]);
  });

  it("lists each route once, and only routes that exist", () => {
    const listedTwice = [...classified].filter(([, names]) => names.length > 1).map(([route]) => route);
    expect(listedTwice).toEqual([]);
    const missing = [...classified.keys()].filter((route) => !existsSync(path.join(API, route, "route.ts")));
    expect(missing).toEqual([]);
  });

  it("gives every NOT_A_NEW_TOKEN_ACTION entry a real reason", () => {
    for (const [route, reason] of Object.entries(NOT_A_NEW_TOKEN_ACTION)) {
      expect({ route, enough: reason.trim().length >= 40 }).toEqual({ route, enough: true });
    }
  });
});
