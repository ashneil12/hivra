import { execFileSync } from "node:child_process";
import path from "node:path";

import {
  buildGitHubAppLaunchSpec,
  classifyGitHubLicense,
  GITHUB_APP_HOST_PORT,
  GITHUB_APP_ID,
  GitHubDeployRuntimeSchema,
  GitHubDeploySpecSchema,
  parseGitHubRepoUrl,
} from "../github-deploy";
import { detectGitHubDeployment } from "../github-deploy-detector";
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
