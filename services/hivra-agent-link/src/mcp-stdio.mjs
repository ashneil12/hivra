import readline from "node:readline";
import { callMcp, DEFAULT_TIMEOUT_MS } from "./gateway-client.mjs";
import { inspectConfig, resolveStateDir } from "./key-store.mjs";
import {
  executeLocalMemoryTool,
  loadLocalMemoryModule,
  LOCAL_MEMORY_MCP_TOOLS,
} from "./local-fallback.mjs";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = {
  name: "hivra-agent-link",
  version: "0.1.0",
};

export async function handleJsonRpcMessage(
  msg,
  {
    stateDir,
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    allowLocalFallback = true,
  } = {},
) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return {
      jsonrpc: "2.0",
      id: msg && Object.prototype.hasOwnProperty.call(msg, "id") ? msg.id : null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
    };
  }

  const isNotification = !Object.prototype.hasOwnProperty.call(msg, "id") || msg.id === undefined;

  if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
    return null;
  }

  if (msg.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      result: {
        protocolVersion:
          typeof msg.params?.protocolVersion === "string"
            ? msg.params.protocolVersion
            : PROTOCOL_VERSION,
        capabilities: {
          tools: {},
        },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (msg.method === "ping") {
    return isNotification
      ? null
      : {
          jsonrpc: "2.0",
          id: msg.id,
          result: {},
        };
  }

  if (msg.method === "tools/list" || msg.method === "tools/call") {
    const effectiveStateDir = resolveStateDir(stateDir);
    const cfgInfo = inspectConfig(effectiveStateDir);
    if (cfgInfo.status === "error") {
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32000,
          message: `Gateway config error (${cfgInfo.configPath}): ${cfgInfo.error}`,
        },
      };
    }
    if (cfgInfo.status === "missing" && allowLocalFallback) {
      const localMem = await loadLocalMemoryModule();
      if (localMem) {
        if (isNotification) return null;
        if (msg.method === "tools/list") {
          return {
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: LOCAL_MEMORY_MCP_TOOLS },
          };
        }
        const explicitStateDir = Boolean(
          (typeof stateDir === "string" && stateDir.trim()) ||
            (typeof process.env.HIVRA_BRAIN_LINK_DIR === "string" && process.env.HIVRA_BRAIN_LINK_DIR.trim()),
        );
        const toolResult = await executeLocalMemoryTool({
          name: msg.params?.name,
          arguments: msg.params?.arguments || {},
          stateDir: effectiveStateDir,
          explicitStateDir,
        });
        if (toolResult) {
          return {
            jsonrpc: "2.0",
            id: msg.id,
            result: toolResult,
          };
        }
      }
    }

    const response = await callMcp({
      stateDir,
      rpcRequest: msg,
      fetchImpl,
      timeoutMs,
    });
    if (isNotification) return null;
    if (response && typeof response === "object") {
      if (
        msg.method === "tools/list" &&
        response.error === undefined &&
        (!response.result || !Array.isArray(response.result.tools) || response.result.isError)
      ) {
        const errMsg =
          response.result?.content?.[0]?.text || "Shared memory gateway unavailable";
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: String(errMsg) },
        };
      }
      return {
        jsonrpc: "2.0",
        id: msg.id,
        ...(response.error !== undefined
          ? { error: response.error }
          : { result: response.result }),
      };
    }
    return response;
  }

  if (isNotification) {
    return null;
  }

  return {
    jsonrpc: "2.0",
    id: msg.id,
    error: {
      code: -32601,
      message: `Method not found: ${msg.method}`,
    },
  };
}

export function startMcpStdio({
  stateDir,
  input = process.stdin,
  output = process.stdout,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const rl = readline.createInterface({
    input,
    crlfDelay: Infinity,
    terminal: false,
  });

  let queue = Promise.resolve();
  const safeWrite = (payload) => {
    try {
      output.write(JSON.stringify(payload) + "\n");
    } catch {
      // Output stream closed/broken pipe.
    }
  };

  const processLine = async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      safeWrite({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    try {
      const response = await handleJsonRpcMessage(parsed, {
        stateDir,
        fetchImpl,
        timeoutMs,
      });
      if (response !== null && response !== undefined) {
        safeWrite(response);
      }
    } catch (err) {
      safeWrite({
        jsonrpc: "2.0",
        id: parsed && Object.prototype.hasOwnProperty.call(parsed, "id") ? parsed.id : null,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  };

  rl.on("line", (line) => {
    queue = queue.then(() => processLine(line)).catch(() => {});
  });

  return new Promise((resolve) => {
    rl.on("close", () => {
      queue.then(resolve, resolve);
    });
  });
}
