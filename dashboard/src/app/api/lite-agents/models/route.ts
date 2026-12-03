export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import {
  liteNoStoreJson,
  requireLiteAgentBrowserAccess,
} from "@/lib/lite-agents/browser-access";
import {
  CURATED_LITE_CODEX_MODELS,
  fetchLiveCodexModels,
  isJwtExpiringSoon,
  LITE_CODEX_DEFAULT_MODEL,
  refreshCodexVaultBundle,
} from "@/lib/lite-agents/codex-inference";
import {
  buildLiteManagedModelCatalog,
  LITE_VENICE_STARTER_MODEL,
} from "@/lib/lite-agents/model-catalog";
import { loadUserCodexVaultBundle } from "@/lib/services/codex-runtime-auth";
import { getVenicePricingMap } from "@/lib/venice/live-pricing";

export async function GET(request: Request) {
  const access = await requireLiteAgentBrowserAccess(request, {
    routeKey: "lite_agent_models",
    kind: "read",
  });
  if (!access.ok) return access.response;

  const [pricingResult, codexVault] = await Promise.all([
    getVenicePricingMap(),
    loadUserCodexVaultBundle(access.userId).catch(() => ({
      bundle: null,
      encryptedKey: null,
      vaultKeyId: null,
    })),
  ]);

  const managedModels = buildLiteManagedModelCatalog(pricingResult.map);
  let activeBundle = codexVault.bundle;
  if (activeBundle && isJwtExpiringSoon(activeBundle.accessToken)) {
    const refreshed = await refreshCodexVaultBundle(activeBundle).catch(() => null);
    if (refreshed) activeBundle = refreshed;
  }
  const codexCatalog = activeBundle
    ? await fetchLiveCodexModels(activeBundle)
    : { models: [...CURATED_LITE_CODEX_MODELS], source: "curated" as const };

  return liteNoStoreJson({
    managedDefaultModel: LITE_VENICE_STARTER_MODEL,
    managedModels,
    managedPricingSource: pricingResult.source,
    codex: {
      connected: codexVault.bundle !== null,
      defaultModel: codexCatalog.models[0]?.id ?? LITE_CODEX_DEFAULT_MODEL,
      models: codexCatalog.models,
      source: codexCatalog.source,
    },
  });
}
