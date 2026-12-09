/**
 * "Your agent is ready" transactional email.
 *
 * Sent once when a newly launched Hivra agent or app genuinely finishes
 * starting up and passes readiness verification (both the VM gateway and, for
 * catalog/GitHub apps, the live app container itself). Allows users to close
 * the launch tab and come back when the email arrives.
 *
 * Best-effort: never throws and never blocks or rolls back launch completion.
 */

import { Resend } from "resend";
import { clerkClient } from "@clerk/nextjs/server";

import { pickVerifiedSdkEmail } from "@/lib/email/clerk-verified-email";
import { resolveFromEmail, resolveReplyToEmail } from "@/lib/email/config";
import {
  escapeHtml,
  greeting,
  htmlGreeting,
  htmlParagraph,
  shellHtml,
  type LifecycleEmailContent,
} from "@/lib/email/lifecycle";
import { log } from "@/lib/logger";
import { SITE_URL } from "@/lib/seo-urls";

const LOG_SOURCE = "agent-launch-ready-email";

export interface AgentLaunchReadyEmailParams {
  agentId: string;
  agentName?: string | null;
  firstName?: string | null;
}

export interface SendAgentLaunchReadyEmailParams {
  userId: string;
  agentId: string;
  agentName?: string | null;
}

export type AgentLaunchReadySendResult =
  | { sent: true; messageId?: string }
  | { sent: false; reason: "not_configured" | "no_email" | "send_failed"; errorMessage?: string };

export function buildAgentLaunchReadyEmail(params: AgentLaunchReadyEmailParams): LifecycleEmailContent {
  const name = params.agentName?.trim() || "Your agent";
  const ctaUrl = `${SITE_URL}/dashboard/agent/${encodeURIComponent(params.agentId)}`;
  const subject = `${name} is ready on Hivra`;
  const intro = `${name} finished starting up and is live now. Open it in your browser whenever you're ready.`;

  const text = [
    greeting(params.firstName),
    "",
    intro,
    "",
    `Open ${name}: ${ctaUrl}`,
    "",
    "Hivra",
  ].join("\n");

  const safeName = escapeHtml(name);
  const html = shellHtml({
    preheader: `${safeName} is live and ready to open.`,
    eyebrow: "Ready",
    title: `${safeName} is ready.`,
    body: [htmlGreeting(params.firstName), htmlParagraph(escapeHtml(intro))].join("\n"),
    ctaText: `Open ${safeName}`,
    ctaUrl,
    footerNote: "You received this because you launched a computer on Hivra.",
  });

  return { subject, text, html, ctaUrl };
}

async function resolveVerifiedRecipient(
  userId: string,
): Promise<{ email: string; firstName: string | null } | null> {
  try {
    const client = await clerkClient();
    const user = await client.users.getUser(userId);
    const email = pickVerifiedSdkEmail(user);
    if (!email) return null;
    const firstName = typeof user.firstName === "string" && user.firstName.trim() ? user.firstName.trim() : null;
    return { email, firstName };
  } catch {
    return null;
  }
}

export async function sendAgentLaunchReadyEmail(
  params: SendAgentLaunchReadyEmailParams,
): Promise<AgentLaunchReadySendResult> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    return { sent: false, reason: "not_configured" };
  }

  const recipient = await resolveVerifiedRecipient(params.userId);
  if (!recipient) {
    return { sent: false, reason: "no_email" };
  }

  const content = buildAgentLaunchReadyEmail({
    agentId: params.agentId,
    agentName: params.agentName,
    firstName: recipient.firstName,
  });

  try {
    const resend = new Resend(apiKey);
    const { data, error } = await resend.emails.send(
      {
        from: resolveFromEmail(),
        to: recipient.email,
        replyTo: resolveReplyToEmail(),
        subject: content.subject,
        text: content.text,
        html: content.html,
      },
      { idempotencyKey: `agent-launch-ready/${params.agentId}` },
    );
    if (error) {
      log.warn("agent launch ready email Resend send failed", {
        source: LOG_SOURCE,
        agentId: params.agentId,
        errorName: error.name,
        errorMessage: error.message,
      });
      return { sent: false, reason: "send_failed", errorMessage: error.message };
    }
    return { sent: true, messageId: data?.id };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn("agent launch ready email Resend threw", {
      source: LOG_SOURCE,
      agentId: params.agentId,
      errorMessage: msg,
    });
    return { sent: false, reason: "send_failed", errorMessage: msg };
  }
}
