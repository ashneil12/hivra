"use client";

import { useState, type FormEvent } from "react";
import { AlertTriangle, ArrowRight, ExternalLink, GitBranch, Loader2, ShieldAlert } from "lucide-react";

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
    case "manual":
      return "Manual setup";
  }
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

function formatEnvLines(env: Record<string, string> | undefined): string {
  if (!env) return "";
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

export function GitHubDeployPanel({ onSelectGitHubDeploy }: Props) {
  const [url, setUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inspected, setInspected] = useState<GitHubInspectResponse | null>(null);
  const [licenseAccepted, setLicenseAccepted] = useState(false);

  // Editable docker-web overrides (used for manual fallback or user tweaks)
  const [customizing, setCustomizing] = useState(false);
  const [imageInput, setImageInput] = useState("");
  const [portInput, setPortInput] = useState("8080");
  const [healthPathInput, setHealthPathInput] = useState("/");
  const [volumeMountInput, setVolumeMountInput] = useState("/data");
  const [envText, setEnvText] = useState("");
  const [secretsText, setSecretsText] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  const applyInspected = (data: GitHubInspectResponse) => {
    setInspected(data);
    setLicenseAccepted(false);
    setValidationError(null);
    const isManual = data.runtime === null;
    setCustomizing(isManual);

    if (data.runtime?.kind === "docker-web") {
      setImageInput(`${data.runtime.imageRepo}:${data.runtime.imageTag}`);
      setPortInput(String(data.runtime.containerPort));
      setHealthPathInput(data.runtime.healthPath);
      setVolumeMountInput(data.runtime.volumes[0]?.mountPath ?? "/data");
      setEnvText(formatEnvLines(data.runtime.env));
      setSecretsText((data.runtime.generatedSecrets ?? []).join(", "));
    } else if (data.runtime?.kind === "docker-stack") {
      const stack = data.runtime;
      const webSvc = stack.services.find((s) => s.name === stack.web.service);
      setImageInput(webSvc ? `${webSvc.imageRepo}:${webSvc.imageTag}` : "");
      setPortInput(String(stack.web.containerPort));
      setHealthPathInput(stack.web.healthPath);
      setVolumeMountInput(webSvc?.volumes?.[0]?.mountPath ?? "/data");
      setEnvText(formatEnvLines(webSvc?.env));
      setSecretsText((webSvc?.generatedSecrets ?? []).join(", "));
    } else {
      setImageInput(
        data.manualHints.imageRepo
          ? `${data.manualHints.imageRepo}:${data.manualHints.imageTag ?? "latest"}`
          : "",
      );
      setPortInput(String(data.manualHints.containerPort));
      setHealthPathInput(data.manualHints.healthPath);
      setVolumeMountInput(data.manualHints.volumes[0]?.mountPath ?? "/data");
      setEnvText(formatEnvLines(data.manualHints.env));
      setSecretsText(data.manualHints.generatedSecrets.join(", "));
    }
  };

  const handleInspect = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = url.trim();
    if (!trimmed) {
      setError("Paste a public GitHub repository URL first.");
      return;
    }
    setLoading(true);
    setError(null);
    setValidationError(null);
    try {
      const response = await fetch("/api/hivra/github-deploy/inspect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: trimmed }),
      });
      const json = (await response.json().catch(() => null)) as
        | { data?: GitHubInspectResponse; error?: string }
        | null;
      if (!response.ok || !json?.data) {
        setInspected(null);
        setError(json?.error || "Could not inspect that GitHub repository.");
        return;
      }
      applyInspected(json.data);
    } catch {
      setInspected(null);
      setError("Network error while inspecting that GitHub repository. Try again.");
    } finally {
      setLoading(false);
    }
  };

  const buildActiveRuntime = (): { ok: true; runtime: GitHubDeployRuntime } | { ok: false; message: string } => {
    if (!inspected) return { ok: false, message: "Inspect a repository first." };
    // If the user didn't customize a detected docker-stack, use it directly.
    if (!customizing && inspected.runtime) {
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
        detectionSource: customizing && !inspected.runtime ? "manual" : inspected.detection.source,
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
            Paste any public GitHub repo with Docker or Compose. Hivra detects how it runs so you can launch it on your own computer.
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
        <button type="submit" className={styles.detectButton} disabled={loading}>
          {loading ? <Loader2 size={14} aria-hidden /> : null}
          {loading ? "Detecting..." : "Detect"}
        </button>
      </form>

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
                href={inspected.repo.htmlUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.repoLink}
              >
                {inspected.repo.fullName}
                <ExternalLink size={13} aria-hidden />
              </a>
            </div>
            <div className={styles.badges}>
              <span className={styles.badge}>{sourceLabel(inspected.detection.source)}</span>
              <span
                className={`${styles.badge} ${
                  inspected.repo.licenseCategory === "osi-approved" ? styles.badgeOk : styles.badgeWarn
                }`}
              >
                {inspected.repo.licenseSpdx && inspected.repo.licenseSpdx !== "NOASSERTION"
                  ? inspected.repo.licenseSpdx
                  : "Custom / Source-available"}
              </span>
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
                <dt>Runtime mode</dt>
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
                    setPortInput(e.target.value);
                  }}
                />
              </label>
              <label className={styles.field}>
                <span>Health path</span>
                <input
                  type="text"
                  value={healthPathInput}
                  placeholder="/"
                  onChange={(e) => {
                    setCustomizing(true);
                    setHealthPathInput(e.target.value);
                  }}
                />
              </label>
              <label className={styles.field}>
                <span>Persistent data path</span>
                <input
                  type="text"
                  value={volumeMountInput}
                  placeholder="/data"
                  onChange={(e) => {
                    setCustomizing(true);
                    setVolumeMountInput(e.target.value);
                  }}
                />
              </label>
              <label className={`${styles.field} ${styles.fieldFull}`}>
                <span>Environment variables (KEY=VALUE, one per line)</span>
                <textarea
                  rows={3}
                  value={envText}
                  placeholder="APP_URL=${HIVRA_PUBLIC_ORIGIN}"
                  onChange={(e) => {
                    setCustomizing(true);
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
                    setSecretsText(e.target.value);
                  }}
                />
              </label>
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
                href={inspected.repo.licenseUrl}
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
