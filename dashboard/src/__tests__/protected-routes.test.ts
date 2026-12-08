import { isProtectedApiPath, isProtectedPath } from "@/lib/protected-routes";

describe("isProtectedPath", () => {
  it("treats the homepage as public", () => {
    expect(isProtectedPath("/")).toBe(false);
  });

  it("treats dashboard pages as protected", () => {
    expect(isProtectedPath("/dashboard")).toBe(true);
    expect(isProtectedPath("/dashboard/instances/abc")).toBe(true);
  });

  it("treats protected instance, conversation, and upload-migration APIs as protected", () => {
    expect(isProtectedPath("/api/instances")).toBe(true);
    expect(isProtectedPath("/api/instances/abc/health")).toBe(true);
    expect(isProtectedPath("/api/conversations")).toBe(true);
    expect(isProtectedPath("/api/conversations/conv_1")).toBe(true);
    expect(isProtectedPath("/api/upload-migration")).toBe(true);
    expect(isProtectedApiPath("/api/instances")).toBe(true);
    expect(isProtectedApiPath("/api/conversations")).toBe(true);
    expect(isProtectedApiPath("/api/upload-migration")).toBe(true);
    expect(isProtectedApiPath("/dashboard")).toBe(false);
  });

  it("keeps public health and auth routes public", () => {
    expect(isProtectedPath("/api/health")).toBe(false);
    expect(isProtectedPath("/auth/signin")).toBe(false);
    expect(isProtectedPath("/auth/signup")).toBe(false);
  });
});
