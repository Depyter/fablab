import path from "node:path";
import { defineConfig } from "vitest/config";

const sharedResolve = {
  alias: {
    "@": path.resolve(import.meta.dirname, "./src"),
    "@convex": path.resolve(import.meta.dirname, "./convex"),
  },
};

export default defineConfig({
  resolve: sharedResolve,
  test: {
    coverage: {
      provider: "v8",
      include: ["shared/**/*.ts", "convex/**/*.ts", "src/**/*.{ts,tsx}"],
      exclude: [
        "**/*.test.{ts,tsx}",
        "convex/_generated/**",
        "convex/betterAuth/**",
        "src/components/ui/**",
        "src/routeTree.gen.ts",
      ],
    },
    projects: [
      {
        resolve: sharedResolve,
        test: {
          name: "shared",
          environment: "node",
          include: ["shared/**/*.test.ts"],
          setupFiles: ["./test/setupTestEnv.ts"],
          restoreMocks: true,
          clearMocks: true,
        },
      },
      {
        resolve: sharedResolve,
        test: {
          name: "frontend",
          environment: "node",
          include: ["src/**/*.test.{ts,tsx}"],
          setupFiles: ["./test/setupTestEnv.ts"],
          restoreMocks: true,
          clearMocks: true,
        },
      },
      {
        resolve: sharedResolve,
        test: {
          name: "convex",
          environment: "edge-runtime",
          include: ["test/**/*.test.ts"],
          setupFiles: ["./test/setupTestEnv.ts"],
          restoreMocks: true,
          clearMocks: true,
          server: { deps: { inline: ["convex-test"] } },
        },
      },
    ],
  },
});
