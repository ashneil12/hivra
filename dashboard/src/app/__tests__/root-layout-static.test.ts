import fs from "node:fs";
import path from "node:path";

describe("RootLayout static-generation safety", () => {
  const layoutSource = fs.readFileSync(path.join(__dirname, "..", "layout.tsx"), "utf8");

  it("does not read cookies() or headers() so public routes can stay statically generated", () => {
    expect(layoutSource).not.toMatch(/from\s+["']next\/headers["']/);
    expect(layoutSource).not.toMatch(/\bcookies\s*\(/);
    expect(layoutSource).not.toMatch(/\bheaders\s*\(/);
  });

  it("does not import the full i18n dictionary into the root layout", () => {
    expect(layoutSource).not.toMatch(/from\s+["']@\/lib\/i18n["']/);
  });

  it("does not preconnect to the retired clerk.hermesos.cloud domain", () => {
    expect(layoutSource).not.toContain("clerk.hermesos.cloud");
  });
});
