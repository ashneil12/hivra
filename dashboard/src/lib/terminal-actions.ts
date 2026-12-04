export type PalettePromptKind = "input" | "pick" | "confirm";

export interface PalettePickItem {
  id: string;
  title: string;
  subtitle?: string;
  detail?: string;
  selected?: boolean;
}

export interface PalettePromptRequest {
  promptId: string;
  kind: PalettePromptKind;
  title: string;
  placeholder?: string;
  value?: string;
  confirmLabel?: string;
  items?: PalettePickItem[];
  multiple?: boolean;
}

export interface PalettePromptResponse {
  promptId: string;
  cancelled: boolean;
  value?: string;
  values?: string[];
  confirmed?: boolean;
}

export type ActionArgType = "string" | "string?" | "number" | "number?" | "boolean" | "boolean?";

export interface DeclarativeTerminalAction {
  name: string;
  title: string;
  description?: string;
  category?: string;
  shortcut?: string;
  keywords?: string[];
  args?: Record<string, ActionArgType>;
  commandTemplate?: string;
}

export type KeyModeName = "normal" | "resize" | "navigate";

export function validateActionArgs(
  action: DeclarativeTerminalAction,
  provided: Record<string, unknown>
): { ok: true; coerced: Record<string, string> } | { ok: false; error: string } {
  const schema = action.args ?? {};
  const coerced: Record<string, string> = {};

  for (const key of Object.keys(provided)) {
    if (!(key in schema)) {
      return { ok: false, error: `Unknown argument "${key}" for action "${action.name}"` };
    }
  }

  for (const [key, spec] of Object.entries(schema)) {
    const optional = spec.endsWith("?");
    const baseType = optional ? spec.slice(0, -1) : spec;
    const val = provided[key];
    if (val === undefined || val === null || val === "") {
      if (!optional) {
        return { ok: false, error: `Missing required argument "${key}" for action "${action.name}"` };
      }
      continue;
    }
    if (baseType === "number") {
      const n = typeof val === "number" ? val : Number(val);
      if (!Number.isFinite(n)) {
        return { ok: false, error: `Argument "${key}" must be a number` };
      }
      coerced[key] = String(n);
    } else if (baseType === "boolean") {
      if (typeof val === "boolean") {
        coerced[key] = val ? "true" : "false";
      } else if (val === "true" || val === "false") {
        coerced[key] = val;
      } else {
        return { ok: false, error: `Argument "${key}" must be a boolean` };
      }
    } else {
      coerced[key] = String(val);
    }
  }

  return { ok: true, coerced };
}

export function renderActionCommand(template: string, args: Record<string, string>): string {
  return template.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, key: string) => args[key] ?? "");
}

export const BUILTIN_TERMINAL_ACTIONS: DeclarativeTerminalAction[] = [
  {
    name: "new_tab",
    title: "Terminal: New Tab",
    description: "Open another persistent shell tab in this workspace",
    category: "Terminal",
    shortcut: "Alt+N",
    keywords: ["shell", "window", "open"],
  },
  {
    name: "rename_tab",
    title: "Terminal: Rename Active Tab…",
    description: "Give the current terminal tab a task label (e.g. tests, logs, api)",
    category: "Terminal",
    keywords: ["label", "title"],
  },
  {
    name: "nav_back",
    title: "Navigate: Back to Previous Pane",
    description: "Jump to the terminal tab you visited before this one",
    category: "Navigate",
    shortcut: "⌘[",
    keywords: ["history", "previous"],
  },
  {
    name: "nav_forward",
    title: "Navigate: Forward to Next Pane",
    description: "Step forward in terminal navigation history",
    category: "Navigate",
    shortcut: "⌘]",
    keywords: ["history", "next"],
  },
  {
    name: "next_tab",
    title: "Switch to next terminal tab",
    description: "Cycle to the next open terminal tab",
    category: "Navigate",
    shortcut: "⌘⇧]",
    keywords: ["tab", "cycle", "next", "switch"],
  },
  {
    name: "jump_next_attention",
    title: "Jump to next waiting terminal",
    description: "Switch straight to the next terminal or agent that needs your input",
    category: "Navigate",
    shortcut: "⌘⇧A",
    keywords: ["inbox", "attention", "waiting", "agent", "next"],
  },
  {
    name: "clear_done_attention",
    title: "Clear finished notifications",
    description: "Remove completed and failed items from the Needs Attention inbox while keeping waiting ones",
    category: "Inbox",
    keywords: ["inbox", "clear", "done", "dismiss", "attention", "notifications"],
  },
  {
    name: "copy_agent_setup",
    title: "Connect your AI coding agents",
    description: "Copy the 1-line setup command so Claude Code, Codex, Cursor, and other agents automatically know Hivra",
    category: "Agents",
    keywords: ["claude", "codex", "cursor", "skill", "hook", "mcp", "setup"],
  },
  {
    name: "copy_attach_command",
    title: "Open in your own terminal",
    description: "Keep working in Ghostty, iTerm2, Warp, Kitty, or VS Code",
    category: "Terminal",
    keywords: ["ghostty", "iterm", "warp", "kitty", "attach"],
  },
];
