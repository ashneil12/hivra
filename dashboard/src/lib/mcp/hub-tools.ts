import type { CliHubScope } from "@/lib/infrastructure/cli-auth";

export interface HubMcpToolDefinition {
  name: string;
  description: string;
  requiredScope: CliHubScope;
  readOnlyHint: boolean;
  inputSchema: {
    type: "object";
    required?: readonly string[];
    properties: Record<string, unknown>;
    additionalProperties: false;
  };
}

export const HUB_MCP_TOOLS: readonly HubMcpToolDefinition[] = [
  {
    name: "hivra_list_hosts",
    description: "List paired Home/LAN hosts registered to this account.",
    requiredScope: "hosts:read",
    readOnlyHint: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "hivra_list_computers",
    description: "List active Hivra computers owned by this account.",
    requiredScope: "computers:read",
    readOnlyHint: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "hivra_get_computer",
    description: "Inspect a single Hivra computer by ID or name.",
    requiredScope: "computers:read",
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      required: ["computerId"],
      properties: { computerId: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_list_fleet_models",
    description: "List pooled AI model providers configured in the account's Fleet Model Gateway.",
    requiredScope: "fleet:read",
    readOnlyHint: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "hivra_list_host_jobs",
    description: "List recent remote commands and jobs queued or executed on a paired host.",
    requiredScope: "hosts:jobs",
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      required: ["host"],
      properties: { host: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_host_posture",
    description: "Compute the A-F security posture scorecard for a paired host from its reported facts.",
    requiredScope: "hosts:read",
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      required: ["host"],
      properties: { host: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_exec_on_host",
    description: "Queue a shell command on a paired host over outbound HTTPS.",
    requiredScope: "computers:exec",
    readOnlyHint: false,
    inputSchema: {
      type: "object",
      required: ["host", "command"],
      properties: {
        host: { type: "string" },
        command: { type: "string" },
        cwd: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_list_fleet_secrets",
    description: "List encrypted Fleet Secret metadata (names and masked previews only; never plaintext).",
    requiredScope: "fleet:read",
    readOnlyHint: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "hivra_host_readme",
    description: "Render the living Markdown Host README (hardware, local models, policy, posture) for a paired host.",
    requiredScope: "hosts:read",
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      required: ["host"],
      properties: { host: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_list_command_approvals",
    description: "List held or decided high-risk host command approval requests.",
    requiredScope: "hosts:read",
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      properties: { state: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_fleet_placement",
    description: "Rank and select the best online paired host for an agent task using RAM, CPU, battery/AC, VRAM, and local model signals.",
    requiredScope: "hosts:read",
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      properties: {
        requiredRamGb: { type: "number" },
        requiredVramGb: { type: "number" },
        preferredModel: { type: "string" },
        requireQuietCpu: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_host_security_scan",
    description: "Analyze pending OS package updates for actionable OSV CVEs and compute safe vs disruptive stale systemd service restarts.",
    requiredScope: "hosts:read",
    readOnlyHint: false,
    inputSchema: {
      type: "object",
      properties: {
        ecosystem: { type: "string" },
        packageUpdates: { type: "array" },
        staleServices: { type: "object" },
      },
      additionalProperties: false,
    },
  },
];

export function findHubMcpTool(name: string): HubMcpToolDefinition | undefined {
  return HUB_MCP_TOOLS.find((t) => t.name === name);
}
