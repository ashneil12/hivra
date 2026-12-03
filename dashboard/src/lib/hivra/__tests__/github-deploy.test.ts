import { execFileSync } from "node:child_process";
import path from "node:path";

import {
  buildGitHubAppLaunchSpec,
  classifyGitHubLicense,
  detectLicenseFromText,
  GITHUB_APP_HOST_PORT,
  GITHUB_APP_ID,
  githubDeployLicenseNotice,
  GitHubDeployRuntimeSchema,
  GitHubDeploySpecSchema,
  parseGitHubRepoUrl,
} from "../github-deploy";
import { detectFromUserSnippet, detectGitHubDeployment } from "../github-deploy-detector";
import { getAgent, hostingDisclaimer } from "../agent-catalog";
import { AGENT_WAKE_PROFILES } from "../agent-profiles/profiles";

const GUEST_RUNNER_PATH = path.resolve(__dirname, "../../../../provisioner/hivra-catalog-app.py");

function validateWithPythonGuestRunner(spec: unknown): void {
  const pyCode = `
import importlib.util, json, sys
spec_obj = json.loads(sys.argv[2])
loader = importlib.util.spec_from_file_location("hivra_catalog_app", sys.argv[1])
mod = importlib.util.module_from_spec(loader)
loader.loader.exec_module(mod)
normalized = mod.validate_catalog_app_spec(spec_obj)
assert normalized["appId"] == spec_obj["appId"]
`;
  execFileSync("python3", ["-c", pyCode, GUEST_RUNNER_PATH, JSON.stringify(spec)], {
    encoding: "utf8",
    stdio: "pipe",
  });
}

describe("parseGitHubRepoUrl", () => {
  test("accepts standard GitHub URLs and shorthand", () => {
    expect(parseGitHubRepoUrl("https://github.com/n8n-io/n8n")).toEqual({
      owner: "n8n-io",
      repo: "n8n",
      fullName: "n8n-io/n8n",
      normalizedUrl: "https://github.com/n8n-io/n8n",
    });
    expect(parseGitHubRepoUrl("https://github.com/langflow-ai/langflow.git")).toEqual({
      owner: "langflow-ai",
      repo: "langflow",
      fullName: "langflow-ai/langflow",
      normalizedUrl: "https://github.com/langflow-ai/langflow",
    });
    expect(parseGitHubRepoUrl("https://github.com/cheaper-inference/OmniRoute/tree/main/docker")).toEqual({
      owner: "cheaper-inference",
      repo: "OmniRoute",
      fullName: "cheaper-inference/OmniRoute",
      normalizedUrl: "https://github.com/cheaper-inference/OmniRoute",
    });
    expect(parseGitHubRepoUrl("github.com/owner/my-app")).toEqual({
      owner: "owner",
      repo: "my-app",
      fullName: "owner/my-app",
      normalizedUrl: "https://github.com/owner/my-app",
    });
    expect(parseGitHubRepoUrl("owner/my-app")).toEqual({
      owner: "owner",
      repo: "my-app",
      fullName: "owner/my-app",
      normalizedUrl: "https://github.com/owner/my-app",
    });
  });

  test("rejects non-GitHub hosts, HTTP, credentials, and traversal", () => {
    for (const bad of [
      "",
      "http://github.com/owner/repo",
      "https://evil.example/owner/repo",
      "https://user:pass@github.com/owner/repo",
      "https://github.com/owner/..",
      "https://github.com/../etc",
      "https://github.com:8443/owner/repo",
      "https://169.254.169.254/latest/meta-data",
      "owner/repo with spaces",
    ]) {
      expect(parseGitHubRepoUrl(bad)).toBeNull();
    }
  });
});

describe("classifyGitHubLicense", () => {
  test("distinguishes OSI-approved licenses from source-available or custom licenses", () => {
    expect(classifyGitHubLicense("MIT")).toBe("osi-approved");
    expect(classifyGitHubLicense("Apache-2.0")).toBe("osi-approved");
    expect(classifyGitHubLicense("GPL-3.0")).toBe("osi-approved");
    expect(classifyGitHubLicense("AGPL-3.0")).toBe("osi-approved");
    expect(classifyGitHubLicense("NOASSERTION")).toBe("source-available-or-custom");
    expect(classifyGitHubLicense("BSL-1.1")).toBe("source-available-or-custom");
    expect(classifyGitHubLicense(null)).toBe("source-available-or-custom");
  });
});

describe("GitHubDeployRuntimeSchema & GitHubDeploySpecSchema", () => {
  test("rejects cli-web runtimes and non-3500 hostPort", () => {
    const cliCandidate = {
      kind: "cli-web",
      installer: { method: "npm-global", packageName: "foo", binName: "foo" },
      cliChat: { args: ["chat"], promptVia: "stdin" },
      setup: { commands: ["echo pwned"] },
    };
    expect(GitHubDeployRuntimeSchema.safeParse(cliCandidate).success).toBe(false);

    const wrongPort = {
      kind: "docker-web",
      imageRepo: "docker.n8n.io/n8nio/n8n",
      imageTag: "latest",
      containerPort: 5678,
      hostPort: 3201,
      healthPath: "/",
      volumes: [{ name: "data", mountPath: "/home/node/.n8n" }],
      proxyMode: "standard",
    };
    expect(GitHubDeployRuntimeSchema.safeParse(wrongPort).success).toBe(false);
  });

  test("requires licenseAccepted === true", () => {
    const base = {
      sourceUrl: "https://github.com/n8n-io/n8n",
      repoFullName: "n8n-io/n8n",
      licenseSpdx: "NOASSERTION",
      licenseCategory: "source-available-or-custom" as const,
      licenseAccepted: false,
      runtime: {
        kind: "docker-web" as const,
        imageRepo: "docker.n8n.io/n8nio/n8n",
        imageTag: "latest",
        containerPort: 5678,
        hostPort: GITHUB_APP_HOST_PORT,
        healthPath: "/",
        volumes: [{ name: "n8n-data", mountPath: "/home/node/.n8n" }],
        proxyMode: "standard" as const,
      },
    };
    expect(GitHubDeploySpecSchema.safeParse(base).success).toBe(false);
    expect(GitHubDeploySpecSchema.safeParse({ ...base, licenseAccepted: true }).success).toBe(true);
  });
});

describe("detectGitHubDeployment", () => {
  test("detects n8n from README docker run and flags source-available license", () => {
    const result = detectGitHubDeployment({
      repo: {
        owner: "n8n-io",
        name: "n8n",
        fullName: "n8n-io/n8n",
        htmlUrl: "https://github.com/n8n-io/n8n",
        description: "Fair-code workflow automation platform",
        stars: 212000,
        defaultBranch: "master",
        archived: false,
        licenseSpdx: "NOASSERTION",
        licenseName: "Other",
      },
      files: {
        composeFiles: [],
        readme: `
Or deploy manually with Docker:
\`\`\`bash
docker volume create n8n_data
docker run -it --rm --name n8n -p 5678:5678 -v n8n_data:/home/node/.n8n docker.n8n.io/n8nio/n8n
\`\`\`
`,
        dockerfile: null,
      },
    });

    expect(result.repo.licenseCategory).toBe("source-available-or-custom");
    expect(result.detection.source).toBe("readme-docker-run");
    expect(result.runtime).toEqual({
      kind: "docker-web",
      imageRepo: "docker.n8n.io/n8nio/n8n",
      imageTag: "latest",
      containerPort: 5678,
      hostPort: GITHUB_APP_HOST_PORT,
      healthPath: "/",
      volumes: [{ name: "n8n-data", mountPath: "/home/node/.n8n" }],
      proxyMode: "standard",
    });

    const launchSpec = buildGitHubAppLaunchSpec(result.suggestedName, {
      sourceUrl: result.repo.htmlUrl,
      repoFullName: result.repo.fullName,
      licenseSpdx: result.repo.licenseSpdx,
      licenseCategory: result.repo.licenseCategory,
      licenseAccepted: true,
      runtime: result.runtime!,
    });
    expect(launchSpec.appId).toBe(GITHUB_APP_ID);
    validateWithPythonGuestRunner(launchSpec);
  });

  test("detects Langflow from README docker run and auto-wires LANGFLOW_SUPERUSER_PASSWORD", () => {
    const result = detectGitHubDeployment({
      repo: {
        owner: "langflow-ai",
        name: "langflow",
        fullName: "langflow-ai/langflow",
        htmlUrl: "https://github.com/langflow-ai/langflow",
        description: "Build and deploy AI agents and workflows",
        stars: 157000,
        defaultBranch: "main",
        archived: false,
        licenseSpdx: "MIT",
        licenseName: "MIT License",
      },
      files: {
        composeFiles: [],
        readme: `
### Docker
\`\`\`shell
export LANGFLOW_SUPERUSER_PASSWORD
docker run -p 7860:7860 -e LANGFLOW_SUPERUSER_PASSWORD langflowai/langflow:latest
\`\`\`
`,
        dockerfile: null,
      },
    });

    expect(result.repo.licenseCategory).toBe("osi-approved");
    expect(result.detection.source).toBe("readme-docker-run");
    expect(result.runtime?.kind).toBe("docker-web");
    if (result.runtime?.kind === "docker-web") {
      expect(result.runtime.imageRepo).toBe("langflowai/langflow");
      expect(result.runtime.containerPort).toBe(7860);
      expect(result.runtime.generatedSecrets).toEqual(["LANGFLOW_SUPERUSER_PASSWORD"]);
    }

    const launchSpec = buildGitHubAppLaunchSpec(result.suggestedName, {
      sourceUrl: result.repo.htmlUrl,
      repoFullName: result.repo.fullName,
      licenseSpdx: result.repo.licenseSpdx,
      licenseCategory: result.repo.licenseCategory,
      licenseAccepted: true,
      runtime: result.runtime!,
    });
    validateWithPythonGuestRunner(launchSpec);
  });

  test("prefers complete README docker run over a partial compose that dropped a build/latest frontend", () => {
    const partialCompose = `
services:
  frontend:
    build: ./frontend
    ports:
      - "3000:3000"
  backend:
    image: langflowai/langflow-backend:latest
    ports:
      - "8080:8080"
`;
    const result = detectGitHubDeployment({
      repo: {
        owner: "langflow-ai",
        name: "langflow",
        fullName: "langflow-ai/langflow",
        htmlUrl: "https://github.com/langflow-ai/langflow",
        description: "Build and deploy AI agents and workflows",
        stars: 157000,
        defaultBranch: "main",
        archived: false,
        licenseSpdx: "MIT",
        licenseName: "MIT License",
      },
      files: {
        composeFiles: [{ path: "deploy/docker-compose.yml", content: partialCompose }],
        readme: "```shell\ndocker run -p 7860:7860 -e LANGFLOW_SUPERUSER_PASSWORD langflowai/langflow:latest\n```",
        dockerfile: null,
      },
    });

    expect(result.detection.source).toBe("readme-docker-run");
    expect(result.runtime?.kind).toBe("docker-web");
    if (result.runtime?.kind === "docker-web") {
      expect(result.runtime.imageRepo).toBe("langflowai/langflow");
      expect(result.runtime.containerPort).toBe(7860);
      expect(result.runtime.generatedSecrets).toEqual(["LANGFLOW_SUPERUSER_PASSWORD"]);
    }
  });

  test("detects OmniRoute multi-container stack from docker-compose.selfhost.yml and converts bind mount", () => {
    const compose = `
services:
  omniroute:
    image: diegosouzapw/omniroute:latest
    depends_on:
      - redis
    environment:
      - DATA_DIR=/app/data
      - REDIS_URL=redis://redis:6379
    ports:
      - "\${APP_BIND_HOST:-127.0.0.1}:\${DASHBOARD_PORT:-20128}:\${DASHBOARD_PORT:-20128}"
    volumes:
      - ./data:/app/data
  redis:
    image: docker.io/library/redis:8.6.5-alpine
    volumes:
      - redis-data:/data
`;
    const result = detectGitHubDeployment({
      repo: {
        owner: "cheaper-inference",
        name: "OmniRoute",
        fullName: "cheaper-inference/OmniRoute",
        htmlUrl: "https://github.com/cheaper-inference/OmniRoute",
        description: "Free MIT AI gateway",
        stars: 91000,
        defaultBranch: "main",
        archived: false,
        licenseSpdx: "MIT",
        licenseName: "MIT License",
      },
      files: {
        composeFiles: [{ path: "docker-compose.selfhost.yml", content: compose }],
        readme: null,
        dockerfile: null,
      },
    });

    expect(result.detection.source).toBe("compose");
    expect(result.detection.detectedFile).toBe("docker-compose.selfhost.yml");
    expect(result.runtime?.kind).toBe("docker-stack");
    if (result.runtime?.kind === "docker-stack") {
      // Topological sort must place redis before omniroute
      expect(result.runtime.services.map((s) => s.name)).toEqual(["redis", "omniroute"]);
      expect(result.runtime.web).toEqual({
        service: "omniroute",
        containerPort: 20128,
        hostPort: GITHUB_APP_HOST_PORT,
        healthPath: "/",
        proxyMode: "standard",
      });
    }
    expect(result.detection.warnings.some((w) => w.includes("Converted host bind mount"))).toBe(true);

    const launchSpec = buildGitHubAppLaunchSpec(result.suggestedName, {
      sourceUrl: result.repo.htmlUrl,
      repoFullName: result.repo.fullName,
      licenseSpdx: result.repo.licenseSpdx,
      licenseCategory: result.repo.licenseCategory,
      licenseAccepted: true,
      runtime: result.runtime!,
    });
    validateWithPythonGuestRunner(launchSpec);
  });

  test("strips forbidden host/system mounts from compose with warnings", () => {
    const compose = `
services:
  app:
    image: ghcr.io/example/demo:1.0
    ports:
      - "3000:3000"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - /etc/passwd:/etc/passwd
      - appdata:/app/data
`;
    const result = detectGitHubDeployment({
      repo: {
        owner: "example",
        name: "demo",
        fullName: "example/demo",
        htmlUrl: "https://github.com/example/demo",
        description: null,
        stars: 10,
        defaultBranch: "main",
        archived: false,
        licenseSpdx: "MIT",
        licenseName: "MIT",
      },
      files: {
        composeFiles: [{ path: "compose.yaml", content: compose }],
        readme: null,
        dockerfile: null,
      },
    });

    expect(result.runtime?.kind).toBe("docker-web");
    if (result.runtime?.kind === "docker-web") {
      expect(result.runtime.volumes).toEqual([{ name: "appdata", mountPath: "/app/data" }]);
    }
    expect(result.detection.warnings.length).toBeGreaterThanOrEqual(2);
  });

  test("falls back to manual hints from Dockerfile when no published image is found", () => {
    const result = detectGitHubDeployment({
      repo: {
        owner: "acme",
        name: "custom-tool",
        fullName: "acme/custom-tool",
        htmlUrl: "https://github.com/acme/custom-tool",
        description: "Custom internal tool",
        stars: 5,
        defaultBranch: "main",
        archived: false,
        licenseSpdx: "Apache-2.0",
        licenseName: "Apache License 2.0",
      },
      files: {
        composeFiles: [],
        readme: "# Custom Tool\nRun `npm start`.",
        dockerfile: "FROM node:22-alpine\nEXPOSE 4321\nVOLUME [\"/app/storage\"]\n",
      },
    });

    expect(result.detection.source).toBe("manual");
    expect(result.runtime).toBeNull();
    expect(result.manualHints.containerPort).toBe(4321);
    expect(result.manualHints.volumes).toEqual([{ name: "storage", mountPath: "/app/storage" }]);
  });

  test("identifies source-available and non-commercial licenses from LICENSE text", () => {
    expect(detectLicenseFromText("# PolyForm Noncommercial License 1.0.0\n")).toEqual({
      label: "PolyForm Noncommercial 1.0.0",
      spdxLike: "PolyForm-Noncommercial-1.0.0",
      nonCommercialOnly: true,
    });
    expect(detectLicenseFromText("Sustainable Use License Version 1.0")).toMatchObject({
      label: "Sustainable Use License",
      nonCommercialOnly: false,
    });
    expect(detectLicenseFromText("Business Source License 1.1")).toMatchObject({
      label: "Business Source License 1.1",
      spdxLike: "BSL-1.1",
    });
    expect(detectLicenseFromText("Functional Source License, Version 1.1, Apache 2.0")).toMatchObject({
      label: "Functional Source License 1.1",
      spdxLike: "FSL-1.1-Apache-2.0",
    });
    expect(detectLicenseFromText("Open WebUI License")).toMatchObject({
      label: "Open WebUI License",
    });
    expect(detectLicenseFromText("Dify Open Source License")).toMatchObject({
      label: "Dify Open Source License",
    });
    expect(detectLicenseFromText("Server Side Public License (SSPL)")).toMatchObject({
      label: "Server Side Public License 1.0",
    });
    expect(detectLicenseFromText("Elastic License 2.0")).toMatchObject({
      label: "Elastic License 2.0",
    });
    expect(detectLicenseFromText("MIT License ... Enterprise Edition commercial license")).toMatchObject({
      label: "MIT / Enterprise Edition",
    });

    const ncNotice = githubDeployLicenseNotice("nightly-labs/openbot", "NOASSERTION", "source-available-or-custom", {
      licenseName: "PolyForm Noncommercial 1.0.0",
      nonCommercialOnly: true,
    });
    expect(ncNotice.title).toContain("PolyForm Noncommercial 1.0.0");
    expect(ncNotice.body).toContain("restricts commercial use");
    expect(ncNotice.checkboxLabel).toContain("personal/non-commercial use");
  });

  test("detects nightly-labs/openbot Umbrel compose with setup port, stop timeout, and sandbox warning", () => {
    const umbrelCompose = `
version: "3.7"
services:
  app_proxy:
    environment:
      APP_HOST: __APP_ID___server_1
      APP_PORT: 8080
  server:
    image: ghcr.io/nightly-labs/openbot:__VERSION__@__DIGEST__
    restart: unless-stopped
    stop_grace_period: 1m
    shm_size: "1gb"
    security_opt:
      - seccomp=\${APP_DATA_DIR}/seccomp.json
      - no-new-privileges:true
    volumes:
      - \${APP_DATA_DIR}/data:/data
    environment:
      OPENBOT_SETUP_PAGE_PORT: "8080"
`;
    const result = detectGitHubDeployment({
      repo: {
        owner: "nightly-labs",
        name: "openbot",
        fullName: "nightly-labs/openbot",
        htmlUrl: "https://github.com/nightly-labs/openbot",
        description: "Local-first desktop workspace for persistent AI teammates",
        stars: 13262,
        defaultBranch: "main",
        archived: false,
        licenseSpdx: "NOASSERTION",
        licenseName: "Other",
      },
      files: {
        composeFiles: [{ path: "docker/umbrel/openbot/docker-compose.yml", content: umbrelCompose }],
        readme: null,
        dockerfile: null,
        licenseText: "# PolyForm Noncommercial License 1.0.0\nhttps://polyformproject.org/licenses/noncommercial/1.0.0",
      },
    });

    expect(result.repo.licenseCategory).toBe("source-available-or-custom");
    expect(result.repo.licenseName).toBe("PolyForm Noncommercial 1.0.0");
    expect(result.repo.nonCommercialOnly).toBe(true);
    expect(result.runtime).toMatchObject({
      kind: "docker-web",
      imageRepo: "ghcr.io/nightly-labs/openbot",
      imageTag: "latest",
      containerPort: 8080,
      hostPort: GITHUB_APP_HOST_PORT,
      seccompProfile: "userns",
      shmSizeMb: 1024,
      stopTimeoutSeconds: 60,
      env: { OPENBOT_SETUP_PAGE_PORT: "8080" },
    });
    expect(result.suggestedResources).toEqual({ cpu: 2, ram: 4 });
    expect(result.detection.warnings.some((w) => w.includes("extra Linux permissions or shared memory"))).toBe(false);

    const launchSpec = buildGitHubAppLaunchSpec(result.suggestedName, {
      sourceUrl: result.repo.htmlUrl,
      repoFullName: result.repo.fullName,
      licenseSpdx: result.repo.licenseSpdx,
      licenseCategory: result.repo.licenseCategory,
      licenseAccepted: true,
      runtime: result.runtime!,
    });
    validateWithPythonGuestRunner(launchSpec);
  });

  test("skips infra-only DB matrix (directus) and picks real web service over clickhouse/worker/caddy", () => {
    const dbOnlyCompose = `
services:
  postgres:
    image: postgis/postgis:18-3.6-alpine
    ports: ["5432:5432"]
  mssql:
    image: mcr.microsoft.com/mssql/server:2025-latest
    ports: ["1433:1433"]
  azure:
    image: mcr.microsoft.com/azure-storage/azurite:latest
    ports: ["10000:10000"]
`;
    const directusRes = detectGitHubDeployment({
      repo: {
        owner: "directus",
        name: "directus",
        fullName: "directus/directus",
        htmlUrl: "https://github.com/directus/directus",
        description: null,
        stars: 30000,
        defaultBranch: "main",
        archived: false,
        licenseSpdx: "NOASSERTION",
        licenseName: "Other",
      },
      files: { composeFiles: [{ path: "docker-compose.yml", content: dbOnlyCompose }], readme: null, dockerfile: null },
    });
    expect(directusRes.runtime).toBeNull();

    const langfuseCompose = `
services:
  postgres:
    image: docker.io/postgres:17
  redis:
    image: docker.io/redis:7
  clickhouse:
    image: docker.io/clickhouse/clickhouse-server:24.12-alpine
    ports: ["8123:8123"]
  langfuse-worker:
    image: docker.langfuse.com/langfuse/langfuse-worker:4
    ports: ["3030:3030"]
  langfuse-web:
    image: docker.langfuse.com/langfuse/langfuse:4
    ports: ["3000:3000"]
    depends_on: [postgres, redis, clickhouse]
`;
    const langfuseRes = detectGitHubDeployment({
      repo: {
        owner: "langfuse",
        name: "langfuse",
        fullName: "langfuse/langfuse",
        htmlUrl: "https://github.com/langfuse/langfuse",
        description: null,
        stars: 10000,
        defaultBranch: "main",
        archived: false,
        licenseSpdx: "NOASSERTION",
        licenseName: "Other",
      },
      files: { composeFiles: [{ path: "docker-compose.yml", content: langfuseCompose }], readme: null, dockerfile: null },
    });
    expect(langfuseRes.runtime?.kind).toBe("docker-stack");
    if (langfuseRes.runtime?.kind === "docker-stack") {
      expect(langfuseRes.runtime.web.service).toBe("langfuse-web");
      expect(langfuseRes.runtime.web.containerPort).toBe(3000);
    }
    validateWithPythonGuestRunner(
      buildGitHubAppLaunchSpec(langfuseRes.suggestedName, {
        sourceUrl: langfuseRes.repo.htmlUrl,
        repoFullName: langfuseRes.repo.fullName,
        licenseSpdx: langfuseRes.repo.licenseSpdx,
        licenseCategory: langfuseRes.repo.licenseCategory,
        licenseAccepted: true,
        runtime: langfuseRes.runtime!,
      }),
    );
  });

  test("auto-pins unpinned redis in multi-service stack (infisical) and parses user-pasted snippets", () => {
    const infisicalCompose = `
services:
  backend:
    image: infisical/infisical:latest
    depends_on: [db, redis]
    ports: ["80:8080"]
    environment:
      - SITE_URL=http://localhost:8080
      - ENCRYPTION_KEY=
  redis:
    image: redis
  db:
    image: postgres:14-alpine
    environment:
      - POSTGRES_USER=\${POSTGRES_USER}
`;
    const res = detectGitHubDeployment({
      repo: {
        owner: "Infisical",
        name: "infisical",
        fullName: "Infisical/infisical",
        htmlUrl: "https://github.com/Infisical/infisical",
        description: null,
        stars: 18000,
        defaultBranch: "main",
        archived: false,
        licenseSpdx: "NOASSERTION",
        licenseName: "Other",
      },
      files: {
        composeFiles: [{ path: "docker-compose.prod.yml", content: infisicalCompose }],
        readme: null,
        dockerfile: null,
        envExamples: [{ path: ".env.example", content: "POSTGRES_USER=infisical\n" }],
      },
    });
    expect(res.runtime?.kind).toBe("docker-stack");
    if (res.runtime?.kind === "docker-stack") {
      const redisSvc = res.runtime.services.find((s) => s.name === "redis");
      expect(redisSvc?.imageTag).toBe("7-alpine");
      const dbSvc = res.runtime.services.find((s) => s.name === "db");
      expect(dbSvc?.env?.POSTGRES_USER).toBe("infisical");
    }
    validateWithPythonGuestRunner(
      buildGitHubAppLaunchSpec(res.suggestedName, {
        sourceUrl: res.repo.htmlUrl,
        repoFullName: res.repo.fullName,
        licenseSpdx: res.repo.licenseSpdx,
        licenseCategory: res.repo.licenseCategory,
        licenseAccepted: true,
        runtime: res.runtime!,
      }),
    );

    const snippetRes = detectFromUserSnippet(
      {
        repo: {
          owner: "directus",
          name: "directus",
          fullName: "directus/directus",
          htmlUrl: "https://github.com/directus/directus",
          description: null,
          stars: 30000,
          defaultBranch: "main",
          archived: false,
          licenseSpdx: "NOASSERTION",
          licenseName: "Other",
        },
        files: { composeFiles: [], readme: null, dockerfile: null },
      },
      "docker run -p 8055:8055 -e SECRET=changeme directus/directus:11",
    );
    expect(snippetRes.detection.source).toBe("pasted-snippet");
    expect(snippetRes.runtime).toMatchObject({
      kind: "docker-web",
      imageRepo: "directus/directus",
      imageTag: "11",
      containerPort: 8055,
      generatedSecrets: ["SECRET"],
    });
    validateWithPythonGuestRunner(
      buildGitHubAppLaunchSpec(snippetRes.suggestedName, {
        sourceUrl: snippetRes.repo.htmlUrl,
        repoFullName: snippetRes.repo.fullName,
        licenseSpdx: snippetRes.repo.licenseSpdx,
        licenseCategory: snippetRes.repo.licenseCategory,
        licenseAccepted: true,
        runtime: snippetRes.runtime!,
      }),
    );
  });

  test("detects userns seccomp, shm_size, stop_grace_period, and setup port for nightly-labs/openbot Compose and docker run", () => {
    const repo = {
      owner: "nightly-labs",
      name: "openbot",
      fullName: "nightly-labs/openbot",
      htmlUrl: "https://github.com/nightly-labs/openbot",
      description: "Self-hosted OpenBot server",
      stars: 5000,
      defaultBranch: "main",
      archived: false,
      licenseSpdx: "NOASSERTION",
      licenseName: "Other",
    };
    const umbrelCompose = [
      'version: "3.7"',
      "services:",
      "  app_proxy:",
      "    environment:",
      "      APP_HOST: __APP_ID___server_1",
      "      APP_PORT: 8080",
      "  server:",
      "    image: ghcr.io/nightly-labs/openbot:__VERSION__@__DIGEST__",
      "    restart: unless-stopped",
      "    stop_grace_period: 1m",
      '    shm_size: "1gb"',
      "    security_opt:",
      "      - seccomp=${APP_DATA_DIR}/seccomp.json",
      "      - no-new-privileges:true",
      "    volumes:",
      "      - ${APP_DATA_DIR}/data:/data",
      "    environment:",
      '      OPENBOT_SETUP_PAGE_PORT: "8080"',
    ].join("\n");

    const composeRes = detectGitHubDeployment({
      repo,
      files: {
        composeFiles: [{ path: "docker/umbrel/openbot/docker-compose.yml", content: umbrelCompose }],
        readme: null,
        dockerfile: null,
      },
    });
    expect(composeRes.runtime).toMatchObject({
      kind: "docker-web",
      imageRepo: "ghcr.io/nightly-labs/openbot",
      imageTag: "latest",
      containerPort: 8080,
      hostPort: GITHUB_APP_HOST_PORT,
      seccompProfile: "userns",
      shmSizeMb: 1024,
      stopTimeoutSeconds: 60,
      env: { OPENBOT_SETUP_PAGE_PORT: "8080" },
    });
    expect(composeRes.suggestedResources).toEqual({ cpu: 2, ram: 4 });
    expect(composeRes.detection.warnings.some((w) => w.includes("extra Linux permissions"))).toBe(false);
    validateWithPythonGuestRunner(
      buildGitHubAppLaunchSpec(composeRes.suggestedName, {
        sourceUrl: composeRes.repo.htmlUrl,
        repoFullName: composeRes.repo.fullName,
        licenseSpdx: composeRes.repo.licenseSpdx,
        licenseCategory: composeRes.repo.licenseCategory,
        licenseAccepted: true,
        runtime: composeRes.runtime!,
      }),
    );

    const dockerRunSnippet = [
      "docker run -d --name openbot --restart unless-stopped \\",
      "  --security-opt seccomp=seccomp.json --security-opt no-new-privileges:true \\",
      "  --shm-size 1g --stop-timeout 60 \\",
      "  -v openbot-data:/data \\",
      "  ghcr.io/nightly-labs/openbot:latest",
    ].join("\n");
    const privCompose = [
      "services:",
      "  app:",
      "    image: ghcr.io/example/priv-app:1.0",
      "    privileged: true",
      "    security_opt:",
      "      - seccomp=unconfined",
      "    ports:",
      '      - "8080:8080"',
    ].join("\n");
    const privRes = detectGitHubDeployment({
      repo: { ...repo, name: "priv-app", fullName: "example/priv-app", htmlUrl: "https://github.com/example/priv-app" },
      files: { composeFiles: [{ path: "compose.yaml", content: privCompose }], readme: null, dockerfile: null },
    });
    expect(privRes.runtime).toMatchObject({ kind: "docker-web", seccompProfile: "userns" });
    expect(privRes.detection.warnings.some((w) => w.includes("seccomp=unconfined"))).toBe(true);
    expect(privRes.detection.warnings.some((w) => w.includes("extra Linux permissions or shared memory"))).toBe(true);

    const runRes = detectFromUserSnippet(
      { repo, files: { composeFiles: [], readme: null, dockerfile: null } },
      dockerRunSnippet,
    );
    expect(runRes.runtime).toMatchObject({
      kind: "docker-web",
      imageRepo: "ghcr.io/nightly-labs/openbot",
      imageTag: "latest",
      containerPort: 8080,
      seccompProfile: "userns",
      shmSizeMb: 1024,
      stopTimeoutSeconds: 60,
      env: { OPENBOT_SETUP_PAGE_PORT: "8080" },
    });
    validateWithPythonGuestRunner(
      buildGitHubAppLaunchSpec(runRes.suggestedName, {
        sourceUrl: runRes.repo.htmlUrl,
        repoFullName: runRes.repo.fullName,
        licenseSpdx: runRes.repo.licenseSpdx,
        licenseCategory: runRes.repo.licenseCategory,
        licenseAccepted: true,
        runtime: runRes.runtime!,
      }),
    );
  });
});

describe("github-app registry wiring", () => {
  test("registers github-app in agent-catalog and wake profiles", () => {
    const def = getAgent("github-app");
    expect(def).toBeDefined();
    expect(def?.dashboardPort).toBe(GITHUB_APP_HOST_PORT);
    expect(hostingDisclaimer(def)).toContain("upstream repository's license");

    const wake = AGENT_WAKE_PROFILES.find((p) => p.type === "github-app");
    expect(wake).toBeDefined();
    expect(wake?.appPorts).toContain(GITHUB_APP_HOST_PORT);
  });
});
