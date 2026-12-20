import convexPlugin from "@convex-dev/eslint-plugin";
import { tanstackConfig } from "@tanstack/eslint-config";
import queryPlugin from "@tanstack/eslint-plugin-query";
import routerPlugin from "@tanstack/eslint-plugin-router";
import { defineConfig } from "eslint/config";

const tanstackJavascriptConfig = tanstackConfig.find(
  (config) => config.name === "tanstack/javascript",
);

export default defineConfig([
  {
    ignores: [
      ".cloudflare/**",
      ".output/**",
      ".vinxi/**",
      ".wrangler/**",
      "(private)old/**",
      "dist/**",
      "node_modules/**",
      "convex/_generated/**",
      "convex/**/_generated/**",
      "**/routeTree.gen.ts",
    ],
  },
  {
    files: ["**/*.{js,mjs,cjs,jsx,ts,tsx}"],
    languageOptions: {
      ...tanstackJavascriptConfig?.languageOptions,
      parserOptions: {
        ecmaFeatures: {
          jsx: true,
        },
      },
    },
    plugins: tanstackJavascriptConfig?.plugins,
  },
  ...routerPlugin.configs["flat/recommended"],
  ...queryPlugin.configs["flat/recommended"],
  ...convexPlugin.configs.recommended,
  {
    files: ["convex/**/*.{ts,tsx}"],
    plugins: {
      "@convex-dev": convexPlugin,
    },
    rules: {
      // Legacy convex/ predates these upgrade rules; keep them visible as
      // warnings. The replacement backend adopts explicit table ids and
      // the typed env API natively.
      "@convex-dev/explicit-table-ids": "warn",
      "@convex-dev/no-process-env": "warn",
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["*/_generated/server"],
              importNames: ["query", "mutation"],
              message: "Use helper.ts for queries and mutations",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["convex/helper.ts", "convex/lib/authz.ts"],
    rules: {
      "no-restricted-imports": "off",
    },
  },
  {
    // Vendor-generated Better Auth component schema — indexes mirror the
    // adapter's query patterns; do not prune here.
    files: ["convex/betterAuth/schema.ts"],
    plugins: {
      "@convex-dev": convexPlugin,
    },
    rules: {
      "@convex-dev/no-duplicate-indexes": "off",
    },
  },
]);
