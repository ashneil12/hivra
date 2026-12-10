"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { AlertTriangle, ArrowRight, Check, Copy, ExternalLink, GitBranch, Loader2, ShieldAlert } from "lucide-react";

import {
  describeGitHubRuntimeImages,
  GITHUB_APP_HOST_PORT,
  GitHubDeployRuntimeSchema,
  githubDeployLicenseNotice,
  type GitHubDeployRuntime,
  type GitHubInspectResponse,
} from "@/lib/hivra/github-deploy";
import type { LaunchGitHubDeployDraft } from "@/lib/launch/contracts";
import styles from "./GitHubDeployPanel.module.css";

interface Props {
  initialRepoUrl?: string | null;
  onSelectGitHubDeploy: (selection: {
    name: string;
    resources: { cpu: number; ram: number };
    githubDeploy: LaunchGitHubDeployDraft;
  }) => void;
}

function sourceLabel(source: GitHubInspectResponse["detection"]["source"]): string {
  switch (source) {
    case "compose":
      return "Docker Compose";
    case "readme-docker-run":
      return "README Docker";
    case "dockerfile-image":
      return "Dockerfile";
    case "pasted-snippet":
      return "Pasted config";
    case "manual":
      return "Manual setup";
  }
}

function displayLicenseLabel(repo: GitHubInspectResponse["repo"]): string {
  if (repo.licenseSpdx && repo.licenseSpdx !== "NOASSERTION") {
    return repo.licenseSpdx;
  }
  const cleanName = repo.licenseName?.trim();
  if (cleanName && cleanName.toLowerCase() !== "other") {
    return cleanName;
  }
  return "Custom / Source-available";
}

function parseEnvLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function safeHttpUrl(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

function formatEnvLines(env: Record<string, string> | undefined): string {
  if (!env) return "";
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

export function GitHubDeployPanel({ initialRepoUrl = null, onSelectGitHubDeploy }: Props) {
  const [url, setUrl] = useState(initialRepoUrl ?? "");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inspected, setInspected] = useState<GitHubInspectResponse | null>(null);
  const [licenseAccepted, setLicenseAccepted] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [snippetInput, setSnippetInput] = useState("");
  const autoInspectedRef = useRef<string | null>(null);
  const inspectSeqRef = useRef(0);
  const inspectAbortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const [customizing, setCustomizing] = useState(false);
  const [hasEditedFields, setHasEditedFields] = useState(false);
  const [optionalOpen, setOptionalOpen] = useState(false);
  const [imageInput, setImageInput] = useState("");
  const [portInput, setPortInput] = useState("8080");
  const [healthPathInput, setHealthPathInput] = useState("/");
  const [volumeMountInput, setVolumeMountInput] = useState("/data");
  const [envText, setEnvText] = useState("");
  const [secretsText, setSecretsText] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  const applyInspected = useCallback((data: GitHubInspectResponse) => {
    setInspected(data);
    setLicenseAccepted(false);
    setValidationError(null);
    setCopiedLink(false);
    const isManual = data.runtime === null;
    setCustomizing(isManual);
    setHasEditedFields(isManual);

    let nextHealthPath = "/";
    let nextVolumeMount = "/data";
    let nextEnvText = "";
    let nextSecretsText = "";

    if (data.runtime?.kind === "docker-web") {
      setImageInput(`${data.runtime.imageRepo}:${data.runtime.imageTag}`);
      setPortInput(String(data.runtime.containerPort));
      nextHealthPath = data.runtime.healthPath;
      nextVolumeMount = data.runtime.volumes[0]?.mountPath ?? "/data";
      nextEnvText = formatEnvLines(data.runtime.env);
      nextSecretsText = (data.runtime.generatedSecrets ?? []).join(", ");
    } else if (data.runtime?.kind === "docker-stack") {
      const stack = data.runtime;
      const webSvc = stack.services.find((s) => s.name === stack.web.service);
      setImageInput(webSvc ? `${webSvc.imageRepo}:${webSvc.imageTag}` : "");
      setPortInput(String(stack.web.containerPort));
      nextHealthPath = stack.web.healthPath;
      nextVolumeMount = webSvc?.volumes?.[0]?.mountPath ?? "/data";
      nextEnvText = formatEnvLines(webSvc?.env);
      nextSecretsText = (webSvc?.generatedSecrets ?? []).join(", ");
    } else {
      setImageInput(
        data.manualHints.imageRepo
          ? `${data.manualHints.imageRepo}:${data.manualHints.imageTag ?? "latest"}`
          : "",
      );
      setPortInput(String(data.manualHints.containerPort));
      nextHealthPath = data.manualHints.healthPath;
      nextVolumeMount = data.manualHints.volumes[0]?.mountPath ?? "/data";
      nextEnvText = formatEnvLines(data.manualHints.env);
      nextSecretsText = data.manualHints.generatedSecrets.join(", ");
    }
    setHealthPathInput(nextHealthPath);
    setVolumeMountInput(nextVolumeMount);
    setEnvText(nextEnvText);
    setSecretsText(nextSecretsText);
    setOptionalOpen(
      (nextHealthPath.trim() !== "" && nextHealthPath.trim() !== "/") ||
      (nextVolumeMount.trim() !== "" && nextVolumeMount.trim() !== "/data") ||
      nextEnvText.trim().length > 0 ||
      nextSecretsText.trim().length > 0,
    );
  }, []);

  const runInspect = useCallback(
    async (targetUrl: string, snippet?: string) => {
      const trimmed = targetUrl.trim();
      if (!trimmed) {
        setError("Paste a public GitHub repository URL first.");
        return;
      }
      inspectAbortRef.current?.abort();
      const controller = new AbortController();
      inspectAbortRef.current = controller;
      const seq = ++inspectSeqRef.current;
      setLoading(true);
      setError(null);
      setValidationError(null);
      try {
        const body: { url: string; snippet?: string } = { url: trimmed };
        if (snippet && snippet.trim()) {
          body.snippet = snippet.trim();
        }
        const response = await fetch("/api/hivra/github-deploy/inspect", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        const json = (await response.json().catch(() => null)) as
          | { data?: GitHubInspectResponse; error?: string }
          | null;
        if (seq !== inspectSeqRef.current || controller.signal.aborted) return;
        if (!response.ok || !json?.data) {
          setInspected(null);
          setError(json?.error || "Could not inspect that GitHub repository.");
          return;
        }
        applyInspected(json.data);
      } catch {
        if (seq !== inspectSeqRef.current || controller.signal.aborted) return;
        setInspected(null);
        setError("Network error while inspecting that GitHub repository. Try again.");
      } finally {
        if (seq === inspectSeqRef.current) setLoading(false);
      }
    },
    [applyInspected],
  );

  useEffect(() => {
    const trimmed = initialRepoUrl?.trim();
    if (trimmed && autoInspectedRef.current !== trimmed) {
      autoInspectedRef.current = trimmed;
      setUrl(trimmed);
      void runInspect(trimmed);
    }
    return () => {
      inspectAbortRef.current?.abort();
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [initialRepoUrl, runInspect]);

  const handleInspect = async (event: FormEvent) => {
    event.preventDefault();
    await runInspect(url);
  };

  const handleApplySnippet = async () => {
    if (!snippetInput.trim()) {
      setError("Paste a docker run command or docker-compose.yml snippet first.");
      return;
    }
    await runInspect(url, snippetInput);
  };

  const handleCopyDropInLink = async () => {
    if (!inspected || typeof window === "undefined") return;
    const shareUrl = `${window.location.origin}/dashboard/launch?github=${encodeURIComponent(inspected.repo.fullName)}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedLink(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => { copyTimerRef.current = null; setCopiedLink(false); }, 2000);
    } catch {
      // Clipboard unavailable in restricted context
    }
  };

  const buildActiveRuntime = (): { ok: true; runtime: GitHubDeployRuntime } | { ok: false; message: string } => {
    if (!inspected) return { ok: false, message: "Inspect a repository first." };
    // Preserve the detected spec verbatim unless the user edited a field.
    if (!hasEditedFields && inspected.runtime) {
      return { ok: true, runtime: inspected.runtime };
    }
    const rawImage = imageInput.trim();
    if (!rawImage) {
      return { ok: false, message: "Enter a published Docker image (for example, owner/app:latest)." };
    }
    const lastSlash = rawImage.lastIndexOf("/");
    const lastColon = rawImage.lastIndexOf(":");
    const imageRepo = (lastColon > lastSlash ? rawImage.slice(0, lastColon) : rawImage).toLowerCase();
    const imageTag = lastColon > lastSlash ? rawImage.slice(lastColon + 1) : "latest";
    const containerPort = Number(portInput.trim());
    const healthPath = healthPathInput.trim() || "/";
    const mountPath = volumeMountInput.trim() || "/data";
    const env = parseEnvLines(envText);
    const generatedSecrets = secretsText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    // If the detected spec is a docker-stack, patch its web service in place
    // so supporting services (databases, queues) stay intact.
    if (inspected.runtime?.kind === "docker-stack") {
      const baseStack = inspected.runtime;
      const updatedServices = baseStack.services.map((svc) => {
        if (svc.name !== baseStack.web.service) return svc;
        return {
          ...svc,
          imageRepo,
          imageTag,
          ...(Object.keys(env).length > 0 ? { env } : { env: undefined }),
          ...(generatedSecrets.length > 0 ? { generatedSecrets } : { generatedSecrets: undefined }),
        };
      });
      const candidateStack = {
        ...baseStack,
        services: updatedServices,
        web: {
          ...baseStack.web,
          containerPort,
          hostPort: GITHUB_APP_HOST_PORT,
          healthPath,
        },
      };
      const parsedStack = GitHubDeployRuntimeSchema.safeParse(candidateStack);
      if (!parsedStack.success) {
        return {
          ok: false,
          message: parsedStack.error.issues[0]?.message || "Check the container image, port, and env vars.",
        };
      }
      return { ok: true, runtime: parsedStack.data };
    }

    const candidate = {
      kind: "docker-web" as const,
      imageRepo,
      imageTag,
      containerPort,
      hostPort: GITHUB_APP_HOST_PORT,
      healthPath,
      volumes: [{ name: "data", mountPath }],
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(generatedSecrets.length > 0 ? { generatedSecrets } : {}),
      ...(inspected.runtime?.kind === "docker-web" && inspected.runtime.seccompProfile
        ? { seccompProfile: inspected.runtime.seccompProfile }
        : {}),
      ...(inspected.runtime?.kind === "docker-web" && inspected.runtime.shmSizeMb !== undefined
        ? { shmSizeMb: inspected.runtime.shmSizeMb }
        : {}),
      ...(inspected.runtime?.kind === "docker-web" && inspected.runtime.stopTimeoutSeconds
        ? { stopTimeoutSeconds: inspected.runtime.stopTimeoutSeconds }
        : {}),
      proxyMode: "standard" as const,
    };

    const parsed = GitHubDeployRuntimeSchema.safeParse(candidate);
    if (!parsed.success) {
      return {
        ok: false,
        message: parsed.error.issues[0]?.message || "Check the container image, port, volume path, and env vars.",
      };
    }
    return { ok: true, runtime: parsed.data };
  };

  const handleContinue = () => {
    if (!inspected) return;
    if (!licenseAccepted) {
      setValidationError("Confirm the upstream license notice before continuing.");
      return;
    }
    const built = buildActiveRuntime();
    if (!built.ok) {
      setValidationError(built.message);
      return;
    }
    setValidationError(null);
    onSelectGitHubDeploy({
      name: inspected.suggestedName,
      resources: inspected.suggestedResources,
      githubDeploy: {
        sourceUrl: inspected.repo.htmlUrl,
        repoFullName: inspected.repo.fullName,
        licenseSpdx: inspected.repo.licenseSpdx,
        licenseName: inspected.repo.licenseName,
        licenseUrl: inspected.repo.licenseUrl,
        licenseCategory: inspected.repo.licenseCategory,
        licenseAccepted: true,
        detectionSource: hasEditedFields && !inspected.runtime ? "manual" : inspected.detection.source,
        detectedFile: inspected.detection.detectedFile,
        warnings: inspected.detection.warnings,
        runtime: built.runtime,
      },
    });
  };

  const licenseNotice = inspected
    ? githubDeployLicenseNotice(
        inspected.repo.fullName,
        inspected.repo.licenseSpdx,
        inspected.repo.licenseCategory,
        {
          licenseName: inspected.repo.licenseName,
          nonCommercialOnly: inspected.repo.nonCommercialOnly,
        },
      )
    : null;

  return (
    <section className={styles.card} aria-labelledby="launch-github-deploy-heading" data-testid="github-deploy-panel">
      <div className={styles.header}>
        <div className={styles.titleGroup}>
          <h2 id="launch-github-deploy-heading" className={styles.title}>
            <GitBranch size={16} aria-hidden />
            Deploy from a GitHub link
          </h2>
          <p className={styles.subtitle}>
            Paste any public GitHub repo with Docker or Compose, including source-available apps you deploy onto your own computer under their upstream license.
          </p>
        </div>
      </div>

      <form className={styles.form} onSubmit={(e) => void handleInspect(e)}>
        <label className={styles.inputWrap}>
          <input
            type="url"
            aria-label="GitHub repository URL"
            placeholder="https://github.com/owner/repo"
            value={url}
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
        <button type="submit" className={styles.detectButton} disabled={loading} aria-busy={loading || undefined}>
          {loading ? <Loader2 size={14} className={styles.spinner} aria-hidden /> : null}
          {loading ? "Detecting..." : "Detect"}
        </button>
      </form>

      <details className={styles.snippetDetails}>
        <summary>Have a docker run command or docker-compose.yml from docs? Paste it here</summary>
        <div className={styles.snippetBody}>
          <textarea
            rows={4}
            className={styles.snippetTextarea}
            aria-label="Docker Compose or docker run snippet"
            placeholder={"docker run -p 8080:8080 ghcr.io/owner/app:latest\n# or paste a docker-compose.yml"}
            value={snippetInput}
            onChange={(e) => setSnippetInput(e.target.value)}
          />
          <div className={styles.snippetActions}>
            <button
              type="button"
              className={styles.detectButton}
              disabled={loading || !url.trim() || !snippetInput.trim()}
              onClick={() => void handleApplySnippet()}
            >
              Parse pasted config
            </button>
          </div>
        </div>
      </details>

      {loading ? (
        <div className={styles.status} role="status" aria-live="polite">
          <Loader2 size={14} className={styles.spinner} aria-hidden />
          <span>Checking repository files…</span>
        </div>
      ) : null}

      {error ? (
        <div className={styles.error} role="alert">
          <AlertTriangle size={15} aria-hidden />
          <span>{error}</span>
        </div>
      ) : null}

      {inspected && licenseNotice ? (
        <div className={styles.result}>
          <div className={styles.repoHeader}>
            <div className={styles.repoTitle}>
              <a
                href={safeHttpUrl(inspected.repo.htmlUrl) ?? "#"}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.repoLink}
              >
                {inspected.repo.fullName}
                <ExternalLink size={13} aria-hidden />
              </a>
              <button
                type="button"
                className={styles.copyLinkButton}
                onClick={() => void handleCopyDropInLink()}
              >
                {copiedLink ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
                {copiedLink ? "Copied" : "Copy drop-in link"}
              </button>
            </div>
            <div className={styles.badges}>
              <span className={styles.badge}>{sourceLabel(inspected.detection.source)}</span>
              <span
                className={`${styles.badge} ${
                  inspected.repo.licenseCategory === "osi-approved" ? styles.badgeOk : styles.badgeWarn
                }`}
              >
                {displayLicenseLabel(inspected.repo)}
              </span>
              {inspected.repo.nonCommercialOnly ? (
                <span className={`${styles.badge} ${styles.badgeDanger}`}>Non-commercial license</span>
              ) : null}
            </div>
          </div>

          {inspected.repo.description ? (
            <p className={styles.description}>{inspected.repo.description}</p>
          ) : null}

          {inspected.runtime ? (
            <dl className={styles.summaryGrid}>
              <div className={styles.summaryItem}>
                <dt>Container image{inspected.runtime.kind === "docker-stack" ? "s" : ""}</dt>
                <dd>{describeGitHubRuntimeImages(inspected.runtime).join(", ")}</dd>
              </div>
              <div className={styles.summaryItem}>
                <dt>Port</dt>
                <dd>
                  {inspected.runtime.kind === "docker-web"
                    ? inspected.runtime.containerPort
                    : inspected.runtime.web.containerPort}
                </dd>
              </div>
              <div className={styles.summaryItem}>
                <dt>App mode</dt>
                <dd>{inspected.runtime.kind}</dd>
              </div>
            </dl>
          ) : null}

          {inspected.detection.warnings.length > 0 ? (
            <ul className={styles.warnings}>
              {inspected.detection.warnings.map((w, idx) => (
                <li key={idx}>{w}</li>
              ))}
            </ul>
          ) : null}

          <details
            className={styles.customize}
            open={customizing}
            onToggle={(e) => setCustomizing((e.currentTarget as HTMLDetailsElement).open)}
          >
            <summary>
              {inspected.runtime ? "Customize container settings (optional)" : "Container settings"}
            </summary>
            <div className={styles.fields}>
              <label className={styles.field}>
                <span>Docker image (repo:tag)</span>
                <input
                  type="text"
                  value={imageInput}
                  placeholder="ghcr.io/owner/app:latest"
                  onChange={(e) => {
                    setCustomizing(true);
                    setHasEditedFields(true);
                    setImageInput(e.target.value);
                  }}
                />
              </label>
              <label className={styles.field}>
                <span>Container port</span>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={portInput}
                  onChange={(e) => {
                    setCustomizing(true);
                    setHasEditedFields(true);
                    setPortInput(e.target.value);
                  }}
                />
              </label>
              <details
                className={styles.optionalDetails}
                open={optionalOpen}
                onToggle={(e) => {
                  e.stopPropagation();
                  setOptionalOpen((e.currentTarget as HTMLDetailsElement).open);
                }}
              >
                <summary>Optional storage, health &amp; environment</summary>
                <div className={styles.fields}>
                  <label className={styles.field}>
                    <span>Health path</span>
                    <input
                      type="text"
                      value={healthPathInput}
                      placeholder="/"
                      onChange={(e) => {
                        setCustomizing(true);
                        setHasEditedFields(true);
                        setHealthPathInput(e.target.value);
                      }}
                    />
                  </label>
                  {inspected.runtime?.kind !== "docker-stack" ? (
                    <label className={styles.field}>
                      <span>Persistent data path</span>
                      <input
                        type="text"
                        value={volumeMountInput}
                        placeholder="/data"
                        onChange={(e) => {
                          setCustomizing(true);
                          setHasEditedFields(true);
                          setVolumeMountInput(e.target.value);
                        }}
                      />
                    </label>
                  ) : null}
                  <label className={`${styles.field} ${styles.fieldFull}`}>
                    <span>Environment variables (KEY=VALUE, one per line)</span>
                    <textarea
                      rows={3}
                      value={envText}
                      placeholder="APP_URL=${HIVRA_PUBLIC_ORIGIN}"
                      onChange={(e) => {
                        setCustomizing(true);
                        setHasEditedFields(true);
                        setEnvText(e.target.value);
                      }}
                    />
                  </label>
                  <label className={`${styles.field} ${styles.fieldFull}`}>
                    <span>Auto-generated secrets (comma-separated env names)</span>
                    <input
                      type="text"
                      value={secretsText}
                      placeholder="APP_SECRET, ADMIN_PASSWORD"
                      onChange={(e) => {
                        setCustomizing(true);
                        setHasEditedFields(true);
                        setSecretsText(e.target.value);
                      }}
                    />
                  </label>
                </div>
              </details>
            </div>
          </details>

          <div
            className={`${styles.licenseBox} ${
              inspected.repo.licenseCategory === "source-available-or-custom" ? styles.licenseBoxWarn : ""
            }`}
          >
            <div className={styles.licenseTitle}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {inspected.repo.licenseCategory === "source-available-or-custom" ? (
                  <ShieldAlert size={15} aria-hidden />
                ) : null}
                {licenseNotice.title}
              </span>
              <a
                href={safeHttpUrl(inspected.repo.licenseUrl) ?? "#"}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.repoLink}
              >
                View LICENSE <ExternalLink size={12} aria-hidden />
              </a>
            </div>
            <p className={styles.licenseBody}>{licenseNotice.body}</p>
            <label className={styles.checkboxLabel}>
              <input
                type="checkbox"
                checked={licenseAccepted}
                onChange={(e) => {
                  setLicenseAccepted(e.target.checked);
                  if (e.target.checked) setValidationError(null);
                }}
              />
              <span>{licenseNotice.checkboxLabel}</span>
            </label>
          </div>

          {validationError ? (
            <div className={styles.error} role="alert">
              <AlertTriangle size={15} aria-hidden />
              <span>{validationError}</span>
            </div>
          ) : null}

          <div className={styles.actions}>
            <button
              type="button"
              className={styles.detectButton}
              disabled={!licenseAccepted}
              onClick={handleContinue}
            >
              Review and launch
              <ArrowRight size={14} aria-hidden />
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
