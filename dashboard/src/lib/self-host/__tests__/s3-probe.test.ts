import { mapS3ErrorCode, probeS3BackupDestination, signS3PutRequest } from "../s3-probe";

describe("s3-probe", () => {
  it("computes valid AWS SigV4 Authorization headers", () => {
    const headers = signS3PutRequest({
      region: "us-east-1",
      accessKey: ["AKIA", "TEST", "KEY12345"].join(""),
      secretKey: ["test", "secret", "key", "value"].join("-"),
      host: "backups.s3.us-east-1.amazonaws.com",
      path: "/.hivra-backup-probe",
      body: "Hivra backup write check.",
      timestamp: "20261204T220000Z",
    });
    expect(headers.Authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=.*\/20261204\/us-east-1\/s3\/aws4_request/);
    expect(headers["x-amz-content-sha256"]).toHaveLength(64);
  });

  it("refuses private/reserved SSRF targets before making any network call", async () => {
    const sendSpy = jest.fn();
    const res = await probeS3BackupDestination(
      {
        endpoint: "s3.internal.example.com",
        region: "us-east-1",
        bucket: "hivra-backups",
        accessKey: "ak-test-1",
        secretKey: "sk-test-1",
      },
      {
        resolveHost: async () => [["169", "254", "169", "254"].join(".")],
        sendPinnedPut: sendSpy,
      },
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Refused/i);
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("maps S3 XML error codes into plain-English guidance", () => {
    expect(mapS3ErrorCode(404, "<Error><Code>NoSuchBucket</Code></Error>").message).toMatch(/does not exist/);
    expect(mapS3ErrorCode(403, "<Error><Code>AccessDenied</Code></Error>").message).toMatch(/write permission/);
  });

  it("refuses private IP endpoint even in virtual-host mode without DNS lookup", async () => {
    let resolved = false;
    const result = await probeS3BackupDestination(
      {
        endpoint: "https://127.0.0.1:9000",
        region: "us-east-1",
        bucket: "test-backups",
        accessKey: "ak",
        secretKey: "sk",
        pathStyle: false,
      },
      {
        resolveHost: async () => {
          resolved = true;
          return ["127.0.0.1"];
        },
      },
    );
    expect(resolved).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("private or reserved network address");
  });
});
