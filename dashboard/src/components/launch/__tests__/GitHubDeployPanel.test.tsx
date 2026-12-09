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

  test("auto-inspects initialRepoUrl, renders non-commercial badge, and keeps license checkbox unchecked", async () => {
    const openbotResponse: GitHubInspectResponse = {
      ...MOCK_N8N_RESPONSE,
      repo: {
        ...MOCK_N8N_RESPONSE.repo,
        owner: "nightly-labs",
        name: "openbot",
        fullName: "nightly-labs/openbot",
        htmlUrl: "https://github.com/nightly-labs/openbot",
        licenseSpdx: "NOASSERTION",
        licenseName: "PolyForm Noncommercial 1.0.0",
        nonCommercialOnly: true,
      },
      suggestedName: "openbot",
    };

    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: openbotResponse }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(
      <GitHubDeployPanel
        initialRepoUrl="https://github.com/nightly-labs/openbot"
        onSelectGitHubDeploy={jest.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("nightly-labs/openbot")).toBeInTheDocument();
    });
    expect(screen.getByText("PolyForm Noncommercial 1.0.0")).toBeInTheDocument();
    expect(screen.getByText("Non-commercial license")).toBeInTheDocument();
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    expect(screen.getByRole("button", { name: /Review and launch/i })).toBeDisabled();
  });

  test("preserves docker-stack services when editing web env vars and supports pasted snippets", async () => {
    const stackResponse: GitHubInspectResponse = {
      ...MOCK_N8N_RESPONSE,
      detection: {
        source: "compose",
        confidence: "high",
        detectedFile: "docker-compose.yml",
        warnings: [],
      },
      runtime: {
        kind: "docker-stack",
        services: [
          { name: "db", imageRepo: "postgres", imageTag: "16-alpine" },
          { name: "app", imageRepo: "infisical/infisical", imageTag: "latest", dependsOn: ["db"] },
        ],
        web: {
          service: "app",
          containerPort: 8080,
          hostPort: GITHUB_APP_HOST_PORT,
          healthPath: "/",
          proxyMode: "standard",
        },
      },
    };

    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: stackResponse }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const onSelect = jest.fn();
    render(<GitHubDeployPanel initialRepoUrl="https://github.com/Infisical/infisical" onSelectGitHubDeploy={onSelect} />);

    await waitFor(() => {
      expect(screen.getByText(/docker-stack/)).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText(/Environment variables/i), {
      target: { value: "SITE_URL=${HIVRA_PUBLIC_ORIGIN}" },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Review and launch/i }));

    expect(onSelect).toHaveBeenCalledTimes(1);
    const chosenRuntime = onSelect.mock.calls[0][0].githubDeploy.runtime;
    expect(chosenRuntime.kind).toBe("docker-stack");
    expect(chosenRuntime.services).toHaveLength(2);
    expect(chosenRuntime.services[1].env).toEqual({ SITE_URL: "${HIVRA_PUBLIC_ORIGIN}" });
  });

  test("shows polite loading status during detection and discloses optional fields only when pre-populated", async () => {
    let resolveInspect!: (res: Response) => void;
    global.fetch = jest.fn().mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveInspect = resolve; }),
    ) as unknown as typeof fetch;

    const { unmount } = render(<GitHubDeployPanel onSelectGitHubDeploy={jest.fn()} />);
    fireEvent.change(screen.getByLabelText("GitHub repository URL"), {
      target: { value: "https://github.com/example/manual-app" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Detect" }));

    expect(screen.getByRole("status")).toHaveTextContent("Checking repository files…");
    expect(screen.getByRole("button", { name: "Detecting..." })).toHaveAttribute("aria-busy", "true");

    const manualBlank: GitHubInspectResponse = {
      ...MOCK_N8N_RESPONSE,
      repo: { ...MOCK_N8N_RESPONSE.repo, fullName: "example/manual-app" },
      detection: { source: "manual", confidence: "low", detectedFile: null, warnings: [] },
      runtime: null,
      manualHints: {
        containerPort: 8080,
        healthPath: "/",
        volumes: [{ name: "data", mountPath: "/data" }],
        env: {},
        generatedSecrets: [],
      },
    };
    resolveInspect({ ok: true, json: async () => ({ data: manualBlank }) } as Response);

    await waitFor(() => expect(screen.getByText("example/manual-app")).toBeInTheDocument());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    const closedOptional = screen.getByText("Optional storage, health & environment").closest("details")!;
    expect(closedOptional).not.toHaveAttribute("open");
    unmount();

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: MOCK_N8N_RESPONSE }),
    }) as unknown as typeof fetch;
    render(<GitHubDeployPanel onSelectGitHubDeploy={jest.fn()} />);
    fireEvent.change(screen.getByLabelText("GitHub repository URL"), {
      target: { value: "https://github.com/n8n-io/n8n" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Detect" }));

    await waitFor(() => expect(screen.getByText("n8n-io/n8n")).toBeInTheDocument());
    const openOptional = screen.getByText("Optional storage, health & environment").closest("details")!;
    expect(openOptional).toHaveAttribute("open");
  });

  it("discards a slower earlier inspect response when a newer inspect completes first", async () => {
    let resolveFirst!: (v: unknown) => void;
    const secondResponse = {
      ...MOCK_N8N_RESPONSE,
      repo: { ...MOCK_N8N_RESPONSE.repo, fullName: "example/newer-repo", htmlUrl: "https://github.com/example/newer-repo" },
    };
    const fetchMock = jest.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: secondResponse }) });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<GitHubDeployPanel onSelectGitHubDeploy={jest.fn()} />);
    const input = screen.getByLabelText("GitHub repository URL");
    fireEvent.change(input, { target: { value: "https://github.com/n8n-io/n8n" } });
    fireEvent.submit(input.closest("form")!);
    fireEvent.change(input, { target: { value: "https://github.com/example/newer-repo" } });
    fireEvent.submit(input.closest("form")!);

    expect(await screen.findByText("example/newer-repo")).toBeInTheDocument();
    resolveFirst({ ok: true, json: async () => ({ data: MOCK_N8N_RESPONSE }) });
    await waitFor(() => expect(screen.getByText("example/newer-repo")).toBeInTheDocument());
    expect(screen.queryByText("n8n-io/n8n")).not.toBeInTheDocument();
  });
});
