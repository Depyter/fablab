#!/usr/bin/env node
// Shim: the tool lives in the standalone internal repository
// Depyter/fablab-verify-conformance and is installed from the vendored
// package tarball (vendor/fablab-verify-conformance-0.1.1.tgz). FabLab-specific
// config lives in verify-conformance.config.mjs at the repo root. This path is
// kept so existing docs/scripts referencing tools/verify-conformance.mjs keep
// working.
import { main } from "@fablab/verify-conformance";

try {
  process.exit(await main());
} catch (e) {
  console.error(`verify-conformance: ${e.stack ?? e}`);
  process.exit(2);
}
