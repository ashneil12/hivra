import { listBoxSessions, readBoxSession } from "@/lib/hivra/agent-api";
import { WEBUI_HANDOFF_APPENDAGE } from "@/lib/services/sidecar-script";

describe("Wave 25b boxFetch redirect/timeout/JSON and sidecar WebUI hardening", () => {
  test("listBoxSessions and readBoxSession enforce redirect:error and handle null JSON safely", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const prev = globalThis.fetch;
    globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response("null", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    try {
      expect(await listBoxSessions("https://box.example.test", "tok")).toEqual([]);
      expect(await readBoxSession("https://box.example.test", "s1", "tok")).toEqual([]);
      expect(calls[0]?.init?.redirect).toBe("error");
      expect(calls[1]?.init?.redirect).toBe("error");
      expect(calls[0]?.init?.signal).toBeDefined();
    } finally {
      globalThis.fetch = prev;
    }
  });

  test("sidecar WebUI appendage rejects CRLF in next path and caps session/nonce Maps", () => {
    expect(WEBUI_HANDOFF_APPENDAGE).toContain("/[\\r\\n]/.test(p)");
    expect(WEBUI_HANDOFF_APPENDAGE).toContain("webuiSessions.size >= 512");
    expect(WEBUI_HANDOFF_APPENDAGE).toContain("usedWebuiNonces.size >= 2048");
  });
});
