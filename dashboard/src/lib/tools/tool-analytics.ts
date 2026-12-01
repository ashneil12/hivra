"use client";

import { captureClient } from "@/lib/telemetry/posthog-client";

export type ToolCopyKind = "command" | "config" | "summary" | "agent_prompt" | "ics";
export type ToolCiteFormat = "text" | "html";
export type ToolCtaPlacement = "inline" | "closing";

export function trackToolCopy(slug: string, kind: ToolCopyKind): void {
  captureClient("tool_result_copied", { slug, kind });
}

export function trackToolShare(slug: string): void {
  captureClient("tool_link_shared", { slug });
}

export function trackToolCite(slug: string, format: ToolCiteFormat): void {
  captureClient("tool_cite_copied", { slug, format });
}

export function trackToolCta(
  slug: string,
  placement: ToolCtaPlacement,
  href: string,
  state?: string,
): void {
  captureClient("tool_cta_clicked", {
    slug,
    placement,
    href,
    ...(state ? { state } : {}),
  });
}
