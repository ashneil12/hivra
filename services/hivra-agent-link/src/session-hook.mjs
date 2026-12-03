import { callTool } from "./gateway-client.mjs";
import { loadConfig, resolveStateDir } from "./key-store.mjs";

export const DEFAULT_SESSION_HOOK_TIMEOUT_MS = 3000;

/**
 * Claude Code SessionStart hook.
 * Calls memory_brief with a short timeout (default 3000ms). If successful and
 * non-empty, prints Claude Code hook JSON to stdout:
 *   { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } }
 * If offline, unconfigured, empty, or on any error, emits NO stdout and never throws
 * so it never blocks Claude Code startup.
 */
export async function runSessionStartHook({
  stateDir,
  timeoutMs = DEFAULT_SESSION_HOOK_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  stdout = process.stdout,
} = {}) {
  try {
    if (process.env.HIVRA_CAPTURE_HOOK_SKIP === "1") {
      return { ok: true, emitted: false };
    }
    const dir = resolveStateDir(stateDir);
    const cfg = loadConfig(dir);
    if (!cfg) {
      return { ok: false, emitted: false };
    }

    const resp = await callTool({
      stateDir: dir,
      name: "memory_brief",
      arguments: {},
      fetchImpl,
      timeoutMs,
    });

    if (!resp || resp.error || !resp.result || resp.result.isError) {
      return { ok: false, emitted: false };
    }

    const content = Array.isArray(resp.result.content) ? resp.result.content : [];
    const text = content
      .filter((item) => item && item.type === "text" && typeof item.text === "string")
      .map((item) => item.text)
      .join("\n")
      .trim();

    if (!text) {
      return { ok: true, emitted: false };
    }

    const payload = {
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: text,
      },
    };
    stdout.write(JSON.stringify(payload) + "\n");
    return { ok: true, emitted: true };
  } catch {
    return { ok: false, emitted: false };
  }
}
