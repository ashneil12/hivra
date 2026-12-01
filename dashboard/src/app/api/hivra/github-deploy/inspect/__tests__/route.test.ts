/**
 * @jest-environment node
 */

jest.mock("@clerk/nextjs/server", () => ({
  auth: jest.fn(),
}));

import { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { inspectPublicGitHubRepo, POST, rankComposePathsFromTree } from "../route";

const mockAuth = auth as unknown as jest.Mock;

function makeRequest(body: unknown, opts: { contentType?: string; origin?: string } = {}) {
  const origin = opts.origin ?? "http://localhost:3000";
  const headers = new Headers({
    "content-type": opts.contentType ?? "application/json",
    origin,
    host: "localhost:3000",
    "sec-fetch-site": origin === "http://localhost:3000" ? "same-origin" : "cross-site",
  });
  return new NextRequest("http://localhost:3000/api/hivra/github-deploy/inspect", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /api/hivra/github-deploy/inspect", () => {
  const prevFlag = process.env.NEXT_PUBLIC_HIVRA_GITHUB_DEPLOY;

  beforeEach(() => {
    jest.resetAllMocks();
    process.env.NEXT_PUBLIC_HIVRA_GITHUB_DEPLOY = "1";
    mockAuth.mockResolvedValue({ userId: "user_test_123" });
  });

  afterAll(() => {
    if (prevFlag === undefined) delete process.env.NEXT_PUBLIC_HIVRA_GITHUB_DEPLOY;
    else process.env.NEXT_PUBLIC_HIVRA_GITHUB_DEPLOY = prevFlag;
  });

  test("returns 401 when unauthenticated", async () => {
    mockAuth.mockResolvedValue({ userId: null });
    const res = await POST(makeRequest({ url: "https://github.com/n8n-io/n8n" }));
    expect(res.status).toBe(401);
  });

  test("returns 403 on cross-origin request", async () => {
    const res = await POST(makeRequest({ url: "https://github.com/n8n-io/n8n" }, { origin: "https://evil.example" }));
    expect(res.status).toBe(403);
  });

  test("returns 415 on non-JSON content type", async () => {
    const res = await POST(makeRequest("url=https://github.com/n8n-io/n8n", { contentType: "text/plain" }));
    expect(res.status).toBe(415);
  });

  test("returns 400 on invalid GitHub URL", async () => {
    const res = await POST(makeRequest({ url: "https://evil.example/not-github/repo" }));
    expect(res.status).toBe(400);
  });

  test("inspectPublicGitHubRepo returns detected runtime and no-store metadata", async () => {
    const fakeFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://api.github.com/repos/n8n-io/n8n") {
        return new Response(
          JSON.stringify({
            name: "n8n",
            owner: { login: "n8n-io" },
            description: "Workflow automation",
            stargazers_count: 200000,
            default_branch: "master",
            archived: false,
            private: false,
            license: { spdx_id: "NOASSERTION", name: "Other" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://raw.githubusercontent.com/n8n-io/n8n/master/README.md") {
        return new Response(
          "docker run -it --rm --name n8n -p 5678:5678 -v n8n_data:/home/node/.n8n docker.n8n.io/n8nio/n8n\n",
          { status: 200 },
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const result = await inspectPublicGitHubRepo("https://github.com/n8n-io/n8n", {
      fetchImpl: fakeFetch,
      githubToken: null,
    });
    expect(result.repo.fullName).toBe("n8n-io/n8n");
    expect(result.repo.licenseCategory).toBe("source-available-or-custom");
    expect(result.runtime?.kind).toBe("docker-web");
  });

  test("follows safe api.github.com 301 redirects for renamed repos and blocks external redirects", async () => {
    const redirectFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://api.github.com/repos/lobehub/lobe-chat") {
        return new Response(null, {
          status: 301,
          headers: { location: "https://api.github.com/repositories/999" },
        });
      }
      if (url === "https://api.github.com/repositories/999") {
        return new Response(
          JSON.stringify({
            name: "lobehub",
            owner: { login: "lobehub" },
            description: "AI workspace",
            stargazers_count: 50000,
            default_branch: "main",
            archived: false,
            private: false,
            license: { spdx_id: "NOASSERTION", name: "Other" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://raw.githubusercontent.com/lobehub/lobehub/main/LICENSE") {
        return new Response("Apache License 2.0 with Enterprise Edition terms", { status: 200 });
      }
      if (url === "https://raw.githubusercontent.com/lobehub/lobehub/main/README.md") {
        return new Response("docker run -p 3210:3210 lobehub/lobe-chat:latest\n", { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const okRes = await inspectPublicGitHubRepo("https://github.com/lobehub/lobe-chat", {
      fetchImpl: redirectFetch,
      githubToken: null,
    });
    expect(okRes.repo.fullName).toBe("lobehub/lobehub");
    expect(okRes.repo.licenseName).toBe("Apache-2.0 / Enterprise Edition");

    const evilRedirectFetch = jest.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/steal" },
      });
    }) as unknown as typeof fetch;

    await expect(
      inspectPublicGitHubRepo("https://github.com/acme/evil", {
        fetchImpl: evilRedirectFetch,
        githubToken: null,
      }),
    ).rejects.toThrow(/Blocked redirect/);
  });

  test("ranks production/umbrel compose paths ahead of root and excludes dev/test compose files", () => {
    const ranked = rankComposePathsFromTree([
      "docker-compose.dev.yml",
      "docker-compose.test.yml",
      "docker/compose.yaml",
      "docker/umbrel/openbot/docker-compose.yml",
      "docker-compose.prod.yml",
      ".github/resources/docker-compose.be-test.yml",
    ]);
    expect(ranked).toEqual([
      "docker-compose.prod.yml",
      "docker/umbrel/openbot/docker-compose.yml",
      "docker/compose.yaml",
    ]);
  });

  test("supports user-pasted snippet inspection alongside verified GitHub metadata", async () => {
    const fakeFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://api.github.com/repos/directus/directus") {
        return new Response(
          JSON.stringify({
            name: "directus",
            owner: { login: "directus" },
            description: "Data platform",
            stargazers_count: 30000,
            default_branch: "main",
            archived: false,
            private: false,
            license: { spdx_id: "NOASSERTION", name: "Other" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://raw.githubusercontent.com/directus/directus/main/LICENSE") {
        return new Response("Business Source License 1.1", { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const result = await inspectPublicGitHubRepo("https://github.com/directus/directus", {
      fetchImpl: fakeFetch,
      githubToken: null,
      snippet: "docker run -p 8055:8055 directus/directus:11",
    });
    expect(result.detection.source).toBe("pasted-snippet");
    expect(result.repo.licenseName).toBe("Business Source License 1.1");
    expect(result.runtime).toMatchObject({
      kind: "docker-web",
      imageRepo: "directus/directus",
      containerPort: 8055,
    });
  });

  test("starts README.md and LICENSE fetches concurrently with git/trees", async () => {
    let resolveTree!: (value: Response) => void;
    const requestedUrls: string[] = [];
    const concurrentFetch = jest.fn((input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "https://api.github.com/repos/demo/fast-app") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              name: "fast-app",
              owner: { login: "demo" },
              description: "Fast app",
              stargazers_count: 100,
              default_branch: "main",
              archived: false,
              private: false,
              license: { spdx_id: "NOASSERTION", name: "Other" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      if (url.includes("/git/trees/")) {
        return new Promise<Response>((resolve) => {
          resolveTree = resolve;
        });
      }
      if (url === "https://raw.githubusercontent.com/demo/fast-app/main/README.md") {
        return Promise.resolve(
          new Response("docker run -p 8080:8080 ghcr.io/demo/fast-app:1.0\n", { status: 200 }),
        );
      }
      if (url === "https://raw.githubusercontent.com/demo/fast-app/main/LICENSE") {
        return Promise.resolve(new Response("PolyForm Noncommercial License 1.0.0", { status: 200 }));
      }
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    }) as unknown as typeof fetch;

    const inspectPromise = inspectPublicGitHubRepo("https://github.com/demo/fast-app", {
      fetchImpl: concurrentFetch,
      githubToken: null,
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(requestedUrls).toContain("https://api.github.com/repos/demo/fast-app/git/trees/main?recursive=1");
    expect(requestedUrls).toContain("https://raw.githubusercontent.com/demo/fast-app/main/README.md");
    expect(requestedUrls).toContain("https://raw.githubusercontent.com/demo/fast-app/main/LICENSE");

    resolveTree(new Response(JSON.stringify({ tree: [{ path: "README.md", type: "blob" }] }), { status: 200 }));
    const result = await inspectPromise;
    expect(result.runtime?.kind).toBe("docker-web");
    expect(result.repo.nonCommercialOnly).toBe(true);
  });
});
