import type { TabProgramStatusSummary } from "@/lib/program-status";

export interface AttentionInboxItem {
  key: string;
  instanceId: string;
  tabId: string;
  tabTitle: string;
  summary: TabProgramStatusSummary;
}

type Listener = () => void;

const items = new Map<string, AttentionInboxItem>();
const listeners = new Set<Listener>();
let cachedSnapshot: AttentionInboxItem[] = [];

function emit() {
  cachedSnapshot = [...items.values()].sort((a, b) => {
    const prio = (s: TabProgramStatusSummary["state"]) =>
      s === "blocked" ? 3 : s === "error" ? 2 : 1;
    const diff = prio(b.summary.state) - prio(a.summary.state);
    if (diff !== 0) return diff;
    return b.summary.updatedAt.localeCompare(a.summary.updatedAt);
  });
  for (const listener of listeners) {
    listener();
  }
}

export function attentionItemKey(instanceId: string, tabId: string): string {
  return `${instanceId}::${tabId}`;
}

export function publishBlockAttention(
  instanceId: string,
  tabId: string,
  tabTitle: string,
  summary: TabProgramStatusSummary | null
): void {
  const key = attentionItemKey(instanceId, tabId);
  if (!summary || (summary.state !== "blocked" && summary.state !== "done" && summary.state !== "error")) {
    if (items.delete(key)) {
      emit();
    }
    return;
  }
  const prev = items.get(key);
  if (
    prev &&
    prev.tabTitle === tabTitle &&
    prev.summary.state === summary.state &&
    prev.summary.kind === summary.kind &&
    prev.summary.app === summary.app &&
    prev.summary.title === summary.title &&
    prev.summary.msg === summary.msg &&
    prev.summary.progress === summary.progress &&
    prev.summary.updatedAt === summary.updatedAt
  ) {
    return;
  }
  if (items.size >= 500 && !items.has(key)) { const oldest = items.keys().next().value; if (oldest !== undefined) items.delete(oldest); }
  items.set(key, { key, instanceId, tabId, tabTitle, summary });
  emit();
}

export function clearBlockAttention(instanceId: string, tabId: string): void {
  if (items.delete(attentionItemKey(instanceId, tabId))) {
    emit();
  }
}

export function clearCompletedAttention(instanceId?: string): string[] {
  const clearedTabIds: string[] = [];
  for (const [key, item] of [...items.entries()]) {
    if (instanceId && item.instanceId !== instanceId) continue;
    if (item.summary.state === "blocked") continue;
    items.delete(key);
    clearedTabIds.push(item.tabId);
  }
  if (clearedTabIds.length > 0) {
    emit();
  }
  return clearedTabIds;
}

export function clearInstanceAttention(instanceId: string): void {
  const prefix = `${instanceId}::`;
  let removed = false;
  for (const key of [...items.keys()]) {
    if (key.startsWith(prefix)) {
      items.delete(key);
      removed = true;
    }
  }
  if (removed) {
    emit();
  }
}

export function clearAllAttentionForTests(): void {
  items.clear();
  emit();
}

export function getAttentionInboxSnapshot(): AttentionInboxItem[] {
  return cachedSnapshot;
}

export function subscribeAttentionInbox(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export interface TerminalNavLocation {
  instanceId: string;
  tabId: string;
}

export class TerminalNavigationHistory {
  private stack: TerminalNavLocation[] = [];
  private index = -1;
  private maxEntries: number;

  constructor(maxEntries = 100) {
    this.maxEntries = maxEntries;
  }

  visit(loc: TerminalNavLocation): void {
    const current = this.current();
    if (current && current.instanceId === loc.instanceId && current.tabId === loc.tabId) {
      return;
    }
    if (this.index < this.stack.length - 1) {
      this.stack = this.stack.slice(0, this.index + 1);
    }
    this.stack.push(loc);
    if (this.stack.length > this.maxEntries) {
      this.stack.shift();
    }
    this.index = this.stack.length - 1;
  }

  remove(loc: TerminalNavLocation): void {
    const filtered: TerminalNavLocation[] = [];
    let nextIndex = this.index;
    for (let i = 0; i < this.stack.length; i++) {
      const entry = this.stack[i];
      if (entry.instanceId === loc.instanceId && entry.tabId === loc.tabId) {
        if (i <= this.index) {
          nextIndex -= 1;
        }
        continue;
      }
      const prev = filtered[filtered.length - 1];
      if (prev && prev.instanceId === entry.instanceId && prev.tabId === entry.tabId) {
        if (i <= this.index) {
          nextIndex -= 1;
        }
        continue;
      }
      filtered.push(entry);
    }
    this.stack = filtered;
    if (filtered.length === 0) {
      this.index = -1;
    } else {
      this.index = Math.max(0, Math.min(nextIndex, filtered.length - 1));
    }
  }

  canGoBack(): boolean {
    return this.index > 0;
  }

  canGoForward(): boolean {
    return this.index >= 0 && this.index < this.stack.length - 1;
  }

  back(): TerminalNavLocation | null {
    if (!this.canGoBack()) return null;
    this.index -= 1;
    return this.stack[this.index] ?? null;
  }

  forward(): TerminalNavLocation | null {
    if (!this.canGoForward()) return null;
    this.index += 1;
    return this.stack[this.index] ?? null;
  }

  current(): TerminalNavLocation | null {
    return this.index >= 0 ? (this.stack[this.index] ?? null) : null;
  }
}
