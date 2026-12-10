import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  isMemoryModeOff,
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
  const accDir = env?.HIVRA_ACCOUNTABILITY_DIR ? path.resolve(env.HIVRA_ACCOUNTABILITY_DIR) : path.join(cliDir, "accountability");
  let hasLiveContract = false;
  const contractsRoot = path.join(accDir, "contracts");
  if (event === "done" && fs.existsSync(contractsRoot)) {
    try {
      for (const entry of fs.readdirSync(contractsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const ptr = path.join(contractsRoot, entry.name, "active.json");
        if (!fs.existsSync(ptr)) continue;
        const raw = JSON.parse(fs.readFileSync(ptr, "utf8"));
        if (raw && raw.activeContractId) { hasLiveContract = true; break; }
      }
    } catch {
      hasLiveContract = true;
    }
  }
  const strictAccountability = env?.HIVRA_ACCOUNTABILITY_STRICT === "1" || hasLiveContract;
  if (event === "done" && !strictAccountability && (stopHookActive || (runtime === "cursor" && cursorLoopCount > 0))) {
    return 0;
  }

  if (event === "working" && !meshSocketExists) {
    const toolName = String(stdinPayload?.tool_name || stdinPayload?.tool || "").trim().toLowerCase();
    if (READ_ONLY_TOOL_NAMES.has(toolName)) {
      return 0;
    }
  }

  const memOff = !feat.sharedMemory || isMemoryModeOff(cliDir, homeDir, env);
  if ((event === "pre-compact" || event === "session-start") && memOff && !meshSocketExists) {
    return 0;
  }

  const { runHookCli } = await import("./mesh-client.mjs");
  return runHookCli(argv, { homeDir, env, stdinPayload });
}
