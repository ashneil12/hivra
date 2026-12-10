import { createHash, createHmac } from "node:crypto";
import dns from "node:dns/promises";
import https from "node:https";
import { reservedAddressReason } from "@/lib/url-safety";

export interface S3BackupTargetConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  pathStyle?: boolean;
  prefix?: string;
}

export interface S3ProbeResult {
  ok: boolean;
  error: string | null;
  statusCode?: number | null;
  errorCode?: string | null;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

export function signS3PutRequest(params: {
  region: string;
  accessKey: string;
  secretKey: string;
  host: string;
  path: string;
  body: string;
  timestamp: string;
}): Record<string, string> {
  const date = params.timestamp.slice(0, 8);
  const payloadHash = sha256Hex(params.body);
  const canonical = [
    "PUT",
    params.path,
    "",
    `host:${params.host}`,
    `x-amz-content-sha256:${payloadHash}`,
    `x-amz-date:${params.timestamp}`,
    "",
    "host;x-amz-content-sha256;x-amz-date",
    payloadHash,
  ].join("\n");
  const scope = `${date}/${params.region}/s3/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${params.timestamp}\n${scope}\n${sha256Hex(canonical)}`;

  const kDate = hmacSha256(`AWS4${params.secretKey}`, date);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = hmacSha256(kSigning, stringToSign).toString("hex");

  return {
    Host: params.host,
    "x-amz-date": params.timestamp,
    "x-amz-content-sha256": payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKey}/${scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${signature}`,
  };
}

export function mapS3ErrorCode(statusCode: number, xmlBody: string): { code: string | null; message: string } {
  const match = /<Code>([A-Za-z0-9_-]{1,64})<\/Code>/.exec(xmlBody);
  const code = match?.[1] ?? null;
  switch (code) {
    case "NoSuchBucket":
      return { code, message: "That bucket does not exist at this endpoint." };
    case "InvalidAccessKeyId":
    case "SignatureDoesNotMatch":
      return { code, message: "Credentials were rejected. Check your access key and secret key." };
    case "AccessDenied":
      return { code, message: "Credentials do not have write permission on this bucket." };
    case "AuthorizationHeaderMalformed":
    case "IllegalLocationConstraintException":
      return { code, message: "The configured region does not match this bucket." };
    default:
      return {
        code,
        message: `Storage endpoint returned HTTP ${statusCode}${code ? ` (${code})` : ""}.`,
      };
  }
}

export interface S3ProbeDeps {
  resolveHost?: (hostname: string) => Promise<string[]>;
  sendPinnedPut?: (params: {
    ip: string;
    port: number;
    servername: string;
    path: string;
    headers: Record<string, string>;
    body: string;
  }) => Promise<{ statusCode: number; body: string }>;
  now?: Date;
}

async function defaultResolveHost(hostname: string): Promise<string[]> {
  const rows = await dns.lookup(hostname, { all: true, verbatim: true });
  return rows.map((r) => r.address);
}

function defaultSendPinnedPut(params: {
  ip: string;
  port: number;
  servername: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishOk = (value: { statusCode: number; body: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(value);
    };
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      reject(err);
    };

    const req = https.request(
      {
        host: params.ip,
        port: params.port,
        path: params.path,
        method: "PUT",
        servername: params.servername,
        headers: {
          ...params.headers,
          "Content-Type": "text/plain",
          "Content-Length": String(Buffer.byteLength(params.body, "utf8")),
        },
        timeout: 15_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > 16_384) {
            const allowed = Math.max(0, 16_384 - (total - chunk.length));
            if (allowed > 0) chunks.push(chunk.subarray(0, allowed));
            res.destroy();
            req.destroy();
            finishOk({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            });
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          finishOk({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.once("error", (err) => finishErr(err instanceof Error ? err : new Error(String(err))));
      },
    );
    const deadline = setTimeout(() => {
      const err = new Error("Timed out after 15s.");
      req.destroy(err);
      finishErr(err);
    }, 15_000);
    req.once("timeout", () => {
      const err = new Error("Timed out after 15s.");
      req.destroy(err);
      finishErr(err);
    });
    req.once("error", (err) => finishErr(err instanceof Error ? err : new Error(String(err))));
    req.end(params.body);
  });
}

function cleanEndpointHost(raw: string): { host: string; hostname: string; port: number } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const cleanHostname = parsed.hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  return { host: parsed.host, hostname: cleanHostname, port };
}

function trimSlashesLinear(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) === 47) start += 1;
  while (end > start && raw.charCodeAt(end - 1) === 47) end -= 1;
  return raw.slice(start, end);
}

export async function probeS3BackupDestination(
  config: S3BackupTargetConfig,
  deps: S3ProbeDeps = {},
): Promise<S3ProbeResult> {
  const endpointInfo = cleanEndpointHost(config.endpoint);
  if (!endpointInfo) {
    return { ok: false, error: "Invalid S3 endpoint. Use an HTTPS hostname like s3.us-east-1.amazonaws.com." };
  }
  const bucket = config.bucket.trim();
  const region = config.region.trim() || "auto";
  const accessKey = config.accessKey.trim();
  const secretKey = config.secretKey.trim();
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/i.test(bucket)) {
    return { ok: false, error: "Invalid bucket name." };
  }
  if (!/^[a-z0-9-]{1,64}$/i.test(region)) {
    return { ok: false, error: "Invalid S3 region." };
  }
  if (!accessKey || !secretKey || /[\s,/\r\n]/.test(accessKey) || accessKey.length > 128) {
    return { ok: false, error: "Access key and secret key are required and must be well-formed." };
  }
  const rawPrefix = trimSlashesLinear(config.prefix ?? "");
  if (rawPrefix) {
    const segments = rawPrefix.split("/");
    if (segments.some((seg) => !seg || seg === "." || seg === ".." || /[\r\n\0]/.test(seg))) {
      return { ok: false, error: "Invalid S3 prefix." };
    }
  }

  const targetHost = config.pathStyle ? endpointInfo.host : `${bucket}.${endpointInfo.host}`;
  const targetHostname = config.pathStyle ? endpointInfo.hostname : `${bucket}.${endpointInfo.hostname}`;

  if (reservedAddressReason(endpointInfo.hostname) !== null || reservedAddressReason(targetHostname) !== null) {
    return { ok: false, error: "Refused: S3 endpoint resolves to a private or reserved network address." };
  }

  const resolveHost = deps.resolveHost ?? defaultResolveHost;
  let ips: string[];
  try {
    ips = await resolveHost(targetHostname);
  } catch {
    return { ok: false, error: `Could not resolve ${targetHostname}. Check the endpoint.` };
  }
  if (ips.length === 0 || ips.some((ip) => reservedAddressReason(ip) !== null)) {
    return { ok: false, error: "Refused: S3 endpoint resolves to a private or reserved network address." };
  }

  const prefix = trimSlashesLinear(config.prefix ?? "");
  const key = prefix ? `${prefix}/.hivra-backup-probe` : ".hivra-backup-probe";
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  const requestPath = config.pathStyle ? `/${encodeURIComponent(bucket)}/${encodedKey}` : `/${encodedKey}`;
  const body = "Hivra backup write check.";
  const now = deps.now ?? new Date();
  const timestamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");

  const headers = signS3PutRequest({
    region,
    accessKey: config.accessKey.trim(),
    secretKey: config.secretKey.trim(),
    host: targetHost,
    path: requestPath,
    body,
    timestamp,
  });

  const sendPut = deps.sendPinnedPut ?? defaultSendPinnedPut;
  try {
    const res = await sendPut({
      ip: ips[0],
      port: endpointInfo.port,
      servername: targetHostname,
      path: requestPath,
      headers,
      body,
    });
    if (res.statusCode >= 200 && res.statusCode < 300) {
      return { ok: true, error: null, statusCode: res.statusCode };
    }
    const mapped = mapS3ErrorCode(res.statusCode, res.body);
    return { ok: false, error: mapped.message, statusCode: res.statusCode, errorCode: mapped.code };
  } catch {
    return { ok: false, error: `Could not reach ${targetHostname}. Check the endpoint and TLS certificate.` };
  }
}
