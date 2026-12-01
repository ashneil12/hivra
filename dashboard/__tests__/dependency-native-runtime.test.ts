import { spawnSync } from "node:child_process";
import path from "node:path";

// Use real ESM/native packages in an isolated Node process, not Jest mocks.
// These cover library compatibility; they do not claim browser-worker or live
// Next image-optimizer acceptance.
function runModule(source: string): void {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    cwd: path.resolve(__dirname, ".."),
    env: { PATH: process.env.PATH, NODE_ENV: "test" },
    encoding: "utf8",
    timeout: 20_000,
    maxBuffer: 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`Native dependency check failed: ${result.error?.message ?? result.stderr}`);
  }
  expect(result.stdout.trim()).toBe("PASS");
}

describe("upgraded native dependency compatibility", () => {
  it("decodes, resizes, and encodes an owned image using sharp and libvips", () => {
    runModule(`
      import assert from 'node:assert/strict';
      import sharp from 'sharp';
      const input = await sharp({ create: { width: 8, height: 8, channels: 3,
        background: { r: 20, g: 40, b: 60 } } }).png().toBuffer();
      const output = await sharp(input).resize(4, 4).webp().toBuffer();
      const metadata = await sharp(output).metadata();
      assert.equal(metadata.width, 4);
      assert.equal(metadata.height, 4);
      assert.equal(metadata.format, 'webp');
      console.log('PASS');
    `);
  });
});
