// Vitest setup file: runs before every test file (see `setupFiles` in
// vitest.config.ts) so suites that never import ./helper still start from a
// fail-closed environment.
//
// This intentionally mirrors only the deterministic env defaults installed
// by ./helper.ts — it must not import ./helper (which pulls in
// convex-test/component registration and the setupUsers side effects).
// Importing ./helper later in a suite stays idempotent: its
// sanitize-then-install sequence re-applies the same defaults.
import { installDeterministicTestEnvDefaults } from "./testEnv";

// Strip developer-shell / CI provider keys, moderation bypasses, and
// deployment flags captured when ./testEnv was first imported, then install
// deterministic test defaults.
installDeterministicTestEnvDefaults();
