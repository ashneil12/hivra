import { encryptApiKey } from "@/lib/crypto";
import { log } from "@/lib/logger";
import { formatStoredProviderSecretPreview } from "@/lib/codex-oauth";
import { supabaseAdmin } from "@/lib/supabase";
import { getManagedVeniceProxyBaseUrl } from "@/lib/venice/managed-endpoints";
import { createManagedVeniceProxyKey } from "@/lib/venice/proxy-keys";

export interface ManagedVeniceInstanceConfig {
  walletType: "hermesos" | "card";
  proxyBaseUrl: string;
  proxyKeyId: string | null;
  keyPrefix: string;
  enabledAt: string;
}

export type MintInstanceManagedVeniceResult =
  | {
      ok: true;
      plaintextKey: string;
      managedVeniceConfig: ManagedVeniceInstanceConfig;
    }
  | {
      ok: false;
      status: 503;
      message: string;
    };

const MANAGED_VENICE_UNAVAILABLE_MESSAGE =
  "Managed Venice is not ready for deployment. Please try again or choose Bring Your Own Venice API key.";

/**
 * Mints a Managed Venice proxy key AFTER the hermes_instances row exists and
 * persists the encrypted key + managedVenice metadata onto that row.
 * Revokes the key and marks the row failed if either step fails.
 */
export async function mintAndPersistManagedVeniceForInstance(params: {
  instanceId: string;
  userId: string;
  name: string;
  provider: string;
  walletType: "hermesos" | "card";
  storedConfig: Record<string, unknown>;
  logSource: string;
}): Promise<MintInstanceManagedVeniceResult> {
  const { instanceId, userId, name, provider, walletType, storedConfig, logSource } = params;
  let mintedKeyId: string | null = null;
  try {
    const proxyBaseUrl = getManagedVeniceProxyBaseUrl();
    const proxyKey = await createManagedVeniceProxyKey({
      userId,
      name: `${name} (${instanceId}) managed Venice`,
      defaultWalletType: walletType,
      autoSelectFundedWallet: true,
    });
    mintedKeyId = proxyKey.id;
    const managedVeniceConfig: ManagedVeniceInstanceConfig = {
      walletType: proxyKey.defaultWalletType,
      proxyBaseUrl,
      proxyKeyId: proxyKey.id,
      keyPrefix: proxyKey.keyPrefix,
      enabledAt: new Date().toISOString(),
    };
    const nextConfig = {
      ...storedConfig,
      managedVenice: {
        enabled: true,
        ...managedVeniceConfig,
      },
    };
    if (supabaseAdmin) {
      const { error: updateError } = await supabaseAdmin
        .from("hermes_instances")
        .update({
          api_key_encrypted: encryptApiKey(proxyKey.plaintextKey),
          api_key_preview: formatStoredProviderSecretPreview(provider, proxyKey.plaintextKey),
          config: nextConfig,
        })
        .eq("id", instanceId);
      if (updateError) {
        throw new Error(`Failed to persist managed Venice key on instance ${instanceId}: ${updateError.message}`);
      }
    }
    return {
      ok: true,
      plaintextKey: proxyKey.plaintextKey,
      managedVeniceConfig,
    };
  } catch (err) {
    if (mintedKeyId && supabaseAdmin) {
      await supabaseAdmin
        .from("managed_venice_proxy_keys")
        .update({ status: "revoked", revoked_at: new Date().toISOString() })
        .eq("id", mintedKeyId)
        .then(() => undefined, () => undefined);
    }
    if (supabaseAdmin) {
      await supabaseAdmin
        .from("hermes_instances")
        .update({ status: "error", lifecycle_state: "failed", error_message: MANAGED_VENICE_UNAVAILABLE_MESSAGE })
        .eq("id", instanceId)
        .then(() => undefined, () => undefined);
    }
    log.error("managed Venice proxy key creation failed during instance deploy", err, {
      source: logSource,
      failureType: "managed_venice_deploy_proxy_key_failed",
      userId,
      instanceId,
      provider,
      walletType,
    });
    return {
      ok: false,
      status: 503,
      message: MANAGED_VENICE_UNAVAILABLE_MESSAGE,
    };
  }
}
