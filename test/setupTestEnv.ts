// Vitest setup file: runs before every test file (see `setupFiles` in
// vitest.config.ts) so suites that never import ./helper still start from a
// fail-closed environment.
//
// This intentionally mirrors only the deterministic env defaults installed
// by ./helper.ts — it must not import ./helper (which pulls in
// convex-test/component registration and the setupUsers side effects).
// Importing ./helper later in a suite stays idempotent: its
// sanitize-then-install sequence re-applies the same defaults.
import { sanitizeInheritedTestEnvironment } from "./testEnv";

// Strip developer-shell / CI provider keys, moderation bypasses, and
// deployment flags captured when ./testEnv was first imported. Values here
// are then explicit test defaults, never inherited secrets.
sanitizeInheritedTestEnvironment();

process.env.RESEND_TEST_MODE = "true";
process.env.RESEND_API_KEY = "test-api-key";
if (!process.env.BETTER_AUTH_SECRET) {
  process.env.BETTER_AUTH_SECRET = "test-secret-0123456789abcdefghijklmnop";
}
process.env.DISABLE_SCHEDULED_EMAILS = "true";
