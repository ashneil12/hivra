import { execFileSync } from "node:child_process";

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
  it("validates bucket, prefix, mountPoint, and SSRF-safe endpoint including trailing-dot localhost", () => {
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
    expect(() => validateS3Endpoint("http://localhost./")).toThrow();
    expect(() => validateS3Endpoint("https://sub.localhost/")).toThrow();
    expect(validateS3Endpoint("http://127.0.0.1:9000", true)).toBe("http://127.0.0.1:9000");
  });

  it("keeps credentials strictly in stdin, writes ephemeral 0600 config, uses flock+atomic install, and passes bash/python syntax checks", () => {
    const accessKeyFixture = "demo-key-id-001";
    const secretFixture = "demo-signing-val-001";

    expect(() =>
      buildS3BucketMountPayload({
        bucket: "hivra-datasets",
        mountPoint: "/mnt/bench",
        endpoint: "https://storage.example.com",
        credentials: { accessKeyId: "bad\0key", secretAccessKey: secretFixture },
      }),
    ).toThrow();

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
    expect(RCLONE_PIN.amd64Sha256).toBe("0e6fa18051e67fc600d803a2dcb10ddedb092247fc6eee61be97f64ec080a13c");
    expect(RCLONE_PIN.arm64Sha256).toBe("c6e9d4cf9c88b279f6ad80cd5675daebc068e404890fa7e191412c1bc7a4ac5f");
    expect(payload.script).not.toContain(accessKeyFixture);
    expect(payload.script).not.toContain(secretFixture);
    expect(payload.script).toContain("flock -w 60 9");
    expect(payload.script).toContain("mv -f");
    expect(payload.script).toContain("--connect-timeout 15 --max-time 120");

    const parsedStdin = JSON.parse(payload.stdin);
    expect(parsedStdin.accessKeyId).toBe(accessKeyFixture);
    expect(parsedStdin.secretAccessKey).toBe(secretFixture);

    const pyMatch = payload.script.match(/python3 -c "\$\(echo ([A-Za-z0-9+/=]+) \| base64 -d\)"/);
    expect(pyMatch).not.toBeNull();
    const decodedPy = Buffer.from(pyMatch![1], "base64").toString("utf8");
    expect(decodedPy).toContain("os.O_NOFOLLOW, 0o600");
    expect(decodedPy).toContain("shutil.rmtree(cfg_dir, ignore_errors=True)");
    expect(decodedPy).toContain("/proc/mounts");
    expect(decodedPy).toContain("--vfs-cache-max-size");
    expect(decodedPy).toContain("nosuid,nodev");
    expect(decodedPy).toContain("--read-only");
    expect(decodedPy).toContain("hivras3:hivra-datasets/bench/2026");

    execFileSync("bash", ["-n"], { input: payload.script, encoding: "utf8" });
    execFileSync("python3", ["-c", "import sys; compile(sys.stdin.read(), '<inline>', 'exec')"], {
      input: decodedPy,
      encoding: "utf8",
    });
  });

  it("omits --read-only when readOnly is false and builds stale-FUSE-aware unmount script", () => {
    const rw = buildS3BucketMountPayload({
      bucket: "hivra-scratch",
      mountPoint: "/mnt/scratch",
      endpoint: "https://storage.example.com",
      readOnly: false,
    });
    const pyMatch = rw.script.match(/python3 -c "\$\(echo ([A-Za-z0-9+/=]+) \| base64 -d\)"/);
    const decodedPy = Buffer.from(pyMatch![1], "base64").toString("utf8");
    expect(decodedPy).not.toContain("--read-only");

    const unmount = buildS3BucketUnmountScript("/mnt/scratch");
    expect(unmount).toContain("/proc/mounts");
    expect(unmount).toContain("fusermount3 -u");
    expect(unmount).toContain("unmount_failed");
    execFileSync("bash", ["-n"], { input: unmount, encoding: "utf8" });
  });

  it("parses mount/unmount receipts and rejects omitted readOnly or mid-line prefixes", () => {
    const mountReceipt = parseS3BucketMountReceipt(
      `${HIVRA_S3_MOUNT_RECEIPT_PREFIX}{"ok":true,"mountPoint":"/mnt/bench","bucket":"hivra-datasets","readOnly":true,"rcloneVersion":"1.68.2","installedOnDemand":true}\n`,
    );
    expect(mountReceipt?.readOnly).toBe(true);

    expect(
      parseS3BucketMountReceipt(
        `${HIVRA_S3_MOUNT_RECEIPT_PREFIX}{"ok":true,"mountPoint":"/mnt/bench","bucket":"hivra-datasets"}\n`,
      ),
    ).toBeNull();
    expect(
      parseS3BucketMountReceipt(
        `prefix noise ${HIVRA_S3_MOUNT_RECEIPT_PREFIX}{"ok":true,"mountPoint":"/mnt/bench","bucket":"hivra-datasets","readOnly":true}\n`,
      ),
    ).toBeNull();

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
