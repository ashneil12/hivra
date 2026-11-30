/**
 * @jest-environment jsdom
 */
import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { GitHubDeployPanel } from "../GitHubDeployPanel";
import { GITHUB_APP_HOST_PORT, type GitHubInspectResponse } from "@/lib/hivra/github-deploy";

const MOCK_N8N_RESPONSE: GitHubInspectResponse = {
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
    licenseUrl: "https://github.com/n8n-io/n8n/blob/master/LICENSE",
    licenseCategory: "source-available-or-custom",
  },
  detection: {
    source: "readme-docker-run",
    confidence: "high",
    detectedFile: "README.md",
    warnings: [],
  },
  suggestedName: "n8n",
  suggestedResources: { cpu: 1, ram: 2 },
  runtime: {
    kind: "docker-web",
    imageRepo: "docker.n8n.io/n8nio/n8n",
    imageTag: "latest",
    containerPort: 5678,
    hostPort: GITHUB_APP_HOST_PORT,
    healthPath: "/",
    volumes: [{ name: "n8n-data", mountPath: "/home/node/.n8n" }],
    proxyMode: "standard",
  },
  manualHints: {
    imageRepo: "docker.n8n.io/n8nio/n8n",
    imageTag: "latest",
    containerPort: 5678,
    healthPath: "/",
    volumes: [{ name: "n8n-data", mountPath: "/home/node/.n8n" }],
    env: {},
    generatedSecrets: [],
  },
};

describe("GitHubDeployPanel", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test("detects a pasted GitHub URL, requires license confirmation, and hands off a validated draft", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: MOCK_N8N_RESPONSE }),
    }) as unknown as typeof fetch;

    const onSelect = jest.fn();
    render(<GitHubDeployPanel onSelectGitHubDeploy={onSelect} />);

    fireEvent.change(screen.getByLabelText("GitHub repository URL"), {
      target: { value: "https://github.com/n8n-io/n8n" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Detect" }));

    await waitFor(() => {
      expect(screen.getByText("n8n-io/n8n")).toBeInTheDocument();
    });

    const continueBtn = screen.getByRole("button", { name: /Review and launch/i });
    expect(continueBtn).toBeDisabled();

    fireEvent.click(screen.getByRole("checkbox"));
    expect(continueBtn).toBeEnabled();

    fireEvent.click(continueBtn);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0][0]).toMatchObject({
      name: "n8n",
      githubDeploy: {
        sourceUrl: "https://github.com/n8n-io/n8n",
        licenseAccepted: true,
        runtime: {
          kind: "docker-web",
          imageRepo: "docker.n8n.io/n8nio/n8n",
          containerPort: 5678,
          hostPort: GITHUB_APP_HOST_PORT,
        },
      },
    });
  });
});
