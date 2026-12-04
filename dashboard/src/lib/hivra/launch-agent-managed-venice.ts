import { encryptApiKey } from "@/lib/crypto";
import type { StoredLlmConfig } from "@/lib/hivra/agent-llm";
import { log } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";
import { getManagedVeniceAnthropicBaseUrl, getManagedVeniceProxyBaseUrl } from "@/lib/venice/managed-endpoints";
import { createManagedVeniceProxyKey, revokeManagedVeniceProxyKey } from "@/lib/venice/proxy-keys";

export interface PostRowManagedVeniceResult {
  ok: true;
  llmConfig: StoredLlmConfig;
  llmKeyEncrypted: string;
  llmPlaintextKey: string;
  llmBaseUrl: string;
  llmModel: string;
}

export async function mintAndPersistManagedVeniceForAgent(params: {
  agentId: string;
  userId: string;
  name: string;
  type: string;
  walletType: StoredLlmConfig["walletType"];
  model: string | null | undefined;
  anthropicWire: boolean;
  defaultModel: string;
}): Promise<PostRowManagedVeniceResult | { ok: false }> {
  const { agentId, userId, name, type, walletType, model, anthropicWire, defaultModel } = params;
  let mintedKeyId: string | null = null;
  try {
    const proxyKey = await createManagedVeniceProxyKey({
      userId,
      name: `${name} (${type} ${agentId}) managed Venice`,
      defaultWalletType: walletType,
    });
    mintedKeyId = proxyKey.id;
    const llmConfig: StoredLlmConfig = {
      provider: "venice",
      mode: "managed",
      model: model ?? null,
      proxyKeyId: proxyKey.id,
      keyPrefix: proxyKey.keyPrefix,
      walletType,
      enabledAt: new Date().toISOString(),
    };
    const llmKeyEncrypted = encryptApiKey(proxyKey.plaintextKey);
    const llmBaseUrl = anthropicWire ? getManagedVeniceAnthropicBaseUrl() : getManagedVeniceProxyBaseUrl();
    const llmModel = model ?? defaultModel;
    if (supabaseAdmin) {
      const { error } = await supabaseAdmin
        .from("hivra_agents")
        .update({ llm_config: llmConfig, llm_api_key_encrypted: llmKeyEncrypted })
        .eq("id", agentId);
      if (error) {
        throw new Error(`Failed to persist managed Venice key on agent ${agentId}: ${error.message}`);
      }
    }
    return {
      ok: true,
      llmConfig,
      llmKeyEncrypted,
      llmPlaintextKey: proxyKey.plaintextKey,
      llmBaseUrl,
      llmModel,
    };
  } catch (err) {
    if (mintedKeyId) {
      await revokeManagedVeniceProxyKey({ userId, keyId: mintedKeyId }).catch((revokeError) => {
        log.error("managed Venice proxy key revoke failed after a launch failure", revokeError, {
          source: "hivra/agents",
          failureType: "managed_venice_key_release_failed",
          userId,
          keyId: mintedKeyId,
        });
      });
    }
    log.error("managed Venice proxy key creation failed after agent insert", err, {
      source: "hivra/agents",
      failureType: "managed_venice_launch_proxy_key_failed",
      userId,
      agentId,
      agentType: type,
      walletType,
    });
    return { ok: false };
  }
}
