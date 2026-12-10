import fs from "node:fs";
import path from "node:path";

/**
 * Returns unique resolved and realpath variants of a workspace path (sorted
 * longest-first so canonical prefixes are replaced before shorter symlink paths).
 */
export function expandCwdVariants(cwd) {
  const raw = String(cwd || "").trim();
  const variants = new Set();
  if (raw) {
    const resolved = path.resolve(raw);
    variants.add(resolved);
    try {
      const real = fs.realpathSync(raw);
      variants.add(real);
      const tmpReal = fs.realpathSync("/tmp");
      if (tmpReal !== "/tmp" && real.startsWith(tmpReal + "/")) {
        variants.add("/tmp/" + real.slice(tmpReal.length + 1));
      }
    } catch {
      // Directory may not exist locally (e.g. unit fixtures or synthetic paths).
    }
  }
  return [...variants].filter(Boolean).sort((a, b) => b.length - a.length);
}

function escapeRegexLiteral(str) {
  return str.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
}

export function remapCwdText(text, sourcePaths, targetCwd) {
  const out = String(text || "");
  const dest = String(targetCwd || "");
  if (!out || !dest || !Array.isArray(sourcePaths) || sourcePaths.length === 0) return out;
  const trimmedStart = out.trimStart();
  const isJsonLike = trimmedStart.startsWith("{") || trimmedStart.startsWith("[");
  const jsonDest = JSON.stringify(dest).slice(1, -1);
  const effectiveDest = isJsonLike ? jsonDest : dest;

  const replacements = new Map();
  for (const rawSrc of sourcePaths) {
    const src = String(rawSrc || "");
    if (!src || src === dest) continue;
    const jsonSrc = JSON.stringify(src).slice(1, -1);
    if (jsonSrc !== src) {
      replacements.set(jsonSrc, jsonDest);
    }
    replacements.set(src, effectiveDest);
  }
  if (replacements.size === 0) return out;

  const keys = [...replacements.keys()].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(keys.map(escapeRegexLiteral).join("|"), "g");
  return out.replace(pattern, (match) => replacements.get(match) ?? match);
}
