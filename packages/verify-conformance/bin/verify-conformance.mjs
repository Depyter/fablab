#!/usr/bin/env node
import { main } from "../src/cli.mjs";

try {
  process.exit(await main());
} catch (e) {
  console.error(`verify-conformance: ${e.stack ?? e}`);
  process.exit(2);
}
