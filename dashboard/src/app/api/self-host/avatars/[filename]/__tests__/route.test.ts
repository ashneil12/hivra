import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { auth } from "@clerk/nextjs/server";
import { saveLocalAvatar } from "@/lib/self-host/local-avatars";
import { GET } from "../route";

jest.mock("@clerk/nextjs/server", () => ({
  auth: jest.fn(),
}));

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d,
]);

describe("GET /api/self-host/avatars/[filename]", () => {
  const mockedAuth = auth as jest.MockedFunction<typeof auth>;
  const originalEnv = { ...process.env };
  let tempDir = "";

  beforeEach(() => {
    jest.clearAllMocks();
    tempDir = mkdtempSync(path.join(os.tmpdir(), "hivra-avatar-test-"));
    process.env = {
      ...originalEnv,
      HIVRA_AUTH_MODE: "local",
      HIVRA_LOCAL_AVATAR_DIR: tempDir,
    };
    mockedAuth.mockResolvedValue({ userId: "hivra-local-operator" } as Awaited<ReturnType<typeof auth>>);
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("returns 404 outside local auth mode", async () => {
    delete process.env.HIVRA_AUTH_MODE;
    delete process.env.NEXT_PUBLIC_HIVRA_AUTH_MODE;

    const response = await GET(new Request("http://127.0.0.1:3000/api/self-host/avatars/x"), {
      params: Promise.resolve({ filename: "00000000-0000-4000-8000-000000000001.png" }),
    });
    expect(response.status).toBe(404);
  });

  it("serves a saved local avatar with nosniff header and rejects traversal filenames", async () => {
    const fileName = "00000000-0000-4000-8000-000000000001.png";
    const url = await saveLocalAvatar({ fileName, buffer: PNG_BYTES });
    expect(url).toBe(`/api/self-host/avatars/${fileName}`);

    const okResponse = await GET(new Request(`http://127.0.0.1:3000${url}`), {
      params: Promise.resolve({ filename: fileName }),
    });
    expect(okResponse.status).toBe(200);
    expect(okResponse.headers.get("content-type")).toBe("image/png");
    expect(okResponse.headers.get("x-content-type-options")).toBe("nosniff");

    const badResponse = await GET(new Request("http://127.0.0.1:3000/api/self-host/avatars/..%2Fetc%2Fpasswd"), {
      params: Promise.resolve({ filename: "../etc/passwd" }),
    });
    expect(badResponse.status).toBe(404);
  });
});
