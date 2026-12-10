/** @jest-environment node */
const mockAuth = jest.fn();
const mockSshExec = jest.fn();
const mockGetGuestSshForInstance = jest.fn();

jest.mock("@clerk/nextjs/server", () => ({
  auth: () => mockAuth(),
}));

jest.mock("@/lib/hetzner/ssh", () => ({
  sshExec: (...args: unknown[]) => mockSshExec(...args),
}));

jest.mock("@/lib/services/profile-service", () => ({
  InstanceAccessError: class InstanceAccessError extends Error {},
  ProfileService: {
    getGuestSshForInstance: (...args: unknown[]) => mockGetGuestSshForInstance(...args),
  },
  sanitizeDockerName: (v: string) => v.replace(/[^a-zA-Z0-9_-]/g, ""),
}));

import { NextRequest } from "next/server";
import { POST } from "../route";

describe("POST /api/instances/[id]/workspaces/upload", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuth.mockResolvedValue({ userId: "user_1" });
    mockGetGuestSshForInstance.mockResolvedValue({
      ip: "198.51.100.5",
      guestTarget: { host: "fixturenode1" },
    });
  });

  it("streams >128KB payload over stdin without -u root and enforces realpath + O_NOFOLLOW", async () => {
    mockSshExec.mockResolvedValue({ ok: true, stdout: "", stderr: "" });
    const bigPayload = Buffer.alloc(200 * 1024, 0x41);
    const form = new FormData();
    form.set("path", "/workspace/docs");
    form.append("files", new File([bigPayload], "large.bin", { type: "application/octet-stream" }));

    const req = new NextRequest("https://example.test/api/instances/inst-1/workspaces/upload", {
      method: "POST",
      body: form,
    });
    const res = await POST(req, { params: Promise.resolve({ id: "inst-1" }) });
    expect(res.status).toBe(200);
    expect(mockSshExec).toHaveBeenCalledTimes(1);

    const [, command, opts] = mockSshExec.mock.calls[0] as [string, string, { stdin?: Buffer }];
    expect(command.length).toBeLessThan(4096);
    expect(command).not.toContain("-u root");
    expect(command).toContain("-u 1024:1024");
    expect(command).toContain("O_NOFOLLOW");
    expect(command).toContain("os.path.realpath");
    expect(Buffer.isBuffer(opts.stdin)).toBe(true);
    expect(opts.stdin?.length).toBe(200 * 1024);
  });

  it("maps O_NOFOLLOW symlink rejection (exit 22) to HTTP 400", async () => {
    mockSshExec.mockResolvedValue({ ok: false, stdout: "", stderr: "HIVRA_UPLOAD_SYMLINK_REFUSED\n" });
    const form = new FormData();
    form.set("path", "/workspace");
    form.append("files", new File(["hi"], "link.txt", { type: "text/plain" }));

    const req = new NextRequest("https://example.test/api/instances/inst-1/workspaces/upload", {
      method: "POST",
      body: form,
    });
    const res = await POST(req, { params: Promise.resolve({ id: "inst-1" }) });
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toMatch(/symbolic link/i);
  });
  it("uploads multiple files in a single batched SSH session instead of N sequential connections", async () => {
    mockSshExec.mockResolvedValue({ ok: true, stdout: "", stderr: "" });
    const formData = new FormData();
    formData.set("path", "/workspace/docs");
    formData.append("files", new File(["hello"], "a.txt", { type: "text/plain" }));
    formData.append("files", new File(["world!"], "b.txt", { type: "text/plain" }));
    const req = new NextRequest("http://localhost/api/instances/inst_1/workspaces/upload", {
      method: "POST",
      body: formData,
    });
    const res = await POST(req, { params: Promise.resolve({ id: "inst_1" }) });
    expect(res.status).toBe(200);
    expect(mockSshExec).toHaveBeenCalledTimes(1);
    const body = await res.json();
    expect(body.data.uploaded).toHaveLength(2);
  });

  it("returns 400 instead of 500 when request body is not multipart form-data", async () => {
    const req = new NextRequest("http://localhost/api/instances/inst-1/workspaces/upload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/workspace" }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: "inst-1" }) });
    expect(res.status).toBe(400);
  });
});
