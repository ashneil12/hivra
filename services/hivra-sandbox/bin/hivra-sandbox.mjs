#!/usr/bin/env node

import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "../src/crypto/break-glass.mjs";
import { runCli } from "../src/cli.mjs";

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isExecutedDirectly()) {
  const ignoreEpipe = (err) => {
    if (err && err.code === "EPIPE") {
      if (process.exitCode == null) {
        process.exitCode = 0;
      }
      return;
    }
    throw err;
  };
  process.stdout.on("error", ignoreEpipe);
  process.stderr.on("error", ignoreEpipe);

  runCli(process.argv.slice(2))
    .then((code) => {
      if (typeof code === "number" && code !== 0) {
        process.exitCode = code;
      }
    })
    .catch((err) => {
      if (err && err.code === "EPIPE") {
        if (process.exitCode == null) {
          process.exitCode = 0;
        }
        return;
      }
      try {
        const message = redactSecrets(err instanceof Error ? err.message : String(err));
        process.stderr.write(`cli_error: ${message}\n`);
      } catch {
        // Ignore broken pipe on stderr.
      }
      process.exitCode = 1;
    });
}
