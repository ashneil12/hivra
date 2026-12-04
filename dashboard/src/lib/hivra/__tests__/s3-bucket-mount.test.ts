import {
  buildS3BucketMountPayload,
  buildS3BucketUnmountScript,
  HIVRA_S3_MOUNT_RECEIPT_PREFIX,
  HIVRA_S3_UNMOUNT_RECEIPT_PREFIX,
  parseS3BucketMountReceipt,
  parseS3BucketUnmountReceipt,
  RCLONE_PIN,
  validateS3BucketName,
  validateS3Endpoint,
  validateS3MountPoint,
  validateS3Prefix,
} from "../s3-bucket-mount";

describe("s3-bucket-mount", () => {
  it("validates bucket, prefix, mountPoint, and SSRF-safe endpoint", () => {
    expect(validateS3BucketName("my-data-bucket.1")).toBe("my-data-bucket.1");
    expect(() => validateS3BucketName("UPPER")).toThrow();
    expect(() => validateS3BucketName("bad..bucket")).toThrow();

    expect(validateS3Prefix("/datasets/v1/")).toBe("datasets/v1");
    expect(validateS3Prefix("")).toBe("");
    expect(() => validateS3Prefix("../secret")).toThrow();

    expect(validateS3MountPoint("/mnt/datasets")).toBe("/mnt/datasets");
    expect(() => validateS3MountPoint("/etc/datasets")).toThrow();
    expect(() => validateS3MountPoint("/mnt/../etc")).toThrow();

    expect(validateS3Endpoint("https://r2.example.com")).toBe("https://r2.example.com");
    expect(() => validateS3Endpoint("http://169.254.169.254")).toThrow();
    expect(() => validateS3Endpoint("http://127.0.0.1:9000")).toThrow();
    expect(validateS3Endpoint("http://127.0.0.1:9000", true)).toBe("http://127.0.0.1:9000");
  });

  it("keeps credentials strictly in stdin (never in script), verifies pinned rclone SHA-256, and defaults read-only", () => {
    const accessKeyFixture = "AKIA_TEST_FIXTURE_KEY_001";
    const secretFixture = "SECRET_TEST_FIXTURE_VALUE_XYZ987";

    const payload = buildS3BucketMountPayload({
      bucket: "hivra-datasets",
      prefix: "bench/2026",
      mountPoint: "/mnt/bench",
      endpoint: "https://storage.example.com",
      region: "auto",
      credentials: {
        accessKeyId: accessKeyFixture,
        secretAccessKey: secretFixture,
      },
    });

    expect(payload.mountPoint).toBe("/mnt/bench");
    expect(payload.rclonePin.version).toBe(RCLONE_PIN.version);
    expect(payload.script).not.toContain(accessKeyFixture);
    expect(payload.script).not.toContain(secretFixture);
    expect(payload.script).toContain(RCLONE_PIN.amd64Sha256);
    expect(payload.script).toContain("sha256sum -c -");

    const parsedStdin = JSON.parse(payload.stdin);
    expect(parsedStdin.accessKeyId).toBe(accessKeyFixture);
    expect(parsedStdin.secretAccessKey).toBe(secretFixture);

    const pyMatch = payload.script.match(/echo '([A-Za-z0-9+/=]+)' \| base64 -d/);
    expect(pyMatch).not.toBeNull();
    const decodedPy = Buffer.from(pyMatch![1], "base64").toString("utf8");
    expect(decodedPy).toContain("RCLONE_CONFIG_HIVRAS3_SECRET_ACCESS_KEY");
    expect(decodedPy).toContain("nosuid,nodev");
    expect(decodedPy).toContain("--read-only");
    expect(decodedPy).toContain("hivras3:hivra-datasets/bench/2026");
  });

  it("omits --read-only when readOnly is false and builds unmount script", () => {
    const rw = buildS3BucketMountPayload({
      bucket: "hivra-scratch",
      mountPoint: "/mnt/scratch",
      endpoint: "https://storage.example.com",
      readOnly: false,
    });
    const pyMatch = rw.script.match(/echo '([A-Za-z0-9+/=]+)' \| base64 -d/);
    const decodedPy = Buffer.from(pyMatch![1], "base64").toString("utf8");
    expect(decodedPy).not.toContain("--read-only");

    const unmount = buildS3BucketUnmountScript("/mnt/scratch");
    expect(unmount).toContain("fusermount3 -u");
    expect(unmount).toContain("/mnt/scratch");
  });

  it("parses mount and unmount receipts", () => {
    const mountReceipt = parseS3BucketMountReceipt(
      `${HIVRA_S3_MOUNT_RECEIPT_PREFIX}{"ok":true,"mountPoint":"/mnt/bench","bucket":"hivra-datasets","readOnly":true,"rcloneVersion":"1.68.2","installedOnDemand":true}\n`,
    );
    expect(mountReceipt).toEqual({
      ok: true,
      mountPoint: "/mnt/bench",
      bucket: "hivra-datasets",
      readOnly: true,
      rcloneVersion: "1.68.2",
      installedOnDemand: true,
    });

    const unmountReceipt = parseS3BucketUnmountReceipt(
      `${HIVRA_S3_UNMOUNT_RECEIPT_PREFIX}{"ok":true,"mountPoint":"/mnt/bench","wasMounted":true}\n`,
    );
    expect(unmountReceipt).toEqual({
      ok: true,
      mountPoint: "/mnt/bench",
      wasMounted: true,
    });
  });
});
