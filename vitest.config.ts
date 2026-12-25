import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
      "@convex": path.resolve(import.meta.dirname, "./convex"),
    },
  },
  test: {
    environment: "edge-runtime",
    // Fail-closed env sanitization + deterministic test defaults before
    // every test file (see test/setupTestEnv.ts).
    setupFiles: ["./test/setupTestEnv.ts"],
    server: { deps: { inline: ["convex-test"] } },
  },
});
