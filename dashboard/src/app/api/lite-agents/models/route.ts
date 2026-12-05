export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import {
  liteNoStoreJson,
  requireLiteAgentBrowserAccess,
} from "@/lib/lite-agents/browser-access";
import {
  CURATED_LITE_CODEX_MODELS,
  ensureFreshCodexVaultBundle,
  fetchLiveCodexModels,
  pickDefaultCodexModel,
} from "@/lib/lite-agents/codex-inference";
import {
  LITE_BYOK_PROVIDER_PRESETS,
  listOwnerByokVaultKeys,
} from "@/lib/lite-agents/byok-providers";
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

  const [pricingResult, codexVault, vaultKeys] = await Promise.all([
    getVenicePricingMap(),
    loadUserCodexVaultBundle(access.userId).catch(() => ({
      bundle: null,
      encryptedKey: null,
      vaultKeyId: null,
    })),
    listOwnerByokVaultKeys(access.userId).catch(() => []),
  ]);

  const managedModels = buildLiteManagedModelCatalog(pricingResult.map);
  const resolvedCodex = await ensureFreshCodexVaultBundle(access.userId, codexVault);
  const codexCatalog =
    resolvedCodex.status === "ready"
      ? await fetchLiveCodexModels(resolvedCodex.bundle)
      : { models: [...CURATED_LITE_CODEX_MODELS], source: "curated" as const };

  return liteNoStoreJson({
    managedDefaultModel: LITE_VENICE_STARTER_MODEL,
    managedModels,
    managedPricingSource: pricingResult.source,
    codex: {
      connected: resolvedCodex.status === "ready" || resolvedCodex.status === "transient_error",
      needsReconnect: resolvedCodex.status === "expired",
      defaultModel: pickDefaultCodexModel(codexCatalog.models),
      models: codexCatalog.models,
      source: codexCatalog.source,
    },
    byok: {
      presets: LITE_BYOK_PROVIDER_PRESETS,
      vaultKeys,
    },
  });
}
