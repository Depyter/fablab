#!/usr/bin/env node
// Shim: the tool itself lives in packages/verify-conformance/ (packaged for
// reuse in other projects); FabLab-specific config lives in
// verify-conformance.config.mjs at the repo root. This path is kept so
// existing docs/scripts referencing tools/verify-conformance.mjs keep working.
import { main } from "../packages/verify-conformance/src/cli.mjs";

try {
  process.exit(await main());
} catch (e) {
  console.error(`verify-conformance: ${e.stack ?? e}`);
  process.exit(2);
}
