import { createHmac } from "crypto";
import type { AgentWebApiClient } from "@/lib/agent-web-api";
import { fetchFirstReachableGatewayResponse } from "@/lib/agent-gateway";
import { extractHermesSessionToken } from "@/lib/hermes-web";

function buildSignedAgentHeaders(params: {
  apiServerKey: string;
  body?: string;
  extraHeaders?: Record<string, string>;
  sessionToken?: string;
}) {
  const timestamp = Date.now().toString();
  const signedPayload = params.body ? `${timestamp}.${params.body}` : timestamp;
  const signature = createHmac("sha256", params.apiServerKey)
    .update(signedPayload)
    .digest("hex");

  return {
    Accept: "application/json",
    Connection: "close",
    ...(params.sessionToken ? { Authorization: `Bearer ${params.sessionToken}` } : {}),
    ...(params.extraHeaders || {}),
    "X-Hermes-Timestamp": timestamp,
    "X-Hermes-Signature": signature,
  };
}

async function fetchProvisionSessionToken(params: {
  baseUrl: string;
  apiServerKey: string;
  instanceIpv4?: string | null;
}) {
  const htmlHeaders = buildSignedAgentHeaders({
    apiServerKey: params.apiServerKey,
    extraHeaders: { Accept: "text/html" },
  });
  const { response: htmlResponse } = await fetchFirstReachableGatewayResponse({
    baseUrl: params.baseUrl,
    pathname: "/",
    instanceIpv4: params.instanceIpv4 || undefined,
    method: "GET",
    headers: htmlHeaders,
    timeoutMs: 15_000,
  });

  if (htmlResponse.ok) {
    const token = extractHermesSessionToken(await htmlResponse.text());
    if (token) return token;
  }

  const { response: jsonResponse } = await fetchFirstReachableGatewayResponse({
    baseUrl: params.baseUrl,
    pathname: "/api/auth/session-token",
    instanceIpv4: params.instanceIpv4 || undefined,
    method: "GET",
    headers: buildSignedAgentHeaders({
      apiServerKey: params.apiServerKey,
      extraHeaders: { Accept: "application/json" },
    }),
    timeoutMs: 15_000,
  });

  if (!jsonResponse.ok) {
    throw new Error(`Agent session token request returned ${jsonResponse.status}`);
  }

  const payload = (await jsonResponse.json().catch(() => null)) as { token?: string } | null;
  if (!payload?.token?.trim()) {
    throw new Error("Agent session token not found");
  }

  return payload.token.trim();
}

export async function buildProvisionAgentApiClient(params: {
  gatewayUrl: string;
  apiServerKey: string;
  instanceIpv4?: string | null;
}): Promise<AgentWebApiClient> {
  const baseUrl = `${params.gatewayUrl.replace(/\/$/, "")}/web-api`;
  const sessionToken = await fetchProvisionSessionToken({
    baseUrl,
    apiServerKey: params.apiServerKey,
    instanceIpv4: params.instanceIpv4,
  });

  return {
    baseUrl,
    async get() {
      throw new Error("GET is not implemented for the provisioning agent API client");
    },
    async put() {
      throw new Error("PUT is not implemented for the provisioning agent API client");
    },
    async del() {
      throw new Error("DELETE is not implemented for the provisioning agent API client");
    },
    async post(path: string, body?: unknown, options?: { timeout?: number }) {
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const { response } = await fetchFirstReachableGatewayResponse({
        baseUrl,
        pathname: path,
        instanceIpv4: params.instanceIpv4 || undefined,
        method: "POST",
        headers: buildSignedAgentHeaders({
          apiServerKey: params.apiServerKey,
          body: payload,
          sessionToken,
          extraHeaders: { "Content-Type": "application/json" },
        }),
        body: payload,
        timeoutMs: options?.timeout ?? 15_000,
      });
      return response;
    },
  };
}
