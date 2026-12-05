import {
  buildAgentSelfPortPrompt,
  buildExternalClientMcpSnippet,
  EXTERNAL_AGENT_TEMPLATES,
  EXTERNAL_CLIENT_KINDS,
  formatConnectedAppsPageBody,
  isExternalClientKind,
} from "../brain-port-prompt";

describe("brain-port-prompt", () => {
  const ORG_ID = "11111111-1111-4111-8111-111111111111";
  const PRINCIPAL_ID = "22222222-2222-4222-8222-222222222222";
  const NONCE = "nonce_single_use_abc123";
  const GATEWAY = "https://canary.hermesos.cloud/";

  describe("buildAgentSelfPortPrompt", () => {
    it("includes hivra-mem init command, 15-min single-use expiry, and no-commit warning in connect_and_port mode", () => {
      const prompt = buildAgentSelfPortPrompt({
        mode: "connect_and_port",
        agentName: "Nova",
        runtime: "claude-code",
        gatewayUrl: GATEWAY,
        orgId: ORG_ID,
        principalId: PRINCIPAL_ID,
        joinNonce: NONCE,
        nonceExpiresAt: "2026-12-01T02:35:00Z",
        connectedApps: ["github", "slack", "linear"],
      });

      expect(prompt).toContain("Nova");
      expect(prompt).toContain("claude-code");
      expect(prompt).toContain(
        `hivra-mem init --gateway https://canary.hermesos.cloud --org ${ORG_ID} --principal ${PRINCIPAL_ID} --nonce ${NONCE}`
      );
      expect(prompt).toContain("15-minute");
      expect(prompt).toContain("2026-12-01T02:35:00Z");
      expect(prompt).toMatch(/never commit.*nonce/i);

      // Local memory audit checklist
      expect(prompt).toContain("~/USER.md");
      expect(prompt).toContain("~/MEMORY.md");
      expect(prompt).toContain("CLAUDE.md");
      expect(prompt).toContain("~/.claude/projects/*/memory/*.md");
      expect(prompt).toContain("Hermes");

      // Organization rules
      expect(prompt).toContain("core/user-profile");
      expect(prompt).toContain("projects/<name>");
      expect(prompt).toContain("preferences");
      expect(prompt).toContain("decisions/<topic>");
      expect(prompt).toContain("workflows/<name>");
      expect(prompt).toContain("memory_handoff");
      expect(prompt).toContain("memory_claim");
      expect(prompt).toContain("apps/<app>");
      expect(prompt).toContain("`github`");
      expect(prompt).toContain("`slack`");
      expect(prompt).toContain(`agent/${PRINCIPAL_ID}`);

      // Strict no-secrets rule
      expect(prompt).toMatch(/NO-SECRETS/i);
      expect(prompt).toContain("API keys");
      expect(prompt).toContain("private keys");
      expect(prompt).toContain("cookies");

      // Verification step
      expect(prompt).toContain("memory_brief()");
      expect(prompt).toContain("memory_recall()");
    });

    it("omits hivra-mem init command in port_memory_only mode", () => {
      const prompt = buildAgentSelfPortPrompt({
        mode: "port_memory_only",
        agentName: "Atlas",
        gatewayUrl: GATEWAY,
        orgId: ORG_ID,
      });

      expect(prompt).not.toContain("hivra-mem init");
      expect(prompt).toContain("~/USER.md");
      expect(prompt).toContain("core/user-profile");
      expect(prompt).toContain("memory_brief()");
      expect(prompt).toContain("memory_recall()");
    });
  });

  describe("buildExternalClientMcpSnippet", () => {
    it("returns zero-secret MCP JSON and accurate config path hints for every ExternalClientKind", () => {
      for (const kind of EXTERNAL_CLIENT_KINDS) {
        expect(isExternalClientKind(kind)).toBe(true);
        const snippet = buildExternalClientMcpSnippet({
          clientKind: kind,
          label: `My ${kind}`,
          gatewayUrl: GATEWAY,
          orgId: ORG_ID,
          principalId: PRINCIPAL_ID,
          joinNonce: NONCE,
        });

        expect(snippet.initCommand).toContain("hivra-mem init");
        expect(snippet.initCommand).toContain(`--org ${ORG_ID}`);
        expect(snippet.initCommand).toContain(`--principal ${PRINCIPAL_ID}`);
        expect(snippet.initCommand).toContain(`--nonce ${NONCE}`);

        // Strictly zero secrets in MCP JSON
        expect(snippet.mcpConfigJson).not.toContain(NONCE);
        expect(snippet.mcpConfigJson).not.toContain(ORG_ID);
        expect(snippet.mcpConfigJson).not.toContain(PRINCIPAL_ID);
        const parsed = JSON.parse(snippet.mcpConfigJson);
        expect(parsed).toEqual({
          mcpServers: {
            hivra_shared_memory: {
              command: "hivra-agent-link",
              args: ["mcp"],
            },
          },
        });

        expect(snippet.configPathHint.length).toBeGreaterThan(10);
      }

      expect(isExternalClientKind("unknown_client")).toBe(false);
    });

    it("gives platform-specific hints for claude_desktop, cursor, and windsurf", () => {
      const claude = buildExternalClientMcpSnippet({
        clientKind: "claude_desktop",
        label: "Claude Desktop",
        gatewayUrl: GATEWAY,
        orgId: ORG_ID,
        principalId: PRINCIPAL_ID,
        joinNonce: NONCE,
      });
      expect(claude.configPathHint).toContain("claude_desktop_config.json");

      const cursor = buildExternalClientMcpSnippet({
        clientKind: "cursor",
        label: "Cursor",
        gatewayUrl: GATEWAY,
        orgId: ORG_ID,
        principalId: PRINCIPAL_ID,
        joinNonce: NONCE,
      });
      expect(cursor.configPathHint).toContain(".cursor/mcp.json");

      const windsurf = buildExternalClientMcpSnippet({
        clientKind: "windsurf",
        label: "Windsurf",
        gatewayUrl: GATEWAY,
        orgId: ORG_ID,
        principalId: PRINCIPAL_ID,
        joinNonce: NONCE,
      });
      expect(windsurf.configPathHint).toContain("mcp_config.json");
    });
  });

  describe("formatConnectedAppsPageBody", () => {
    it("deduplicates, sorts, and documents connected apps without secrets", () => {
      const body = formatConnectedAppsPageBody(["Slack", "github", "slack"]);
      expect(body).toContain("`github`");
      expect(body).toContain("`slack`");
      expect(body).toContain("apps/github");
      expect(body).toContain("Never store OAuth tokens");
    });
  });

  describe("EXTERNAL_AGENT_TEMPLATES", () => {
    it("includes Grok Bot, Devin, Manus, and Custom mapped onto valid ExternalClientKind values", () => {
      const ids = EXTERNAL_AGENT_TEMPLATES.map((t) => t.id);
      expect(ids).toEqual(expect.arrayContaining(["grok-bot", "grok-cli", "devin", "kiro", "factory-droid", "manus", "openhands", "custom"]));
      for (const tpl of EXTERNAL_AGENT_TEMPLATES) {
        expect(isExternalClientKind(tpl.clientKind)).toBe(true);
        expect(tpl.cliInviteCommand).toContain("hivra peer invite");
      }
    });
  });
});
