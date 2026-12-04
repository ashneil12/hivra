#!/usr/bin/env node
/**
 * Release helper for Hivra for Windows and Linux (apps/desktop/HivraDesktop).
 *
 * Modes:
 *   check-version  Verify tauri.conf.json, Cargo.toml, and an optional git tag
 *                  all agree on the same semver release version.
 *   manifest       Build a Tauri v2 static updater latest.json manifest from
 *                  signed bundle artifacts (.sig files).
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const RELEASE_TAG_RE = /^(?:desktop|windows|linux)-v(.+)$/;

export function parsePackageVersionFromCargoToml(contents) {
  let inPackage = false;
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[")) {
      inPackage = line === "[package]";
      continue;
    }
    if (!inPackage || line.startsWith("#")) continue;
    const match = line.match(/^version\s*=\s*"([^"]+)"/);
    if (match) return match[1].trim();
  }
  throw new Error("Could not find [package] version in Cargo.toml");
}

export function verifyVersionsMatch({ tauriConfPath, cargoTomlPath, tag }) {
  const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, "utf8"));
  const tauriVersion = typeof tauriConf.version === "string" ? tauriConf.version.trim() : "";
  if (!SEMVER_RE.test(tauriVersion)) {
    throw new Error(`Invalid version in ${tauriConfPath}: "${tauriVersion}"`);
  }

  const cargoVersion = parsePackageVersionFromCargoToml(fs.readFileSync(cargoTomlPath, "utf8"));
  if (!SEMVER_RE.test(cargoVersion)) {
    throw new Error(`Invalid version in ${cargoTomlPath}: "${cargoVersion}"`);
  }

  if (tauriVersion !== cargoVersion) {
    throw new Error(
      `Version mismatch: tauri.conf.json has "${tauriVersion}" but Cargo.toml has "${cargoVersion}"`,
    );
  }

  if (tag) {
    const match = tag.trim().match(RELEASE_TAG_RE);
    if (!match) {
      throw new Error(`Release tag "${tag}" must start with desktop-v, windows-v, or linux-v`);
    }
    if (match[1] !== tauriVersion) {
      throw new Error(
        `Tag "${tag}" expects version "${match[1]}" but app config is "${tauriVersion}"`,
      );
    }
  }

  return tauriVersion;
}

function findSingleArtifact(directory, suffix) {
  if (!fs.existsSync(directory)) return null;
  const matches = fs
    .readdirSync(directory)
    .filter((entry) => entry.endsWith(suffix) && !entry.endsWith(".sig"))
    .sort();
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new Error(`Expected one *${suffix} file in ${directory}, found ${matches.length}: ${matches.join(", ")}`);
  }
  return path.join(directory, matches[0]);
}

function readRequiredSignature(artifactPath) {
  const sigPath = `${artifactPath}.sig`;
  if (!fs.existsSync(sigPath)) {
    throw new Error(`Missing updater signature file: ${sigPath}`);
  }
  const signature = fs.readFileSync(sigPath, "utf8").trim();
  if (!signature) {
    throw new Error(`Updater signature file is empty: ${sigPath}`);
  }
  return signature;
}

function readOptionalSignature(artifactPath) {
  const sigPath = `${artifactPath}.sig`;
  if (!fs.existsSync(sigPath)) return null;
  const signature = fs.readFileSync(sigPath, "utf8").trim();
  if (!signature) {
    throw new Error(`Updater signature file is empty: ${sigPath}`);
  }
  return signature;
}

function releaseAssetUrl(repo, tag, artifactPath) {
  const fileName = path.basename(artifactPath);
  return `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`;
}

export function buildUpdaterManifest({
  platform,
  version,
  tag,
  repo,
  bundleDir,
  notes,
  pubDate = new Date().toISOString(),
}) {
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid release version: "${version}"`);
  }
  if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    throw new Error(`Invalid GitHub repository: "${repo}"`);
  }
  if (!tag || /\s/.test(tag)) {
    throw new Error(`Invalid release tag: "${tag}"`);
  }

  const platforms = {};

  if (platform === "windows") {
    const nsisDir = path.join(bundleDir, "nsis");
    const installer = findSingleArtifact(nsisDir, "-setup.exe");
    if (!installer) {
      throw new Error(`No *-setup.exe installer found under ${nsisDir}`);
    }
    const entry = {
      signature: readRequiredSignature(installer),
      url: releaseAssetUrl(repo, tag, installer),
    };
    platforms["windows-x86_64-nsis"] = entry;
    platforms["windows-x86_64"] = entry;
  } else if (platform === "linux") {
    const appImageDir = path.join(bundleDir, "appimage");
    const appImage = findSingleArtifact(appImageDir, ".AppImage");
    if (!appImage) {
      throw new Error(`No *.AppImage bundle found under ${appImageDir}`);
    }
    const appImageEntry = {
      signature: readRequiredSignature(appImage),
      url: releaseAssetUrl(repo, tag, appImage),
    };
    platforms["linux-x86_64-appimage"] = appImageEntry;
    platforms["linux-x86_64"] = appImageEntry;

    const debDir = path.join(bundleDir, "deb");
    const deb = findSingleArtifact(debDir, ".deb");
    if (deb) {
      const debSignature = readOptionalSignature(deb);
      if (debSignature) {
        platforms["linux-x86_64-deb"] = {
          signature: debSignature,
          url: releaseAssetUrl(repo, tag, deb),
        };
      }
    }
  } else {
    throw new Error(`Unsupported platform "${platform}" (expected "windows" or "linux")`);
  }

  return {
    version,
    notes: notes ?? `Hivra ${version}`,
    pub_date: pubDate,
    platforms,
  };
}

function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected argument: ${token}`);
    }
    const key = token.slice(2);
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for --${key}`);
    }
    flags[key] = value;
    i += 1;
  }
  return flags;
}

function main(argv) {
  const [first, ...rest] = argv;
  if (first === "check-version") {
    const flags = parseFlags(rest);
    if (!flags["tauri-conf"] || !flags["cargo-toml"]) {
      throw new Error("check-version requires --tauri-conf <path> and --cargo-toml <path>");
    }
    const version = verifyVersionsMatch({
      tauriConfPath: flags["tauri-conf"],
      cargoTomlPath: flags["cargo-toml"],
      tag: flags.tag || undefined,
    });
    process.stdout.write(`${version}\n`);
    return;
  }

  const flagArgs = first === "manifest" ? rest : argv;
  const flags = parseFlags(flagArgs);
  for (const required of ["platform", "version", "tag", "repo", "bundle-dir", "out"]) {
    if (!flags[required]) {
      throw new Error(`manifest requires --${required}`);
    }
  }
  const manifest = buildUpdaterManifest({
    platform: flags.platform,
    version: flags.version,
    tag: flags.tag,
    repo: flags.repo,
    bundleDir: flags["bundle-dir"],
    notes: flags.notes,
    pubDate: flags["pub-date"] || new Date().toISOString(),
  });
  fs.mkdirSync(path.dirname(flags.out), { recursive: true });
  fs.writeFileSync(flags.out, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
