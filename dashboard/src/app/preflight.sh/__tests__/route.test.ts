/** @jest-environment node */
import { NextRequest } from "next/server";

import { GET } from "../route";

describe("GET /preflight.sh", () => {
  test("returns a read-only bash script with text/plain content type", async () => {
    const res = GET(new NextRequest("https://hivra.cloud/preflight.sh"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const body = await res.text();
    expect(body).toContain("#!/usr/bin/env bash");
    expect(body).toContain("https://hivra.cloud/preflight.sh");
    expect(body).toContain('"hasTmux"');
    expect(body).not.toMatch(/cat\s+\.env/i);
  });
});
