/** @jest-environment node */
import fs from "node:fs";
import path from "node:path";

describe("guarded-files *.env protection (P1-7)", () => {
  const guardedSrc = fs.readFileSync(
    path.resolve(__dirname, "../../../../provisioner/hivra-chat/guarded-files.cjs"),
    "utf8",
  );
  const reMatch = guardedSrc.match(/const SECRET_RE = (\/.+\/[a-z]*);/);

  it("blocks bankr.env, browser.env, .env, and .env.local while allowing environment.md", () => {
    expect(reMatch).not.toBeNull();
    const secretRe = eval(reMatch![1]) as RegExp;
    expect(secretRe.test("/home/bux/.hivra/bankr.env")).toBe(true);
    expect(secretRe.test("/home/bux/.hivra/browser.env")).toBe(true);
    expect(secretRe.test("/home/bux/project/.env")).toBe(true);
    expect(secretRe.test("/home/bux/project/.env.local")).toBe(true);
    expect(secretRe.test("/home/bux/project/custom.env.production")).toBe(true);
    expect(secretRe.test("/home/bux/project/environment.md")).toBe(false);
  });

  it("blocks gateway secret stores (.hivra/openbot-intelligence-key, signin-password, connect-grants.json)", () => {
    const guarded = require("../../../../provisioner/hivra-chat/guarded-files.cjs") as {
      protectedPath: (filename: string) => boolean;
    };
    expect(guarded.protectedPath("/home/bux/.hivra/openbot-intelligence-key")).toBe(true);
    expect(guarded.protectedPath("/home/bux/.hivra/.openbot-intelligence-key.tmp")).toBe(true);
    expect(guarded.protectedPath("/home/bux/.hivra/signin-password")).toBe(true);
    expect(guarded.protectedPath("/home/bux/.hivra/connect-grants.json")).toBe(true);
    expect(guarded.protectedPath("/home/bux/.hivra/.connect-grants.0123456789abcdef.tmp")).toBe(true);
    expect(guarded.protectedPath("/home/bux/.hivra/surface-watchdog-key")).toBe(true);
    expect(guarded.protectedPath("/home/bux/.hivra/agent-zero-login")).toBe(true);
    expect(guarded.protectedPath("/home/bux/.hivra/agent-zero-runtime-login.json")).toBe(true);
    expect(guarded.protectedPath("/home/bux/workspace/notes.md")).toBe(false);
  });
});

describe("hivra-chat Codex attachment partitioning (P1-16)", () => {
  it("passes only raster images to Codex -i and puts non-image files in the prompt preamble", () => {
    const srvSrc = fs.readFileSync(
      path.resolve(__dirname, "../../../../provisioner/hivra-chat/server.js"),
      "utf8",
    );
    expect(srvSrc).toContain("const CODEX_IMAGE_RE = /\\.(?:png|jpe?g|gif|webp)$/i;");
    expect(srvSrc).toContain("const codexImageAttachments = AGENT_KIND === \"codex\"");
    expect(srvSrc).toContain("const promptAttachments = AGENT_KIND === \"codex\"");
    expect(srvSrc).toContain("resolveChatSpawn(sendMsg, sessionId, codexImageAttachments, effort)");
  });
});
