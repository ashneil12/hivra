/** @jest-environment node */
import { CreateInstanceSchema } from "../instance-service";
import { ProfileService } from "../profile-service";
import { buildWebUIComposeEnv, buildWebUIConfigYaml } from "../webui-instance-builder";

describe("P1-8 newline, YAML, and env injection defenses", () => {
  it("CreateInstanceSchema rejects newlines in apiKey, model, provider, and customLlmBaseUrl", () => {
    expect(
      CreateInstanceSchema.safeParse({ name: "my-agent", apiKey: "sk-abc\nEXTRA=1" }).success,
    ).toBe(false);
    expect(
      CreateInstanceSchema.safeParse({ name: "my-agent", model: "gpt-4o\nmalicious: true" }).success,
    ).toBe(false);
    expect(
      CreateInstanceSchema.safeParse({
        name: "my-agent",
        agentSettings: { customLlmBaseUrl: "https://example.com\nOPENAI_API_KEY=evil" },
      }).success,
    ).toBe(false);
  });

  it("ProfileService.buildEnvPatchCommand rejects newlines and uses lambda replacement for backreferences", () => {
    expect(() =>
      ProfileService.buildEnvPatchCommand("/tmp/.env", { OPENROUTER_API_KEY: "sk-1\nBAD=1" }),
    ).toThrow(/line breaks|newlines/i);

    const cmd = ProfileService.buildEnvPatchCommand("/tmp/.env", {
      OPENROUTER_API_KEY: "sk-abc\\1$FOO`id`",
    });
    const m = cmd.match(/echo "([A-Za-z0-9+/=]+)" | base64 -d/);
    expect(m).not.toBeNull();
    const py = Buffer.from(m![1], "base64").toString("utf8");
    expect(py).toContain("lambda m: line");
  });

  it("buildWebUIComposeEnv and buildWebUIConfigYaml reject newline injection and JSON-quote YAML scalars", () => {
    const baseParams = {
      instanceId: "inst-1",
      containerName: "agent-inst-1",
      subdomain: "agent-1",
      fqdn: "agent-1.hermesos.cloud",
      webuiPassword: "a".repeat(64),
      inferenceProvider: "custom",
      defaultModel: "test-model",
      llmApiKey: "sk-good-key",
      baseUrl: "https://api.example.com/v1",
      cpuLimit: 2,
      ramLimit: 4096,
    } as unknown as Parameters<typeof buildWebUIComposeEnv>[0];

    const envOut = buildWebUIComposeEnv({ ...baseParams, llmApiKey: "sk-good\nINJECTED=1" });
    expect(envOut).not.toMatch(/^INJECTED=1$/m);

    const yaml = buildWebUIConfigYaml({
      ...baseParams,
      baseUrl: 'https://api.example.com/v1" # comment',
    });
    expect(yaml).toContain('base_url: "https://api.example.com/v1\\" # comment"');
  });
});
