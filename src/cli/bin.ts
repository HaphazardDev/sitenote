#!/usr/bin/env node
import { runCli } from "./index.js";

runCli(process.argv.slice(2))
  .then((code) => {
    if (code !== 0) process.exit(code);
  })
  .catch((err) => {
    console.error("sitenote error:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
