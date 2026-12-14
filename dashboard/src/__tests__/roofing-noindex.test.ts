import fs from "fs";
import path from "path";
import type { Header, Redirect, Rewrite } from "next/dist/lib/load-custom-routes";

import { getSiteUrls, SITE_URL } from "@/lib/seo-urls";
import nextConfig from "../../next.config";

jest.mock("next/headers", () => ({
  headers: jest.fn(async () => new Headers({ host: "hivra.cloud" })),
}));

describe("retired /roofing outreach page is removed", () => {
  it("does not ship dashboard/public/roofing.html or any roofing static file", () => {
    const publicDir = path.join(__dirname, "..", "..", "public");
    const filePath = path.join(publicDir, "roofing.html");
    expect(fs.existsSync(filePath)).toBe(false);
    const roofingFiles = fs.readdirSync(publicDir).filter(name => /roofing/i.test(name));
    expect(roofingFiles).toEqual([]);
  });

  it("has no /roofing rewrite or redirect rules in next.config.ts", async () => {
    const config = ((await nextConfig.rewrites?.()) ?? []) as
      | Rewrite[]
      | { beforeFiles?: Rewrite[]; afterFiles?: Rewrite[]; fallback?: Rewrite[] };
    const rewrites: Rewrite[] = Array.isArray(config)
      ? config
      : [...(config.beforeFiles ?? []), ...(config.afterFiles ?? []), ...(config.fallback ?? [])];
    expect(rewrites.filter(entry => /roofing/i.test(entry.source))).toEqual([]);
    expect(rewrites.filter(entry => /roofing/i.test(entry.destination))).toEqual([]);

    const redirects = ((await nextConfig.redirects?.()) ?? []) as Redirect[];
    expect(redirects.filter(entry => /roofing/i.test(entry.source) || /roofing/i.test(entry.destination))).toEqual([]);
  });

  it("has no /roofing header rules in next.config.ts", async () => {
    const headers = ((await nextConfig.headers?.()) ?? []) as Header[];
    expect(headers.filter(entry => /roofing/i.test(entry.source))).toEqual([]);
    expect(headers.some(entry => entry.source === "/roofing" || entry.source === "/roofing.html")).toBe(false);
  });

  it("keeps /roofing out of the sitemap and robots.txt", async () => {
    expect(getSiteUrls().map(entry => entry.url).filter(url => /roofing/i.test(url))).toEqual([]);
    expect(SITE_URL).toBe("https://hivra.cloud");

    const robots = (await import("@/app/robots")).default;
    const { rules } = await robots();
    const disallow = ([] as string[]).concat(
      ...(Array.isArray(rules) ? rules : [rules]).map(rule => rule.disallow ?? []),
    );
    expect(disallow.filter(entry => /roofing/i.test(entry))).toEqual([]);
  });
});
