import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildUpdaterManifest, verifyVersionsMatch } from "./generate-updater-manifest.mjs";

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-desktop-manifest-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFile(filePath, contents) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents, "utf8");
}

test("verifyVersionsMatch accepts matching tauri.conf.json, Cargo.toml, and release tags", () => {
  withTempDir((dir) => {
    const tauriConf = path.join(dir, "tauri.conf.json");
    const cargoToml = path.join(dir, "Cargo.toml");
    writeFile(tauriConf, JSON.stringify({ version: "0.1.0" }));
    writeFile(cargoToml, '[package]\nname = "hivra-desktop"\nversion = "0.1.0"\n\n[dependencies]\nserde = "1"\n');

    assert.equal(verifyVersionsMatch({ tauriConfPath: tauriConf, cargoTomlPath: cargoToml }), "0.1.0");
    assert.equal(verifyVersionsMatch({ tauriConfPath: tauriConf, cargoTomlPath: cargoToml, tag: "desktop-v0.1.0" }), "0.1.0");
    assert.equal(verifyVersionsMatch({ tauriConfPath: tauriConf, cargoTomlPath: cargoToml, tag: "windows-v0.1.0" }), "0.1.0");
    assert.equal(verifyVersionsMatch({ tauriConfPath: tauriConf, cargoTomlPath: cargoToml, tag: "linux-v0.1.0" }), "0.1.0");
  });
});

test("verifyVersionsMatch fails closed on mismatched versions or invalid tags", () => {
  withTempDir((dir) => {
    const tauriConf = path.join(dir, "tauri.conf.json");
    const cargoToml = path.join(dir, "Cargo.toml");
    writeFile(tauriConf, JSON.stringify({ version: "0.2.0" }));
    writeFile(cargoToml, '[package]\nname = "hivra-desktop"\nversion = "0.1.0"\n');

    assert.throws(
      () => verifyVersionsMatch({ tauriConfPath: tauriConf, cargoTomlPath: cargoToml }),
      /Version mismatch/,
    );

    writeFile(cargoToml, '[package]\nname = "hivra-desktop"\nversion = "0.2.0"\n');
    assert.throws(
      () => verifyVersionsMatch({ tauriConfPath: tauriConf, cargoTomlPath: cargoToml, tag: "desktop-v0.1.0" }),
      /Tag "desktop-v0\.1\.0" expects version "0\.1\.0"/,
    );
    assert.throws(
      () => verifyVersionsMatch({ tauriConfPath: tauriConf, cargoTomlPath: cargoToml, tag: "v0.2.0" }),
      /must start with desktop-v, windows-v, or linux-v/,
    );
  });
});

test("buildUpdaterManifest builds a Windows NSIS manifest and fails closed when the signature is missing or empty", () => {
  withTempDir((dir) => {
    const installer = path.join(dir, "nsis", "Hivra_0.1.0_x64-setup.exe");
    writeFile(installer, "binary");

    assert.throws(
      () =>
        buildUpdaterManifest({
          platform: "windows",
          version: "0.1.0",
          tag: "windows-v0.1.0",
          repo: "hivra-cloud/hivra",
          bundleDir: dir,
        }),
      /Missing updater signature file/,
    );

    writeFile(`${installer}.sig`, "   \n");
    assert.throws(
      () =>
        buildUpdaterManifest({
          platform: "windows",
          version: "0.1.0",
          tag: "windows-v0.1.0",
          repo: "hivra-cloud/hivra",
          bundleDir: dir,
        }),
      /Updater signature file is empty/,
    );

    writeFile(`${installer}.sig`, "sig-windows-123\n");
    const manifest = buildUpdaterManifest({
      platform: "windows",
      version: "0.1.0",
      tag: "windows-v0.1.0",
      repo: "hivra-cloud/hivra",
      bundleDir: dir,
      notes: "Hivra for Windows 0.1.0",
      pubDate: "2026-11-30T16:00:00Z",
    });

    const expectedEntry = {
      signature: "sig-windows-123",
      url: "https://github.com/hivra-cloud/hivra/releases/download/windows-v0.1.0/Hivra_0.1.0_x64-setup.exe",
    };
    assert.deepEqual(manifest, {
      version: "0.1.0",
      notes: "Hivra for Windows 0.1.0",
      pub_date: "2026-11-30T16:00:00Z",
      platforms: {
        "windows-x86_64-nsis": expectedEntry,
        "windows-x86_64": expectedEntry,
      },
    });
  });
});

test("buildUpdaterManifest builds a Linux manifest for AppImage and includes deb only when signed", () => {
  withTempDir((dir) => {
    const appImage = path.join(dir, "appimage", "Hivra_0.1.0_amd64.AppImage");
    const deb = path.join(dir, "deb", "Hivra_0.1.0_amd64.deb");
    writeFile(appImage, "appimage");
    writeFile(`${appImage}.sig`, "sig-appimage\n");
    writeFile(deb, "deb");

    const appImageOnly = buildUpdaterManifest({
      platform: "linux",
      version: "0.1.0",
      tag: "linux-v0.1.0",
      repo: "hivra-cloud/hivra",
      bundleDir: dir,
      pubDate: "2026-11-30T16:00:00Z",
    });
    assert.deepEqual(Object.keys(appImageOnly.platforms).sort(), [
      "linux-x86_64",
      "linux-x86_64-appimage",
    ]);
    assert.equal(
      appImageOnly.platforms["linux-x86_64-appimage"].url,
      "https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.AppImage",
    );

    writeFile(`${deb}.sig`, "sig-deb\n");
    const withDeb = buildUpdaterManifest({
      platform: "linux",
      version: "0.1.0",
      tag: "linux-v0.1.0",
      repo: "hivra-cloud/hivra",
      bundleDir: dir,
      pubDate: "2026-11-30T16:00:00Z",
    });
    assert.deepEqual(Object.keys(withDeb.platforms).sort(), [
      "linux-x86_64",
      "linux-x86_64-appimage",
      "linux-x86_64-deb",
    ]);
    assert.deepEqual(withDeb.platforms["linux-x86_64-deb"], {
      signature: "sig-deb",
      url: "https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.deb",
    });
  });
});
