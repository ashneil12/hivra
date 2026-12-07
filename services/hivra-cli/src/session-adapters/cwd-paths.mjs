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

export function remapCwdText(text, sourcePaths, targetCwd) {
  let out = String(text || "");
  const dest = String(targetCwd || "");
  for (const src of sourcePaths) {
    if (src && src !== dest) {
      out = out.split(src).join(dest);
    }
  }
  return out;
}
