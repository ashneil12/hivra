// The tiles Launch offers: one per agent or computer that can start today.
// Shared so other pages (Home's "Try next") name and describe a thing in the
// same words Launch does.

import {
  Activity,
  AppWindow,
  Bot,
  Boxes,
  Code2,
  Cpu,
  GitBranch,
  Globe,
  Layers,
  Monitor,
  Orbit,
  Terminal,
  TerminalSquare,
  Triangle,
  Users,
  Waves,
  Workflow,
  type LucideIcon,
} from "lucide-react";

import { getAgent } from "@/lib/hivra/agent-catalog";
import { isCatalogAppId } from "@/lib/hivra/catalog-manifests/ids";
import { getClientCatalogTier, isClientCatalogAppLaunchable, type CatalogTier } from "@/lib/hivra/catalog-manifests/client-index";
import { buildClientLaunchTiles } from "@/lib/hivra/catalog-manifests/client-launch-index";
import type { CatalogAppIconKey } from "@/lib/hivra/catalog-manifests/schema";
import { HERMES_LAUNCH_PROFILE } from "@/lib/hermes-computer/launch-lane";
import { PROFILE_DETAILS, type LaunchProfileId } from "@/lib/launch/contracts";

const CATALOG_ICON_MAP: Record<CatalogAppIconKey, LucideIcon> = {
  bot: Bot,
  code: Code2,
  cpu: Cpu,
  globe: Globe,
  layers: Layers,
  terminal: Terminal,
  workflow: Workflow,
  git: GitBranch,
  activity: Activity,
};

export type ChooseTile = { id: LaunchProfileId; name: string; description: string; icon: LucideIcon | null; catalogTier?: CatalogTier };

export const CLAUDE_SANDBOX_TILE: ChooseTile = {
  id: "claude-code-sandbox", name: "Claude Code (sandbox)", icon: Code2,
  description: "Claude Code's native interface in your browser, in a lightweight sandbox with persistent files.",
};

const AGENT_TILES: readonly ChooseTile[] = [
  { id: "claude-code", name: "Claude Code", description: "Anthropic's coding agent. Sign in with your Claude account, or run it on Hivra credits.", icon: Code2 },
  { id: "codex", name: "Codex", description: "OpenAI's coding agent. Sign in with ChatGPT after it opens.", icon: Boxes },
  { id: "hermes", name: "Hermes", description: "A general-purpose agent for research and automation.", icon: Bot },
  // Hermes as a Hivra computer, where that lane is on: it takes the Hermes tile's place.
  { id: "hermes-computer", name: "Hermes", description: "The official Hermes Agent, in its own web UI, on its own computer.", icon: Bot },
  { id: "openclaw", name: "OpenClaw", description: "An agent you reach from your messaging apps, on a computer that stays on.", icon: Cpu },
  { id: "agent-zero", name: "Agent Zero", description: "An autonomous agent with its own dashboard and browser.", icon: Orbit },
  { id: "openbot", name: "OpenBot", description: "CopilotKit's open-source AI coworkers, in OpenBot's own workspace.", icon: Users },
  { id: "nuphos", name: "Nuphos", description: "Claude Code your team chats with from the Nuphos app, on its own computer.", icon: Users },
  { id: "aeon", name: "Aeon", description: "An agent framework that runs its work on your GitHub.", icon: Triangle },
  { id: "deepseek-harness", name: "DeepSeek Harness", description: "DeepSeek's coding agent, in its own interface. Runs on DeepSeek V4.1 Flash.", icon: Waves },
  ...buildClientLaunchTiles(CATALOG_ICON_MAP).map(tile => ({ ...tile, catalogTier: getClientCatalogTier(tile.id) ?? undefined })),
];

export const COMPUTER_TILES: readonly ChooseTile[] = [
  { id: "ubuntu-server", name: "Linux computer", description: "A headless Linux VM with Terminal and Files on Hivra Cloud or your connected server.", icon: Terminal },
  { id: "ubuntu-desktop", name: "Ubuntu Desktop", description: "A desktop, terminal and files you open in your browser.", icon: Monitor },
  { id: "linux-terminal", name: "Linux Sandbox", description: "One-shot shell commands and a persistent workspace on a server you've connected.", icon: TerminalSquare },
  { id: "omarchy", name: "Omarchy", description: "A ready-made Omarchy desktop you open in your browser.", icon: null },
  { id: "windows", name: "Windows (your ISO)", description: "Install Windows from your own ISO on a server you connected.", icon: AppWindow },
];

/** The agent tiles Launch shows. Hermes has one tile, for the lane in use, and
 * a self-hosted installation has no Hivra Cloud, so an agent that runs only
 * there isn't offered. */
function tileTierRank(tile: ChooseTile): number {
  if (tile.catalogTier === "verified") return 1;
  if (tile.catalogTier === "community") return 2;
  return 0;
}

export function offeredAgentTiles(options: {
  selfHosted: boolean;
  hermesProfile?: LaunchProfileId;
}): ChooseTile[] {
  const { selfHosted, hermesProfile = HERMES_LAUNCH_PROFILE } = options;
  return AGENT_TILES
    .filter(tile => {
      const runtimeId = PROFILE_DETAILS[tile.id].runtimeId;
      return isCatalogAppId(runtimeId)
        ? isClientCatalogAppLaunchable(runtimeId)
        : getAgent(runtimeId)?.available === true;
    })
    .filter(tile => (tile.id !== "hermes" && tile.id !== "hermes-computer") || tile.id === hermesProfile)
    .filter(tile => !selfHosted || PROFILE_DETAILS[tile.id].ownServer)
    .map((tile, index) => ({ tile, index }))
    .sort((a, b) => tileTierRank(a.tile) - tileTierRank(b.tile) || a.index - b.index)
    .map(entry => entry.tile);
}
