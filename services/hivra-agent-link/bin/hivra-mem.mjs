#!/usr/bin/env node
import { runCli } from "../src/cli.mjs";

process.stdout.on("error", (err) => {
  if (err?.code === "EPIPE") {
    if (process.exitCode == null) process.exitCode = 0;
    return;
  }
  throw err;
});
process.stderr.on("error", (err) => {
  if (err?.code === "EPIPE") return;
  throw err;
});

runCli(process.argv.slice(2))
  .then((code) => {
    if (typeof code === "number" && code !== 0) {
      process.exitCode = code;
    }
  })
  .catch((err) => {
    process.stderr.write((err instanceof Error ? err.message : String(err)) + "\n");
    process.exitCode = 1;
  });
