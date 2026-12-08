import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import type { Page } from "playwright";
import type { Config } from "../config.js";
import { logSafeUrl, type Logger } from "../logger.js";
import type { SessionManager } from "./session-manager.js";
import { fetchVerificationCode } from "../imap/client.js";
import { gotoWithNavigationGuard } from "../navigation-guard.js";

interface FlowStep {
  id?: string;
  type: string;
  args?: Record<string, unknown>;
  on_match?: "return_ok" | "continue";
  // optional: a failure of this step is logged and the flow carries on. A
  // wait_for with args.into then records false under that key.
  optional?: boolean;
  // when: a state key; the step runs only if that key is set and truthy.
  when?: string;
}

interface FlowDefinition {
  id: string;
  description?: string;
  steps: FlowStep[];
}

export interface FlowOutput {
  ok: boolean;
  output?: Record<string, unknown>;
  error?: string;
  failed_step?: string;
}

// Resolves ${env:VAR}, ${args:KEY}, and ${state:KEY} in step args.
// Anything unmatched stays literal — that's deliberate, so a CSS selector with
// a $ in it doesn't get mangled.
function interpolate(value: unknown, env: NodeJS.ProcessEnv, args: Record<string, unknown>, state: Record<string, unknown>): unknown {
  if (typeof value !== "string") {
    if (Array.isArray(value)) return value.map((v) => interpolate(v, env, args, state));
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = interpolate(v, env, args, state);
      return out;
    }
    return value;
  }
  return value.replace(/\$\{(env|args|state):([A-Za-z][A-Za-z0-9_]*)\}/g, (_m, src, key) => {
    if (src === "env") return Object.hasOwn(env, key) ? (env[key] ?? "") : "";
    if (src === "args") return Object.hasOwn(args, key) ? String(args[key] ?? "") : "";
    if (src === "state") return Object.hasOwn(state, key) ? String(state[key] ?? "") : "";
    return _m;
  });
}

export class FlowRunner {
  constructor(
    private readonly config: Config,
    private readonly logger: Logger,
    private readonly sessions: SessionManager,
  ) {}

  async loadFlow(flow_id: string): Promise<FlowDefinition> {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(flow_id)) {
      throw new Error("flow_id must match /^[a-z0-9][a-z0-9_-]{0,63}$/i");
    }
    const base = resolve(this.config.FLOWS_DIR);
    const filePath = resolve(base, `${flow_id}.yaml`);
    if (!filePath.startsWith(base + sep)) {
      throw new Error("flow_id escapes FLOWS_DIR");
    }
    const text = await readFile(filePath, "utf8");
    const def = parseYaml(text) as FlowDefinition;
    if (def.id !== flow_id) throw new Error(`flow file id mismatch: file=${def.id} requested=${flow_id}`);
    if (!Array.isArray(def.steps)) throw new Error("flow has no steps[]");
    return def;
  }

  async run(opts: { session_id: string; flow_id: string; args?: Record<string, unknown> }): Promise<FlowOutput> {
    const session = this.sessions.get(opts.session_id);
    if (!session) return { ok: false, error: "SESSION_NOT_FOUND" };

    const def = await this.loadFlow(opts.flow_id);
    const flowArgs = opts.args ?? {};
    const state: Record<string, unknown> = {};
    const secretStateKeys = new Set<string>();
    const publicState = (): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(state)) {
        if (!secretStateKeys.has(k)) out[k] = v;
      }
      return out;
    };
    const isFlowEnvAllowed = (k: string): boolean =>
      /^(?:CLERK_|FLOW_|PUBLIC_|SEED_)/.test(k) && !/(?:SECRET|TOKEN|PASS|KEY|AUTH)/i.test(k);
    const page = session.page;
    const stepLog = this.logger.child({ flow: opts.flow_id, session_id: opts.session_id });

    for (const rawStep of def.steps) {
      if (rawStep.when && !state[rawStep.when]) {
        stepLog.debug({ step_id: rawStep.id, when: rawStep.when }, "step skipped");
        continue;
      }
      const mergedEnv: NodeJS.ProcessEnv = {};
      for (const [k, v] of Object.entries(this.config)) {
        if ((typeof v === "string" || typeof v === "number" || typeof v === "boolean") && isFlowEnvAllowed(k)) {
          mergedEnv[k] = String(v);
        }
      }
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && isFlowEnvAllowed(k)) mergedEnv[k] = v;
      }
      const step: FlowStep = {
        ...rawStep,
        args: interpolate(rawStep.args ?? {}, mergedEnv, flowArgs, state) as Record<string, unknown>,
      };
      stepLog.debug({ step_id: step.id, type: step.type }, "step");

      try {
        const result = await this.runStep(step, page, state, secretStateKeys);
        if (result?.terminate) {
          return { ok: true, output: publicState() };
        }
      } catch (err) {
        if (step.optional) {
          // A wait that times out means "not there", so the flow records that and goes on.
          if (step.type === "wait_for" && step.args?.into) state[String(step.args.into)] = false;
          stepLog.info({ step_id: step.id ?? step.type, reason: (err as Error).message }, "optional step failed; continuing");
          continue;
        }
        return {
          ok: false,
          error: (err as Error).message,
          failed_step: step.id ?? step.type,
        };
      }
    }
    return { ok: true, output: publicState() };
  }

  private async runStep(
    step: FlowStep,
    page: Page,
    state: Record<string, unknown>,
    secretStateKeys: Set<string>,
  ): Promise<{ terminate?: boolean } | undefined> {
    const a = step.args ?? {};
    switch (step.type) {
      case "goto": {
        // Same SSRF policy as the /goto route — a flow's goto url can be
        // interpolated from caller-supplied ${args:...}, so it must not be
        // pointable at loopback / metadata / sibling docker services.
        await gotoWithNavigationGuard(page, String(a.url));
        return;
      }
      case "click_text": {
        const loc = page.getByText(String(a.text), { exact: a.exact === true });
        await (typeof a.nth === "number" ? loc.nth(a.nth) : loc.first()).click();
        return;
      }
      case "click_selector": {
        await page.locator(String(a.selector)).first().click();
        return;
      }
      case "fill": {
        await page.locator(String(a.selector)).first().fill(String(a.value));
        return;
      }
      case "wait_for": {
        await page.locator(String(a.selector)).first().waitFor({
          state: (a.state as "visible" | "attached" | "hidden" | "detached") ?? "visible",
          timeout: typeof a.timeout_ms === "number" ? a.timeout_ms : undefined,
        });
        if (a.into) state[String(a.into)] = true;
        return;
      }
      case "assert_visible": {
        const visible = await page.locator(String(a.selector)).first().isVisible();
        if (!visible) throw new Error(`assert_visible failed: ${String(a.selector)} not visible`);
        return;
      }
      case "get_text": {
        const text = await page.locator(String(a.selector)).first().innerText();
        state[String(a.into ?? "text")] = text;
        return;
      }
      case "check_url": {
        const current = page.url();
        const needle = typeof a.contains === "string" ? a.contains : String(a.contains ?? "");
        const matched = needle.length > 0 && String(current).includes(needle);
        if (matched && step.on_match === "return_ok") return { terminate: true };
        if (!matched && a.required === true) {
          throw new Error(`check_url required mismatch: current=${logSafeUrl(current)} contains=${needle}`);
        }
        return;
      }
      case "imap_wait_code": {
        // The credential read happens inside fetchVerificationCode. We never pass
        // creds through the YAML or step args — they come from env at call time.
        const code = await fetchVerificationCode(this.config, this.logger, {
          subjectPattern: a.subject_pattern ? String(a.subject_pattern) : undefined,
          since: typeof a.since_ms === "number" ? Date.now() - a.since_ms : Date.now() - 5 * 60_000,
        });
        const stateKey = String(a.into ?? "code");
        secretStateKeys.add(stateKey);
        state[stateKey] = code;
        return;
      }
      case "log": {
        const safeLogState: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(state)) {
          safeLogState[k] = secretStateKeys.has(k) ? "[REDACTED]" : v;
        }
        this.logger.info({ flow_state: safeLogState, message: a.message }, "flow log");
        return;
      }
      default:
        throw new Error(`unknown step type: ${step.type}`);
    }
  }
}
