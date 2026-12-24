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
    files: ["**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/ban-ts-comment": "error",
    },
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
      // Rebuilt functions intentionally read deployment env vars directly via
      // process.env (including test-mode flags set by Vitest before module
      // import), so the typed env-object rule does not fit this project.
      "@convex-dev/no-process-env": "off",
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["*/_generated/server"],
              importNames: ["query", "mutation"],
              message:
                "Use authz wrappers from convex/lib/authz.ts for queries and mutations",
            },
          ],
        },
      ],
    },
  },
  {
    // Base authz wrappers are the one place allowed to construct raw
    // query/mutation builders directly.
    files: ["convex/lib/authz.ts"],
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
