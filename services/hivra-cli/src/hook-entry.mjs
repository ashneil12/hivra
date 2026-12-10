import fs from "node:fs";
import os from "node:os";

import {
  isMemoryModeOff,
  isQualityModeOff,
  parseHookCliArgs,
  READ_ONLY_TOOL_NAMES,
  readFeaturesSnapshot,
  readHookStdinFast,
  resolveEffectiveCliDir,
  resolveHookMeshSocketPath,
} from "./hook-utils.mjs";

export async function runFastHookEntry(argv, { homeDir = os.homedir(), env = process.env } = {}) {
  if (env?.HIVRA_CAPTURE_HOOK_SKIP === "1") return 0;

  const { positionals, flags } = parseHookCliArgs(argv);
  const runtime = String(positionals[1] || "claude").toLowerCase();
  const event = positionals[2] || "working";
  const cliDir = typeof flags["state-dir"] === "string"
    ? flags["state-dir"]
    : resolveEffectiveCliDir({ homeDir, env });
  const feat = readFeaturesSnapshot(cliDir, homeDir, env);
  if (!feat.agentHooks) return 0;

  const stdinPayload = flags["stdin-json"] ? await readHookStdinFast() : {};
  const socketPath = typeof flags.socket === "string" ? flags.socket : resolveHookMeshSocketPath({ homeDir, env });
  const meshSocketExists = feat.agentMesh && (fs.existsSync(socketPath) || fs.existsSync(`${socketPath}.json`));

  const stopHookActive = Boolean(stdinPayload?.stop_hook_active === true || stdinPayload?.stop_hook_active === "true");
  const cursorLoopCount = Number(stdinPayload?.loop_count || 0);
  const continuationActive = Boolean(stdinPayload?.continuationActive === true || stdinPayload?.continuation_active === true);
  if (event === "done" && (stopHookActive || continuationActive || (runtime === "cursor" && cursorLoopCount > 0))) {
    return 0;
  }

  if (event === "working" && !meshSocketExists) {
    const toolName = String(stdinPayload?.tool_name || stdinPayload?.tool || stdinPayload?.toolCall?.name || "").trim().toLowerCase();
    if (READ_ONLY_TOOL_NAMES.has(toolName)) {
      return 0;
    }
  }

  const memOff = !feat.sharedMemory || isMemoryModeOff(cliDir, homeDir, env);
  const qualityOff = !feat.codeQuality || isQualityModeOff(cliDir, homeDir, env);
  if ((event === "pre-compact" || event === "session-start") && memOff && !meshSocketExists) {
    return 0;
  }
  if (event === "post-tool" && qualityOff) {
    return 0;
  }

  const { runHookCli } = await import("./mesh-client.mjs");
  return runHookCli(argv, { homeDir, env, stdinPayload });
}
