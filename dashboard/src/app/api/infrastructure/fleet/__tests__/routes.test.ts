import { NextRequest } from "next/server";

const mockResolveHubUserId = jest.fn();
const mockListProjects = jest.fn();
const mockCreateProject = jest.fn();
const mockListPreviews = jest.fn();
const mockCreatePreview = jest.fn();
const mockUpdatePreview = jest.fn();
const mockProxyPreview = jest.fn();
const mockListModels = jest.fn();
const mockListGatewayModels = jest.fn();
const mockRouteCompletion = jest.fn();
const mockListSecrets = jest.fn();
const mockUpsertSecret = jest.fn();
const mockListServices = jest.fn();
const mockDispatch = jest.fn();

jest.mock("@/lib/infrastructure/cli-auth", () => {
  const actual = jest.requireActual("@/lib/infrastructure/cli-auth");
  return {
    ...actual,
    resolveHubUserId: (...args: unknown[]) => mockResolveHubUserId(...args),
  };
});

jest.mock("@/lib/infrastructure/fleet-os", () => {
  const actual = jest.requireActual("@/lib/infrastructure/fleet-os");
  return {
    ...actual,
    listFleetProjects: (...args: unknown[]) => mockListProjects(...args),
    createFleetProject: (...args: unknown[]) => mockCreateProject(...args),
    listFleetPreviewLinks: (...args: unknown[]) => mockListPreviews(...args),
    createFleetPreviewLink: (...args: unknown[]) => mockCreatePreview(...args),
    updateFleetPreviewLink: (...args: unknown[]) => mockUpdatePreview(...args),
    proxyFleetPreviewRequest: (...args: unknown[]) => mockProxyPreview(...args),
    listFleetModelAccounts: (...args: unknown[]) => mockListModels(...args),
    listFleetGatewayModels: (...args: unknown[]) => mockListGatewayModels(...args),
    routeFleetChatCompletion: (...args: unknown[]) => mockRouteCompletion(...args),
    listFleetSecrets: (...args: unknown[]) => mockListSecrets(...args),
    upsertFleetSecret: (...args: unknown[]) => mockUpsertSecret(...args),
    listFleetServices: (...args: unknown[]) => mockListServices(...args),
    dispatchFleetWorkload: (...args: unknown[]) => mockDispatch(...args),
  };
});

import { GET as getProjects, POST as postProject } from "../projects/route";
import { GET as getPreviews } from "../previews/route";
import { PATCH as patchPreview } from "../previews/[id]/route";
import { GET as getPreviewProxy, HEAD as headPreviewProxy, POST as postPreviewProxy } from "../previews/[id]/proxy/route";
import { POST as postCompletions } from "../models/completions/route";
import { POST as postV1ChatCompletions } from "../models/v1/chat/completions/route";
import { GET as getV1Models } from "../models/v1/models/route";
import { POST as postChatCompletions } from "../models/chat/completions/route";
import { GET as getSecrets, POST as postSecret } from "../secrets/route";
import { GET as getServices } from "../services/route";
import { POST as postDispatch } from "../dispatch/route";

describe("/api/infrastructure/fleet/* routes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("enforces auth and scopes across projects, previews, secrets, models, services, and dispatch", async () => {
    mockResolveHubUserId.mockResolvedValueOnce(null);
    expect((await getProjects(new NextRequest("https://hivra.cloud/api/infrastructure/fleet/projects"))).status).toBe(401);

    mockResolveHubUserId.mockResolvedValueOnce({ userId: "u1", authMethod: "cli_token", scopes: ["fleet:read"] });
    mockListProjects.mockResolvedValueOnce([{ id: "p1", slug: "pluto" }]);
    expect((await getProjects(new NextRequest("https://hivra.cloud/api/infrastructure/fleet/projects"))).status).toBe(200);

    // secrets:write required for POST /secrets
    mockResolveHubUserId.mockResolvedValueOnce({ userId: "u1", authMethod: "cli_token", scopes: ["fleet:read"] });
    const forbiddenSecret = await postSecret(
      new NextRequest("https://hivra.cloud/api/infrastructure/fleet/secrets", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer hvu_test" },
        body: JSON.stringify({ keyName: "API_KEY", value: "abc" }),
      }),
    );
    expect(forbiddenSecret.status).toBe(403);

    // Valid secret store via session
    mockResolveHubUserId.mockResolvedValueOnce({ userId: "u1", authMethod: "session" });
    mockUpsertSecret.mockResolvedValueOnce({ id: "s1", keyName: "API_KEY", valuePreview: "abc..." });
    const okSecret = await postSecret(
      new NextRequest("https://hivra.cloud/api/infrastructure/fleet/secrets", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://hivra.cloud", "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ keyName: "API_KEY", value: "secret-val-123" }),
      }),
    );
    expect(okSecret.status).toBe(201);

    // Preview proxy returns sandboxed CSP header
    mockResolveHubUserId.mockResolvedValueOnce({ userId: "u1", authMethod: "session" });
    mockProxyPreview.mockResolvedValueOnce({ statusCode: 200, contentType: "text/html", body: Buffer.from("<h1>Hi</h1>") });
    const proxyRes = await getPreviewProxy(
      new NextRequest("https://hivra.cloud/api/infrastructure/fleet/previews/00000000-0000-4000-8000-000000000501/proxy?path=/"),
      { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000501" }) },
    );
    expect(proxyRes.status).toBe(200);
    expect(proxyRes.headers.get("Content-Security-Policy")).toContain("sandbox");

    // Model gateway completion endpoint
    mockResolveHubUserId.mockResolvedValueOnce({ userId: "u1", authMethod: "cli_token", scopes: ["models:use"] });
    mockRouteCompletion.mockResolvedValueOnce({
      completion: { id: "c1", choices: [{ message: { content: "hi" } }] },
      routedVia: { accountId: "a1", label: "Pool 1", provider: "openai" },
      failoverAttempts: 1,
    });
    const compRes = await postCompletions(
      new NextRequest("https://hivra.cloud/api/infrastructure/fleet/models/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer hvu_test" },
        body: JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    expect(compRes.status).toBe(200);

    // OpenAI SDK /chat/completions alias route works identically
    mockResolveHubUserId.mockResolvedValueOnce({ userId: "u1", authMethod: "cli_token", scopes: ["models:use"] });
    mockRouteCompletion.mockResolvedValueOnce({
      completion: { id: "c2", choices: [{ message: { content: "hi chat" } }] },
      routedVia: { accountId: "a1", label: "Pool 1", provider: "openai" },
      failoverAttempts: 1,
    });
    const chatCompRes = await postChatCompletions(
      new NextRequest("https://hivra.cloud/api/infrastructure/fleet/models/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer hvu_test" },
        body: JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    expect(chatCompRes.status).toBe(200);

    // Preview proxy handles 204 No Content without throwing Response null-body error
    mockResolveHubUserId.mockResolvedValueOnce({ userId: "u1", authMethod: "session" });
    mockProxyPreview.mockResolvedValueOnce({ statusCode: 204, contentType: "text/plain", body: Buffer.alloc(0) });
    const proxy204 = await getPreviewProxy(
      new NextRequest("https://hivra.cloud/api/infrastructure/fleet/previews/00000000-0000-4000-8000-000000000501/proxy?path=/empty"),
      { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000501" }) },
    );
    expect(proxy204.status).toBe(204);

    // Dispatch with secretsEnv requires secrets:write scope
    mockResolveHubUserId.mockResolvedValueOnce({ userId: "u1", authMethod: "cli_token", scopes: ["hosts:write"] });
    const deniedSecretDispatch = await postDispatch(
      new NextRequest("https://hivra.cloud/api/infrastructure/fleet/dispatch", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer hvu_test" },
        body: JSON.stringify({ command: "env", secretsEnv: "prod" }),
      }),
    );
    expect(deniedSecretDispatch.status).toBe(403);

    // Dispatch without computers:exec scope (hosts:write only) is refused
    mockResolveHubUserId.mockResolvedValueOnce({ userId: "u1", authMethod: "cli_token", scopes: ["hosts:write"] });
    const deniedNoExec = await postDispatch(
      new NextRequest("https://hivra.cloud/api/infrastructure/fleet/dispatch", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer hvu_test" },
        body: JSON.stringify({ command: "echo hi" }),
      }),
    );
    expect(deniedNoExec.status).toBe(403);

    // Services, Previews, Secrets GET + Dispatch POST
    mockResolveHubUserId.mockResolvedValue({ userId: "u1", authMethod: "cli_token", scopes: ["hosts:read", "hosts:write", "computers:exec"] });
    mockListPreviews.mockResolvedValueOnce([]);
    mockListSecrets.mockResolvedValueOnce([]);
    mockListServices.mockResolvedValueOnce([]);
    mockCreateProject.mockResolvedValueOnce({ id: "p2", slug: "app" });
    mockDispatch.mockResolvedValueOnce({ targetType: "cloud-overflow", computerId: "c1", computerName: "advin-kc-1", result: {} });
    expect((await getPreviews(new NextRequest("https://hivra.cloud/api/infrastructure/fleet/previews"))).status).toBe(200);
    expect((await getSecrets(new NextRequest("https://hivra.cloud/api/infrastructure/fleet/secrets"))).status).toBe(200);
    expect((await getServices(new NextRequest("https://hivra.cloud/api/infrastructure/fleet/services"))).status).toBe(200);
    expect(
      (
        await postProject(
          new NextRequest("https://hivra.cloud/api/infrastructure/fleet/projects", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer hvu_test" },
            body: JSON.stringify({
              name: "App",
              slug: "app",
              alphaHostId: "00000000-0000-4000-8000-000000000502",
              alphaPath: "~/app",
            }),
          }),
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await postDispatch(
          new NextRequest("https://hivra.cloud/api/infrastructure/fleet/dispatch", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer hvu_test" },
            body: JSON.stringify({ command: "echo hi" }),
          }),
        )
      ).status,
    ).toBe(201);
  });

  it("supports OpenAI SDK /v1/chat/completions + /v1/models and preview proxy 204/HEAD/POST", async () => {
    mockResolveHubUserId.mockResolvedValueOnce({ userId: "u1", authMethod: "cli_token", scopes: ["models:use"] });
    mockListGatewayModels.mockResolvedValueOnce([{ id: "gpt-5", object: "model", owned_by: "openai" }]);
    const modelsRes = await getV1Models(
      new NextRequest("https://hivra.cloud/api/infrastructure/fleet/models/v1/models", {
        headers: { authorization: "Bearer hvu_test" },
      }),
    );
    expect(modelsRes.status).toBe(200);
    const modelsJson = await modelsRes.json();
    expect(modelsJson.object).toBe("list");
    expect(modelsJson.data[0].id).toBe("gpt-5");

    mockResolveHubUserId.mockResolvedValueOnce({ userId: "u1", authMethod: "cli_token", scopes: ["models:use"] });
    mockRouteCompletion.mockResolvedValueOnce({
      completion: { id: "c2", choices: [{ message: { content: "sdk ok" } }] },
      routedVia: { accountId: "a1", label: "Pool", provider: "openai" },
      failoverAttempts: 1,
    });
    const v1CompRes = await postV1ChatCompletions(
      new NextRequest("https://hivra.cloud/api/infrastructure/fleet/models/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer hvu_test" },
        body: JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "hi" }], user: "sdk-user" }),
      }),
    );
    expect(v1CompRes.status).toBe(200);

    // 204 No Content & HEAD & POST on preview proxy
    const pid = "00000000-0000-4000-8000-000000000501";
    mockResolveHubUserId.mockResolvedValueOnce({ userId: "u1", authMethod: "session" });
    mockProxyPreview.mockResolvedValueOnce({ statusCode: 204, contentType: "text/plain", body: Buffer.alloc(0) });
    const res204 = await getPreviewProxy(
      new NextRequest(`https://hivra.cloud/api/infrastructure/fleet/previews/${pid}/proxy?path=/ping`),
      { params: Promise.resolve({ id: pid }) },
    );
    expect(res204.status).toBe(204);

    mockResolveHubUserId.mockResolvedValueOnce({ userId: "u1", authMethod: "session" });
    mockProxyPreview.mockResolvedValueOnce({ statusCode: 200, contentType: "text/html", body: Buffer.from("ignored") });
    const headRes = await headPreviewProxy(
      new NextRequest(`https://hivra.cloud/api/infrastructure/fleet/previews/${pid}/proxy?path=/`, { method: "HEAD" }),
      { params: Promise.resolve({ id: pid }) },
    );
    expect(headRes.status).toBe(200);

    mockResolveHubUserId.mockResolvedValueOnce({ userId: "u1", authMethod: "cli_token", scopes: ["fleet:write"] });
    mockProxyPreview.mockResolvedValueOnce({ statusCode: 201, contentType: "application/json", body: Buffer.from('{"ok":true}') });
    const postRes = await postPreviewProxy(
      new NextRequest(`https://hivra.cloud/api/infrastructure/fleet/previews/${pid}/proxy?path=/submit`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer hvu_test" },
        body: JSON.stringify({ hello: "world" }),
      }),
      { params: Promise.resolve({ id: pid }) },
    );
    expect(postRes.status).toBe(201);

    mockResolveHubUserId.mockResolvedValueOnce({ userId: "u1", authMethod: "cli_token", scopes: ["fleet:write"] });
    const compId = "00000000-0000-4000-8000-000000000401";
    mockUpdatePreview.mockResolvedValueOnce({ id: pid, hostId: null, computerId: compId, targetPort: 3000 });
    const patchRes = await patchPreview(
      new NextRequest(`https://hivra.cloud/api/infrastructure/fleet/previews/${pid}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", authorization: "Bearer hvu_test" },
        body: JSON.stringify({ computerId: compId, targetPort: 3000 }),
      }),
      { params: Promise.resolve({ id: pid }) },
    );
    expect(patchRes.status).toBe(200);
    expect(mockUpdatePreview).toHaveBeenCalledWith("u1", pid, { computerId: compId, targetPort: 3000 });
  });
});
