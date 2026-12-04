import "server-only";

import { CUSTOM_SERVICE_STARTERS } from "@/lib/custom-services";
import type { CliHubScope } from "@/lib/infrastructure/cli-auth";

export const CLI_MCP_PROTOCOL_VERSION = "2025-03-26";
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2024-11-05"]);
export const CLI_MCP_SERVER_INFO = {
  name: "hivra",
  version: "1.0.0",
} as const;

export const CLI_MCP_INSTRUCTIONS = [
  "You are connected to the user's Hivra account via Remote MCP.",
  "Use hivra_list_instances to discover their Hermes computers and hivra_create_custom_service / hivra_update_custom_service / hivra_list_custom_services / hivra_delete_custom_service to host scoped HTTPS services on their Pro+ Hermes computers.",
  "Use hivra_list_computers, hivra_launch_computer, hivra_computer_lifecycle, and hivra_exec_on_computer for on-demand Hivra cloud sandboxes.",
  "Every custom service authToken (hsvc_...) is returned only once on creation or rotation — save or show it clearly to the user.",
].join(" ");

export interface CliMcpToolDefinition {
  name: string;
  description: string;
  requiredScopes: readonly CliHubScope[];
  anyScope?: boolean;
  inputSchema: Record<string, unknown>;
}

export const CLI_MCP_TOOLS: readonly CliMcpToolDefinition[] = [
  {
    name: "hivra_whoami",
    description:
      "Confirm the connected Hivra account, granted token scopes, and summary counts of Hermes instances, cloud computers, and paired LAN hosts.",
    requiredScopes: ["computers:read", "hosts:read"],
    anyScope: true,
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "hivra_list_instances",
    description:
      "List the user's Hermes computers (ID, name, status, gateway URL, custom service count) and whether their plan supports Custom Services.",
    requiredScopes: ["computers:read"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "hivra_list_custom_services",
    description:
      "List custom HTTPS services configured on a Hermes computer. Set probe=true to check live listening status and redacted log tails.",
    requiredScopes: ["computers:read"],
    inputSchema: {
      type: "object",
      required: ["instance"],
      properties: {
        instance: {
          type: "string",
          description: "Hermes computer ID or exact name (from hivra_list_instances).",
        },
        probe: {
          type: "boolean",
          description: "When true, SSH-probes live listening status and recent redacted logs.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_create_custom_service",
    description:
      "Create a scoped HTTPS custom service on a Pro+ Hermes computer at /services/<slug>. Optionally scaffolds a starter app (python-sqlite or node-http) and returns the one-time hsvc_ auth token.",
    requiredScopes: ["computers:manage"],
    inputSchema: {
      type: "object",
      required: ["instance", "name", "slug", "port"],
      properties: {
        instance: {
          type: "string",
          description: "Hermes computer ID or exact name.",
        },
        name: { type: "string", description: "Display name (1-64 chars)." },
        slug: {
          type: "string",
          description: "URL path segment under /services/<slug> (lowercase letters, digits, hyphens).",
        },
        port: {
          type: "integer",
          description: "Local TCP port the service listens on inside the container (e.g. 8100).",
        },
        startCommand: {
          type: "string",
          description: "Optional background command supervised across restarts (e.g. 'python3 server.py').",
        },
        workingDir: {
          type: "string",
          description: "Working directory under /workspace or /home/hermes/.hermes (default /workspace).",
        },
        enabled: { type: "boolean", description: "Whether the service route is enabled (default true)." },
        scaffoldStarter: {
          type: "string",
          enum: [...CUSTOM_SERVICE_STARTERS],
          description: "Optional non-destructive starter file to create if not already present.",
        },
        verify: {
          type: "boolean",
          description: "When true, probes live listening status and redacted logs inline after creation.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_update_custom_service",
    description:
      "Edit, toggle enabled, restart (restart=true), or rotate the scoped auth token (rotateToken=true) on a Hermes custom service.",
    requiredScopes: ["computers:manage"],
    inputSchema: {
      type: "object",
      required: ["instance", "service"],
      properties: {
        instance: { type: "string", description: "Hermes computer ID or exact name." },
        service: { type: "string", description: "Custom service ID or slug." },
        name: { type: "string" },
        slug: { type: "string" },
        port: { type: "integer" },
        startCommand: { type: ["string", "null"] },
        workingDir: { type: ["string", "null"] },
        enabled: { type: "boolean" },
        restart: { type: "boolean", description: "Restart the supervised background service." },
        rotateToken: {
          type: "boolean",
          description: "Mint a new scoped hsvc_ token and immediately invalidate the old one.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_delete_custom_service",
    description: "Remove a custom service route and stop its supervised process on a Hermes computer.",
    requiredScopes: ["computers:manage"],
    inputSchema: {
      type: "object",
      required: ["instance", "service"],
      properties: {
        instance: { type: "string", description: "Hermes computer ID or exact name." },
        service: { type: "string", description: "Custom service ID or slug." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_list_computers",
    description: "List active Hivra cloud computers (sandboxes) and paired home/office LAN hosts.",
    requiredScopes: ["computers:read"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "hivra_launch_computer",
    description: "Launch an on-demand Hivra cloud computer (linux-terminal, claude-code, codex, hermes, etc.).",
    requiredScopes: ["computers:launch"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Computer name (1-60 chars)." },
        type: {
          type: "string",
          enum: ["linux-terminal", "claude-code", "codex", "hermes", "openclaw", "agent-zero", "aeon"],
          default: "linux-terminal",
        },
        cpu: { type: "number", minimum: 0.5, maximum: 32, default: 2 },
        ram: { type: "integer", minimum: 1, maximum: 128, default: 4 },
        targetId: { type: "string", description: "Optional self-managed target UUID." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_computer_lifecycle",
    description: "Inspect, start, stop, or resize a Hivra gVisor cloud computer.",
    requiredScopes: ["computers:manage"],
    inputSchema: {
      type: "object",
      required: ["computer", "action"],
      properties: {
        computer: { type: "string", description: "Cloud computer ID or exact name." },
        action: { type: "string", enum: ["inspect", "start", "stop", "resize"] },
        cpu: { type: "number", minimum: 0.5, maximum: 32 },
        ramGb: { type: "integer", minimum: 1, maximum: 128 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_exec_on_computer",
    description: "Run a shell command or argv array inside a running Hivra gVisor cloud computer.",
    requiredScopes: ["computers:exec"],
    inputSchema: {
      type: "object",
      required: ["computer"],
      properties: {
        computer: { type: "string", description: "Cloud computer ID or exact name." },
        command: { type: "string", description: "Shell command to run." },
        argv: {
          type: "array",
          items: { type: "string" },
          description: "Alternative argv array instead of a shell command string.",
        },
      },
      additionalProperties: false,
    },
  },
];

