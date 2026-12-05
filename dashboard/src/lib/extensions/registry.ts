export interface ExtensionNavItem {
  id: string;
  label: string;
  href: string;
  section: "primary" | "secondary" | "settings";
  order?: number;
}

export interface ExtensionSettingsSection {
  id: string;
  heading: string;
  description?: string;
  href: string;
  order?: number;
}

export interface McpToolGuardContext {
  userId: string;
  tokenId?: string;
  scopes: readonly string[];
}

export type McpToolGuard = (toolName: string, context: McpToolGuardContext) => string | null;
export type PagePropsProvider = (context: Record<string, unknown>) => Record<string, unknown>;

export class ExtensionRegistry {
  private navItems = new Map<string, ExtensionNavItem>();
  private settingsSections = new Map<string, ExtensionSettingsSection>();
  private pageProps = new Map<string, PagePropsProvider[]>();
  private mcpToolGuards: McpToolGuard[] = [];

  registerNavItem(item: ExtensionNavItem): void {
    this.navItems.set(item.id, item);
  }

  getNavItems(section?: ExtensionNavItem["section"]): ExtensionNavItem[] {
    const items = [...this.navItems.values()];
    const filtered = section ? items.filter((i) => i.section === section) : items;
    return filtered.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }

  registerSettingsSection(section: ExtensionSettingsSection): void {
    this.settingsSections.set(section.id, section);
  }

  getSettingsSections(): ExtensionSettingsSection[] {
    return [...this.settingsSections.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }

  registerPagePropsProvider(page: string, provider: PagePropsProvider): void {
    const existing = this.pageProps.get(page) ?? [];
    existing.push(provider);
    this.pageProps.set(page, existing);
  }

  resolvePageProps(page: string, context: Record<string, unknown> = {}): Record<string, unknown> {
    const providers = this.pageProps.get(page) ?? [];
    let merged: Record<string, unknown> = {};
    for (const provider of providers) {
      merged = { ...merged, ...provider(context) };
    }
    return merged;
  }

  registerMcpToolGuard(guard: McpToolGuard): void {
    this.mcpToolGuards.push(guard);
  }

  evaluateMcpToolGuards(toolName: string, context: McpToolGuardContext): string | null {
    for (const guard of this.mcpToolGuards) {
      const refusal = guard(toolName, context);
      if (typeof refusal === "string" && refusal.trim()) {
        return refusal.trim();
      }
    }
    return null;
  }

  reset(): void {
    this.navItems.clear();
    this.settingsSections.clear();
    this.pageProps.clear();
    this.mcpToolGuards = [];
  }
}

const globalRegistry = new ExtensionRegistry();

export function getExtensionRegistry(): ExtensionRegistry {
  return globalRegistry;
}

export function resetExtensionRegistry(): void {
  globalRegistry.reset();
}
