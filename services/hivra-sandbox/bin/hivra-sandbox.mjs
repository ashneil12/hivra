#!/usr/bin/env node

import { runCli } from "../src/cli.mjs";

runCli(process.argv.slice(2)).then((code) => {
  if (typeof code === "number" && code !== 0) {
    process.exitCode = code;
  }
});
