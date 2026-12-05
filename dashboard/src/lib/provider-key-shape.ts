export type ProviderKeyShapeFailure = {
  failureType: "provider_key_invalid_shape";
  message: string;
  provider: string;
};

export function validateProviderKeyShape(
  provider: string,
  key: string
): ProviderKeyShapeFailure | null {
  const normalizedProvider = provider.trim().toLowerCase();
  const trimmedKey = key.trim();

  if (normalizedProvider === "anthropic") {
    if (trimmedKey.startsWith("sk-ant-oat")) {
      return {
        failureType: "provider_key_invalid_shape",
        message: "That looks like a Claude.ai consumer OAuth token, not an Anthropic API key. Create an API key (sk-ant-api...) at console.anthropic.com.",
        provider: normalizedProvider,
      };
    }
    if (!trimmedKey.startsWith("sk-ant-")) {
      return {
        failureType: "provider_key_invalid_shape",
        message: "Anthropic API keys must start with sk-ant-.",
        provider: normalizedProvider,
      };
    }
  }

  if (normalizedProvider === "openrouter" && !trimmedKey.startsWith("sk-or-")) {
    return {
      failureType: "provider_key_invalid_shape",
      message: "OpenRouter API keys must start with sk-or-.",
      provider: normalizedProvider,
    };
  }

  if (normalizedProvider === "surplus" && !trimmedKey.startsWith("inf_")) {
    return {
      failureType: "provider_key_invalid_shape",
      message: "Surplus Intelligence API keys must start with inf_.",
      provider: normalizedProvider,
    };
  }

  return null;
}
