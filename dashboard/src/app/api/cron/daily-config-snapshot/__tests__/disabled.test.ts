import { NextRequest } from "next/server";
import { recordCronHeartbeat } from "@/lib/cron-heartbeat";
import { supabaseAdmin } from "@/lib/supabase";
import { GET } from "../route";

jest.mock("@/lib/supabase", () => ({ supabaseAdmin: { from: jest.fn() } }));
jest.mock("@/lib/cron-heartbeat", () => ({ recordCronHeartbeat: jest.fn() }));

test("a scheduled disabled snapshot reports liveness without staging any files", async () => {
  const savedEnv = process.env;
  process.env = { ...savedEnv, CRON_SECRET: "fixture-secret", DAILY_CONFIG_SNAPSHOT_ENABLED: "false" };
  try {
    const request = new NextRequest("http://localhost/api/cron/daily-config-snapshot", {
      headers: { authorization: "Bearer fixture-secret" },
    });
    const response = await GET(request);
    expect((await response.json()).data.mode).toBe("disabled");
    expect(supabaseAdmin!.from).not.toHaveBeenCalled();
    expect(recordCronHeartbeat).toHaveBeenCalledWith("daily-config-snapshot", {
      ok: true, detail: "Disabled by configuration",
    });
  } finally {
    process.env = savedEnv;
  }
});
