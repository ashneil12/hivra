import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ConsoleMessage, Page, Response } from "@playwright/test";

export interface ViewportSpec {
  name: "desktop" | "mobile";
  width: number;
  height: number;
  enforceTapTargets: boolean;
}

export const UI_CONTRACT_VIEWPORTS: Record<"desktop" | "mobile", ViewportSpec> = {
  desktop: { name: "desktop", width: 1440, height: 900, enforceTapTargets: false },
  mobile: { name: "mobile", width: 390, height: 844, enforceTapTargets: true },
};

export const MIN_MOBILE_TAP_TARGET_PX = 44;

export const FORBIDDEN_PUBLIC_UI_TERMS: Array<{ term: string; pattern: RegExp }> = [
  { term: "gvisor", pattern: /\bgvisor\b/i },
  { term: "runsc", pattern: /\brunsc\b/i },
  { term: "Web Craft Studio", pattern: /\bweb\s+craft\s+studio\b/i },
  { term: "8B-12B", pattern: /\b8b\s*[-–—]\s*12b\b/i },
];

export interface RectLike {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TapTargetSample {
  selector: string;
  label: string;
  width: number;
  height: number;
}

export interface UiContractDomSnapshot {
  viewportName: string;
  scrollWidth: number;
  clientWidth: number;
  bodyText: string;
  undersizedTapTargets: TapTargetSample[];
  cookieBannerRect: RectLike | null;
  primaryInteractiveRects: Array<{ label: string; rect: RectLike }>;
}

export interface UiContractViolation {
  kind:
    | "horizontal-overflow"
    | "tap-target-too-small"
    | "console-error"
    | "page-error"
    | "http-5xx"
    | "cookie-banner-overlap"
    | "forbidden-public-term"
    | "blank-leading-video-frame";
  viewport?: string;
  detail: string;
}

export interface UiContractObserver {
  getViolations: () => UiContractViolation[];
  reset: () => void;
  detach: () => void;
}

export interface UiContractOptions {
  observer?: UiContractObserver;
  viewports?: ViewportSpec[];
  minTapTargetPx?: number;
  allowHorizontalOverflow?: boolean;
  allowCookieBannerOverlap?: boolean;
  checkForbiddenTerms?: boolean;
  videoPath?: string;
}

export function rectsOverlap(a: RectLike, b: RectLike, tolerancePx = 1): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
  const aRight = a.x + a.width;
  const aBottom = a.y + a.height;
  const bRight = b.x + b.width;
  const bBottom = b.y + b.height;
  return (
    a.x < bRight - tolerancePx &&
    aRight > b.x + tolerancePx &&
    a.y < bBottom - tolerancePx &&
    aBottom > b.y + tolerancePx
  );
}

export function evaluateUiContractSnapshot(
  snapshot: UiContractDomSnapshot,
  options: {
    enforceTapTargets?: boolean;
    minTapTargetPx?: number;
    allowHorizontalOverflow?: boolean;
    allowCookieBannerOverlap?: boolean;
    checkForbiddenTerms?: boolean;
  } = {}
): UiContractViolation[] {
  const violations: UiContractViolation[] = [];
  const minTapPx = options.minTapTargetPx ?? MIN_MOBILE_TAP_TARGET_PX;

  if (!options.allowHorizontalOverflow && snapshot.scrollWidth > snapshot.clientWidth) {
    violations.push({
      kind: "horizontal-overflow",
      viewport: snapshot.viewportName,
      detail: `Horizontal overflow detected: scrollWidth=${snapshot.scrollWidth}px > clientWidth=${snapshot.clientWidth}px`,
    });
  }

  if (options.enforceTapTargets) {
    for (const target of snapshot.undersizedTapTargets) {
      if (target.width < minTapPx || target.height < minTapPx) {
        violations.push({
          kind: "tap-target-too-small",
          viewport: snapshot.viewportName,
          detail: `Interactive control "${target.label || target.selector}" is ${Math.round(target.width)}x${Math.round(target.height)}px (minimum ${minTapPx}x${minTapPx}px)`,
        });
      }
    }
  }

  if (!options.allowCookieBannerOverlap && snapshot.cookieBannerRect) {
    for (const item of snapshot.primaryInteractiveRects) {
      if (rectsOverlap(snapshot.cookieBannerRect, item.rect)) {
        violations.push({
          kind: "cookie-banner-overlap",
          viewport: snapshot.viewportName,
          detail: `Cookie consent banner overlaps interactive element "${item.label}"`,
        });
      }
    }
  }

  if (options.checkForbiddenTerms !== false) {
    for (const entry of FORBIDDEN_PUBLIC_UI_TERMS) {
      if (entry.pattern.test(snapshot.bodyText)) {
        violations.push({
          kind: "forbidden-public-term",
          viewport: snapshot.viewportName,
          detail: `Rendered page text contains forbidden internal term "${entry.term}"`,
        });
      }
    }
  }

  return violations;
}

export function evaluateFrameLumaStdDevs(
  spreads: number[],
  minSpread = 12
): UiContractViolation[] {
  if (spreads.length === 0) {
    return [
      {
        kind: "blank-leading-video-frame",
        detail: "No leading video frames could be sampled.",
      },
    ];
  }
  const blankFrames = spreads
    .map((spread, index) => ({ index, spread }))
    .filter((f) => !Number.isFinite(f.spread) || f.spread < minSpread);
  if (blankFrames.length > 0) {
    return [
      {
        kind: "blank-leading-video-frame",
        detail: `${blankFrames.length} blank/uniform leading video frame(s) detected (luma spreads=[${spreads.map((n) => n.toFixed(1)).join(", ")}], threshold=${minSpread}).`,
      },
    ];
  }
  return [];
}

export function checkVideoLeadingFrames(
  videoPath: string,
  options: { minSpread?: number; maxLeadingFrames?: number } = {}
): UiContractViolation[] {
  const resolvedPath = path.resolve(videoPath);
  if (!fs.existsSync(resolvedPath)) {
    return [
      {
        kind: "blank-leading-video-frame",
        detail: `UI contract video proof missing at ${resolvedPath}`,
      },
    ];
  }
  const maxFrames = options.maxLeadingFrames ?? 5;
  let spreadOut: string;
  try {
    spreadOut = execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-i",
        resolvedPath,
        "-frames:v",
        String(maxFrames),
        "-vf",
        "signalstats,metadata=print:file=-",
        "-f",
        "null",
        "-",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
  } catch (err) {
    const execErr = err as Error & { code?: string; stderr?: string | Buffer };
    const stderrText =
      typeof execErr?.stderr === "string"
        ? execErr.stderr.trim()
        : Buffer.isBuffer(execErr?.stderr)
          ? execErr.stderr.toString("utf8").trim()
          : "";
    const reason = stderrText || (execErr instanceof Error ? execErr.message : String(err));
    return [
      {
        kind: "blank-leading-video-frame",
        detail: `Failed to inspect leading video frames at ${resolvedPath}: ${reason}`,
      },
    ];
  }

  const spreads: number[] = [];
  const yMins = [...spreadOut.matchAll(/lavfi\.signalstats\.YMIN=([\d.]+)/g)].map((m) =>
    Number.parseFloat(m[1])
  );
  const yMaxs = [...spreadOut.matchAll(/lavfi\.signalstats\.YMAX=([\d.]+)/g)].map((m) =>
    Number.parseFloat(m[1])
  );
  const count = Math.min(yMins.length, yMaxs.length);
  for (let i = 0; i < count; i += 1) {
    spreads.push(yMaxs[i] - yMins[i]);
  }

  return evaluateFrameLumaStdDevs(spreads, options.minSpread ?? 12);
}

export function assertVideoHasNoBlankLeadingFrames(
  videoPath: string,
  options: { minSpread?: number; maxLeadingFrames?: number } = {}
): void {
  const violations = checkVideoLeadingFrames(videoPath, options);
  if (violations.length > 0) {
    throw new Error(violations.map((v) => `[${v.kind}] ${v.detail}`).join("\n"));
  }
}

export function attachUiContractObservers(page: Page): UiContractObserver {
  const violations: UiContractViolation[] = [];

  const onPageError = (err: Error) => {
    violations.push({ kind: "page-error", detail: err.message });
  };
  const onConsole = (msg: ConsoleMessage) => {
    if (msg.type() === "error") {
      violations.push({ kind: "console-error", detail: msg.text() });
    }
  };
  const onResponse = (res: Response) => {
    if (res.status() >= 500) {
      violations.push({
        kind: "http-5xx",
        detail: `HTTP ${res.status()} from ${res.url()}`,
      });
    }
  };

  page.on("pageerror", onPageError);
  page.on("console", onConsole);
  page.on("response", onResponse);

  return {
    getViolations: () => [...violations],
    reset: () => {
      violations.length = 0;
    },
    detach: () => {
      page.off("pageerror", onPageError);
      page.off("console", onConsole);
      page.off("response", onResponse);
    },
  };
}

async function captureDomSnapshot(
  page: Page,
  viewport: ViewportSpec,
  minTapTargetPx: number
): Promise<UiContractDomSnapshot> {
  return page.evaluate(
    ({ viewportName, minTapPx }) => {
      const scrollWidth = document.documentElement.scrollWidth;
      const clientWidth = document.documentElement.clientWidth;
      const bodyText = document.body?.innerText ?? "";

      const isVisible = (el: Element): boolean => {
        const style = window.getComputedStyle(el);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          Number.parseFloat(style.opacity || "1") === 0
        ) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        // Exclude sr-only / visually clipped elements from tap-target & overlap checks
        if (
          (rect.width <= 1 && rect.height <= 1 && style.overflow === "hidden") ||
          style.clip === "rect(0px, 0px, 0px, 0px)" ||
          style.clipPath === "inset(50%)"
        ) {
          return false;
        }
        return true;
      };

      const cookieBannerEl =
        document.querySelector('[data-testid="cookie-consent-banner"]') ||
        document.querySelector('[role="dialog"][aria-label*="cookie" i]') ||
        document.querySelector('[aria-label*="cookie consent" i]');

      const cookieBannerRect =
        cookieBannerEl && isVisible(cookieBannerEl)
          ? (() => {
              const r = cookieBannerEl.getBoundingClientRect();
              return { x: r.x, y: r.y, width: r.width, height: r.height };
            })()
          : null;

      const interactiveEls = Array.from(
        document.querySelectorAll(
          'button, a[href], [role="button"], input:not([type="hidden"]), select, summary'
        )
      );

      const undersizedTapTargets: TapTargetSample[] = [];
      const primaryInteractiveRects: Array<{ label: string; rect: RectLike }> = [];

      for (const el of interactiveEls) {
        if (!isVisible(el)) continue;
        if (el.closest('[aria-hidden="true"]') !== null) continue;
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        const label =
          el.getAttribute("aria-label") ||
          (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 60) ||
          el.tagName.toLowerCase();

        const isInlineProseLink =
          el.tagName === "A" &&
          style.display === "inline" &&
          el.closest("p, li, dd, blockquote") !== null &&
          el.closest("nav") === null;

        if (!isInlineProseLink && (rect.width < minTapPx || rect.height < minTapPx)) {
          undersizedTapTargets.push({
            selector: el.tagName.toLowerCase(),
            label,
            width: rect.width,
            height: rect.height,
          });
        }

        if (cookieBannerEl && !cookieBannerEl.contains(el)) {
          const isPrimary =
            el.tagName === "BUTTON" ||
            el.getAttribute("role") === "button" ||
            el.closest("nav") !== null;
          if (isPrimary) {
            primaryInteractiveRects.push({
              label,
              rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
            });
          }
        }
      }

      return {
        viewportName,
        scrollWidth,
        clientWidth,
        bodyText,
        undersizedTapTargets,
        cookieBannerRect,
        primaryInteractiveRects,
      };
    },
    { viewportName: viewport.name, minTapPx: minTapTargetPx }
  );
}

/**
 * Shared L3 Playwright UI contract verifier.
 * Checks desktop (1440px) + mobile (390px) for 0px horizontal overflow,
 * >=44px mobile tap targets, 0 console/page/5xx errors, cookie-banner
 * clearance, 0 forbidden internal terms, and optional 0 blank leading video frames.
 */
export async function assertUiContract(
  page: Page,
  options: UiContractOptions = {}
): Promise<void> {
  const viewports = options.viewports ?? [
    UI_CONTRACT_VIEWPORTS.desktop,
    UI_CONTRACT_VIEWPORTS.mobile,
  ];
  const minTapTargetPx = options.minTapTargetPx ?? MIN_MOBILE_TAP_TARGET_PX;
  const originalViewport = page.viewportSize();
  const allViolations: UiContractViolation[] = [];

  try {
    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(150);
      const snapshot = await captureDomSnapshot(page, vp, minTapTargetPx);
      allViolations.push(
        ...evaluateUiContractSnapshot(snapshot, {
          enforceTapTargets: vp.enforceTapTargets,
          minTapTargetPx,
          allowHorizontalOverflow: options.allowHorizontalOverflow,
          allowCookieBannerOverlap: options.allowCookieBannerOverlap,
          checkForbiddenTerms: options.checkForbiddenTerms,
        })
      );
    }
  } finally {
    if (originalViewport && !page.isClosed()) {
      try {
        await page.setViewportSize(originalViewport);
      } catch {
        // Ignore viewport restoration failures when the page crashed during the check
      }
    }
  }

  if (options.observer) {
    allViolations.push(...options.observer.getViolations());
  }

  if (options.videoPath) {
    allViolations.push(...checkVideoLeadingFrames(options.videoPath));
  }

  if (allViolations.length > 0) {
    const formatted = allViolations
      .map((v) => `- [${v.kind}${v.viewport ? `:${v.viewport}` : ""}] ${v.detail}`)
      .join("\n");
    throw new Error(`UI contract failed with ${allViolations.length} violation(s):\n${formatted}`);
  }
}

export type CardTrialFlag = "on" | "off";
export type AuthModeFlag = "clerk" | "local";

export interface FlagMatrixEntry {
  label: string;
  cardTrial: CardTrialFlag;
  authMode: AuthModeFlag;
  env: {
    HIVRA_CARD_TRIAL: CardTrialFlag;
    HIVRA_AUTH_MODE: AuthModeFlag;
  };
}

export const DEFAULT_FLAG_MATRIX: readonly FlagMatrixEntry[] = [
  {
    label: "HIVRA_CARD_TRIAL=on x HIVRA_AUTH_MODE=clerk",
    cardTrial: "on",
    authMode: "clerk",
    env: { HIVRA_CARD_TRIAL: "on", HIVRA_AUTH_MODE: "clerk" },
  },
  {
    label: "HIVRA_CARD_TRIAL=on x HIVRA_AUTH_MODE=local",
    cardTrial: "on",
    authMode: "local",
    env: { HIVRA_CARD_TRIAL: "on", HIVRA_AUTH_MODE: "local" },
  },
  {
    label: "HIVRA_CARD_TRIAL=off x HIVRA_AUTH_MODE=clerk",
    cardTrial: "off",
    authMode: "clerk",
    env: { HIVRA_CARD_TRIAL: "off", HIVRA_AUTH_MODE: "clerk" },
  },
  {
    label: "HIVRA_CARD_TRIAL=off x HIVRA_AUTH_MODE=local",
    cardTrial: "off",
    authMode: "local",
    env: { HIVRA_CARD_TRIAL: "off", HIVRA_AUTH_MODE: "local" },
  },
] as const;

export interface FlagMatrixOptions {
  filter?: (entry: FlagMatrixEntry) => boolean;
}

/**
 * Executes `fn` across every `HIVRA_CARD_TRIAL` (`on|off`) x `HIVRA_AUTH_MODE`
 * (`clerk|local`) permutation, restoring `process.env` cleanly after each run.
 */
export async function withFlagMatrix<T = void>(
  fn: (entry: FlagMatrixEntry) => Promise<T> | T,
  options: FlagMatrixOptions = {}
): Promise<Array<{ entry: FlagMatrixEntry; result: T }>> {
  const entries = options.filter
    ? DEFAULT_FLAG_MATRIX.filter(options.filter)
    : [...DEFAULT_FLAG_MATRIX];
  const outputs: Array<{ entry: FlagMatrixEntry; result: T }> = [];

  for (const entry of entries) {
    const prevCardTrial = process.env.HIVRA_CARD_TRIAL;
    const prevAuthMode = process.env.HIVRA_AUTH_MODE;
    process.env.HIVRA_CARD_TRIAL = entry.env.HIVRA_CARD_TRIAL;
    process.env.HIVRA_AUTH_MODE = entry.env.HIVRA_AUTH_MODE;
    try {
      const result = await fn(entry);
      outputs.push({ entry, result });
    } finally {
      if (prevCardTrial === undefined) delete process.env.HIVRA_CARD_TRIAL;
      else process.env.HIVRA_CARD_TRIAL = prevCardTrial;
      if (prevAuthMode === undefined) delete process.env.HIVRA_AUTH_MODE;
      else process.env.HIVRA_AUTH_MODE = prevAuthMode;
    }
  }

  return outputs;
}
