"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Send } from "lucide-react";

import styles from "@/app/tools/tools.module.css";
import { monthYear } from "@/lib/tools/month-year";
import { trackToolCopy, trackToolCta, trackToolShare } from "@/lib/tools/tool-analytics";
import {
  WEBHOOK_DEBUGGER_PARAM_KEYS,
  absoluteLinkFor,
  currentSearch,
  parseWebhookDebuggerParams,
  replaceToolSearch,
  serializeWebhookDebuggerParams,
} from "@/lib/tools/tool-params";
import {
  CATCHER_RUNTIMES,
  WEBHOOK_DEBUGGER_CTA,
  WEBHOOK_DEBUGGER_DEFAULTS,
  WEBHOOK_DEBUGGER_FACTS,
  WEBHOOK_PRESETS,
  WEBHOOK_PRESET_SPECS,
  buildEchoCurl,
  buildLocalCatcherScript,
  clampPort,
  formatWebhookSummary,
  type CatcherRuntime,
  type WebhookDebuggerInput,
  type WebhookPreset,
} from "@/lib/tools/webhook-debugger";
import CopyButton from "./CopyButton";

const SLUG = "agent-webhook-debugger";

async function computeBrowserHmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export default function WebhookDebuggerTool() {
  const [input, setInput] = useState<WebhookDebuggerInput>(WEBHOOK_DEBUGGER_DEFAULTS);
  const [payloadText, setPayloadText] = useState<string>(
    WEBHOOK_PRESET_SPECS[WEBHOOK_DEBUGGER_DEFAULTS.preset].payload,
  );
  const [echoResponse, setEchoResponse] = useState<string | null>(null);
  const [echoStatus, setEchoStatus] = useState<string>("Ready");
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);

  // Offline HMAC verifier (secret never leaves browser).
  const [hmacSecret, setHmacSecret] = useState("");
  const [hmacSig, setHmacSig] = useState("");
  const [computedHmac, setComputedHmac] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    const parsed = parseWebhookDebuggerParams(currentSearch());
    setInput(parsed);
    setPayloadText(WEBHOOK_PRESET_SPECS[parsed.preset].payload);
    setHydrated(true);
  }, []);

  const shareSearch = serializeWebhookDebuggerParams(input);

  useEffect(() => {
    if (!hydrated) return;
    replaceToolSearch(shareSearch, WEBHOOK_DEBUGGER_PARAM_KEYS);
  }, [hydrated, shareSearch]);

  useEffect(() => {
    let active = true;
    if (!hmacSecret.trim()) {
      setComputedHmac(null);
      return;
    }
    if (typeof crypto === "undefined" || !crypto.subtle) {
      setComputedHmac(null);
      return;
    }
    computeBrowserHmacHex(hmacSecret, payloadText)
      .then((hex) => {
        if (active) setComputedHmac(hex);
      })
      .catch(() => {
        if (active) setComputedHmac(null);
      });
    return () => {
      active = false;
    };
  }, [hmacSecret, payloadText]);

  const origin = typeof window === "undefined" ? "https://hivra.cloud" : window.location.origin;
  const curlCmd = buildEchoCurl(input.preset, origin);
  const catcherScript = buildLocalCatcherScript(input.runtime, input.port);

  const shareUrl = () =>
    typeof window === "undefined"
      ? `https://hivra.cloud/tools/${SLUG}${shareSearch ? `?${shareSearch}` : ""}`
      : absoluteLinkFor(shareSearch);

  async function sendLiveEcho() {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setEchoStatus("Sending...");
    try {
      const [hdrName, hdrVal] = WEBHOOK_PRESET_SPECS[input.preset].eventHeader.split(/:\s*/);
      const res = await fetch(`/api/public/echo?preset=${encodeURIComponent(input.preset)}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(hdrName && hdrVal ? { [hdrName]: hdrVal } : {}),
        },
        body: payloadText,
      });
      const data = await res.json().catch(() => ({ ok: false, status: res.status, error: "Non-JSON response from /api/public/echo." }));
      setEchoStatus(`HTTP ${res.status}`);
      setEchoResponse(JSON.stringify(data, null, 2));
    } catch {
      setEchoStatus("Request failed");
      setEchoResponse(JSON.stringify({ ok: false, error: "Could not reach /api/public/echo." }, null, 2));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  const cleanSigInput = hmacSig.trim().replace(/^sha256=/i, "").toLowerCase();
  const sigMatches =
    computedHmac !== null && cleanSigInput.length > 0 ? computedHmac === cleanSigInput : null;

  return (
    <div className={styles.tool}>
      <div className={styles.inputsTwo}>
        <div>
          <label className={styles.label} htmlFor="wd-preset">
            Webhook payload preset
          </label>
          <select
            id="wd-preset"
            className={styles.field}
            value={input.preset}
            onChange={(e) => {
              const next = e.target.value as WebhookPreset;
              setInput((prev) => ({ ...prev, preset: next }));
              setPayloadText(WEBHOOK_PRESET_SPECS[next].payload);
            }}
          >
            {WEBHOOK_PRESETS.map((key) => (
              <option key={key} value={key}>
                {WEBHOOK_PRESET_SPECS[key].label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="wd-runtime">
            Local catcher language
          </label>
          <select
            id="wd-runtime"
            className={styles.field}
            value={input.runtime}
            onChange={(e) => setInput((prev) => ({ ...prev, runtime: e.target.value as CatcherRuntime }))}
          >
            {CATCHER_RUNTIMES.map((rt) => (
              <option key={rt} value={rt}>
                {rt === "python" ? "Python 3 (zero dependencies)" : "Node.js (zero dependencies)"}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className={styles.label} htmlFor="wd-port">
            Local listener port (1024 to 65535)
          </label>
          <input
            id="wd-port"
            className={styles.field}
            type="number"
            min={1024}
            max={65535}
            value={input.port}
            onChange={(e) => setInput((prev) => ({ ...prev, port: clampPort(Number(e.target.value)) }))}
          />
        </div>

        <div>
          <span className={styles.label}>Live keyless echo endpoint</span>
          <button
            type="button"
            className={[styles.smallButton, styles.iconButton].join(" ")}
            onClick={sendLiveEcho}
            disabled={sending}
            style={{ width: "100%", justifyContent: "center", minHeight: 42 }}
          >
            <Send size={14} aria-hidden="true" />
            {sending ? "Sending to /api/public/echo..." : "Send test POST to /api/public/echo"}
          </button>
          <p className={styles.hint}>Zero auth, zero CAPTCHA, cookies and auth headers stripped.</p>
        </div>
      </div>

      <div style={{ marginBottom: 20 }}>
        <label className={styles.label} htmlFor="wd-payload">
          JSON payload (used for live echo test and offline HMAC check)
        </label>
        <textarea
          id="wd-payload"
          className={styles.field}
          rows={6}
          value={payloadText}
          onChange={(e) => setPayloadText(e.target.value)}
          style={{ fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)", fontSize: 13 }}
        />
      </div>

      <div className={styles.stats}>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Echo endpoint</span>
          <span className={styles.statValue} style={{ fontSize: 18 }}>
            /api/public/echo
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Payload limit</span>
          <span className={styles.statValue}>32 KiB</span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Last test status</span>
          <span
            className={[styles.statValue, echoStatus === "HTTP 200" ? styles.toneGood : null]
              .filter(Boolean)
              .join(" ")}
            data-testid="wd-status"
          >
            {echoStatus}
          </span>
        </div>
      </div>

      {echoResponse && (
        <div className={styles.pre}>
          <div className={styles.preHead}>
            <span className={styles.preLabel}>Live response from /api/public/echo</span>
            <CopyButton
              text={echoResponse}
              label="Copy JSON"
              copiedLabel="Copied"
              onCopied={() => trackToolCopy(SLUG, "summary")}
            />
          </div>
          <pre data-testid="wd-response">{echoResponse}</pre>
        </div>
      )}

      <div className={styles.pre}>
        <div className={styles.preHead}>
          <span className={styles.preLabel}>Agent curl command (keyless, no CAPTCHA)</span>
          <CopyButton
            text={curlCmd}
            label="Copy curl"
            copiedLabel="Copied"
            onCopied={() => trackToolCopy(SLUG, "command")}
          />
        </div>
        <pre data-testid="wd-curl">{curlCmd}</pre>
      </div>

      <div className={styles.pre}>
        <div className={styles.preHead}>
          <span className={styles.preLabel}>Local zero-dependency webhook catcher ({input.runtime})</span>
          <CopyButton
            text={catcherScript}
            label="Copy catcher"
            copiedLabel="Copied"
            onCopied={() => trackToolCopy(SLUG, "command")}
          />
        </div>
        <pre data-testid="wd-catcher">{catcherScript}</pre>
      </div>

      <div className={styles.panel}>
        <span className={styles.panelTitle}>Offline HMAC-SHA256 verifier (runs in Web Crypto, never sent)</span>
        <div className={styles.inputsTwo} style={{ marginBottom: 12 }}>
          <div>
            <label className={styles.label} htmlFor="wd-secret">
              Webhook signing secret (local only)
            </label>
            <input
              id="wd-secret"
              className={styles.field}
              type="password"
              value={hmacSecret}
              placeholder="whsec_test_..."
              onChange={(e) => setHmacSecret(e.target.value)}
            />
          </div>
          <div>
            <label className={styles.label} htmlFor="wd-sig">
              Signature header to compare (optional)
            </label>
            <input
              id="wd-sig"
              className={styles.field}
              type="text"
              value={hmacSig}
              placeholder="sha256=..."
              onChange={(e) => setHmacSig(e.target.value)}
            />
          </div>
        </div>
        {computedHmac ? (
          <p className={styles.hint} data-testid="wd-hmac-result">
            Expected <code>sha256={computedHmac}</code>
            {sigMatches === true ? " (Matches signature)" : sigMatches === false ? " (Does not match)" : ""}
          </p>
        ) : (
          <p className={styles.hint}>Type a signing secret above to compute the expected sha256 digest offline.</p>
        )}
      </div>

      <div className={styles.actionBar}>
        <span className={styles.actionBarLabel}>Share this debugger preset</span>
        <div className={styles.citeActions}>
          <CopyButton
            text={shareUrl}
            label="Copy link"
            copiedLabel="Link copied"
            onCopied={() => trackToolShare(SLUG)}
          />
          <CopyButton
            text={() => formatWebhookSummary(input, shareUrl())}
            label="Copy summary"
            copiedLabel="Summary copied"
            onCopied={() => trackToolCopy(SLUG, "summary")}
          />
        </div>
      </div>

      <p className={styles.note}>
        <strong className={styles.noteLead}>Privacy and limits:</strong> <code>/api/public/echo</code> is stateless
        and stores nothing. Cookies, Authorization headers, and internal proxy headers are stripped before echoing.
        Limited to {WEBHOOK_DEBUGGER_FACTS.rateLimitPerMinute} requests per minute per IP and 32 KiB per body. Docs
        checked as of {monthYear(WEBHOOK_DEBUGGER_FACTS.lastVerified)}.
      </p>

      <div className={styles.bridge}>
        <p>{WEBHOOK_DEBUGGER_CTA.body}</p>
        <Link
          href={WEBHOOK_DEBUGGER_CTA.href}
          className={styles.bridgeLink}
          onClick={() => trackToolCta(SLUG, "inline", WEBHOOK_DEBUGGER_CTA.href, input.preset)}
        >
          {WEBHOOK_DEBUGGER_CTA.linkLabel}
          <ArrowUpRight size={18} aria-hidden="true" />
        </Link>
      </div>
    </div>
  );
}
