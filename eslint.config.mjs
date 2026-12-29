import convexPlugin from "@convex-dev/eslint-plugin";
import queryPlugin from "@tanstack/eslint-plugin-query";
import routerPlugin from "@tanstack/eslint-plugin-router";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

const PROD_TS_FILES = [
  "convex/**/*.{ts,tsx}",
  "shared/**/*.{ts,tsx}",
  "src/**/*.{ts,tsx}",
];

export default defineConfig([
  {
    ignores: [
      ".cloudflare/**",
      ".output/**",
      ".vinxi/**",
      ".wrangler/**",
      "(private)old/**",
      "biome-plugins/**",
      "dist/**",
      "node_modules/**",
      "convex/_generated/**",
      "convex/**/_generated/**",
      "**/routeTree.gen.ts",
      // Tests and root/script tooling are linted by Biome (with test-domain
      // and floating-promise rules). Keeping ESLint focused on production code
      // lets us run full tsc-backed strictTypeChecked + Convex/TanStack rules.
      "test/**",
      "**/*.test.ts",
      "**/*.test.tsx",
      "scripts/**",
      "*.config.*",
      "eslint.config.mjs",
    ],
  },
  {
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
  },
  ...tseslint.configs.strictTypeChecked.map((config) => ({
    ...config,
    files: PROD_TS_FILES,
  })),
  {
    files: PROD_TS_FILES,
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
        ecmaFeatures: {
          jsx: true,
        },
      },
    },
    rules: {
      "@typescript-eslint/consistent-type-assertions": [
        "error",
        { assertionStyle: "as" },
      ],
      "@typescript-eslint/consistent-type-exports": "error",
      "@typescript-eslint/no-confusing-void-expression": [
        "error",
        { ignoreArrowShorthand: true },
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      "@typescript-eslint/only-throw-error": [
        "error",
        {
          allow: [
            {
              from: "package",
              package: "@tanstack/router-core",
              name: ["Redirect", "NotFoundError"],
            },
            {
              from: "package",
              package: "@tanstack/react-router",
              name: ["Redirect", "NotFoundError"],
            },
          ],
        },
      ],
      "@typescript-eslint/restrict-template-expressions": [
        "error",
        {
          allowNumber: true,
          allowBoolean: true,
        },
      ],
      "@typescript-eslint/switch-exhaustiveness-check": "error",
    },
  },
  {
    // Pure kernel purity enforcement: shared/tsconfig.json includes DOM lib
    // solely for TextEncoder, TextDecoder, and URL. Ban all browser/runtime
    // globals and wall-clock/RNG properties so shared/ stays deterministic.
    files: ["shared/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-globals": [
        "error",
        {
          name: "window",
          message:
            "Pure shared kernel modules must not access browser globals.",
        },
        {
          name: "document",
          message: "Pure shared kernel modules must not access DOM globals.",
        },
        {
          name: "self",
          message:
            "Pure shared kernel modules must not access worker/window globals.",
        },
        {
          name: "globalThis",
          message:
            "Pure shared kernel modules must not read ambient runtime globals.",
        },
        {
          name: "fetch",
          message: "Pure shared kernel modules must not perform network I/O.",
        },
        {
          name: "localStorage",
          message:
            "Pure shared kernel modules must not access browser storage.",
        },
        {
          name: "sessionStorage",
          message:
            "Pure shared kernel modules must not access browser storage.",
        },
        {
          name: "navigator",
          message:
            "Pure shared kernel modules must not access browser globals.",
        },
        {
          name: "location",
          message:
            "Pure shared kernel modules must not access browser globals.",
        },
        {
          name: "history",
          message:
            "Pure shared kernel modules must not access browser globals.",
        },
        {
          name: "setTimeout",
          message: "Pure shared kernel modules must not schedule timers.",
        },
        {
          name: "setInterval",
          message: "Pure shared kernel modules must not schedule timers.",
        },
        {
          name: "clearTimeout",
          message: "Pure shared kernel modules must not schedule timers.",
        },
        {
          name: "clearInterval",
          message: "Pure shared kernel modules must not schedule timers.",
        },
        {
          name: "requestAnimationFrame",
          message:
            "Pure shared kernel modules must not schedule browser frames.",
        },
        {
          name: "performance",
          message: "Pure shared kernel modules must not read ambient clocks.",
        },
        {
          name: "crypto",
          message:
            "Pure shared kernel modules must not read ambient RNG/crypto.",
        },
        {
          name: "XMLHttpRequest",
          message: "Pure shared kernel modules must not perform network I/O.",
        },
        {
          name: "WebSocket",
          message: "Pure shared kernel modules must not perform network I/O.",
        },
        {
          name: "Worker",
          message: "Pure shared kernel modules must not spawn workers.",
        },
      ],
      "no-restricted-properties": [
        "error",
        {
          object: "Date",
          property: "now",
          message:
            "Pure shared kernel modules must not call Date.now(); accept `now` as an explicit parameter.",
        },
        {
          object: "Math",
          property: "random",
          message:
            "Pure shared kernel modules must not call Math.random(); inject randomness or derive deterministically.",
        },
      ],
    },
  },
  ...routerPlugin.configs["flat/recommended"].map((config) => ({
    ...config,
    files: ["src/**/*.{ts,tsx}"],
  })),
  ...queryPlugin.configs["flat/recommended"].map((config) => ({
    ...config,
    files: ["src/**/*.{ts,tsx}"],
  })),
  {
    files: ["src/**/*.{ts,tsx}"],
    rules: {
      "@tanstack/router/create-route-property-order": "error",
      "@tanstack/router/route-param-names": "error",
      "@tanstack/router/no-unselected-router-state": "error",
      "@tanstack/router/prefer-structural-sharing": "error",
      "@tanstack/query/exhaustive-deps": "error",
      "@tanstack/query/stable-query-client": "error",
      "@tanstack/query/no-rest-destructuring": "error",
      "@tanstack/query/no-unstable-deps": "error",
      "@tanstack/query/infinite-query-property-order": "error",
      "@tanstack/query/no-void-query-fn": "error",
      "@tanstack/query/mutation-property-order": "error",
      "@tanstack/query/prefer-query-options": "error",
    },
  },
  {
    files: ["convex/**/*.{ts,tsx}"],
    plugins: {
      "@convex-dev": convexPlugin,
    },
    rules: {
      "@convex-dev/explicit-table-ids": "error",
      "@convex-dev/import-wrong-runtime": "error",
      "@convex-dev/no-collect-in-query": "error",
      "@convex-dev/no-duplicate-indexes": "error",
      "@convex-dev/no-filter-in-query": "error",
      "@convex-dev/no-old-registered-function-syntax": "error",
      "@convex-dev/no-process-env": "error",
      "@convex-dev/no-schema-import-cycle": "error",
      "@convex-dev/no-time-or-random-in-queries": "error",
      "@convex-dev/no-top-of-hour-crons": "error",
      "@convex-dev/require-access-control": "error",
      "@convex-dev/require-args-validator": "error",
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/_generated/server", "*/_generated/server"],
              importNames: ["query", "mutation", "action"],
              message:
                "Use authz wrappers from convex/lib/authz.ts for queries, mutations, and actions",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "VariableDeclarator[id.type='ObjectPattern'][init.name='ctx'] > ObjectPattern > Property[key.name='storage']",
          message:
            "Direct ctx.storage access is forbidden outside convex/filesGateway/service/**; route through convex/filesGateway/service.ts.",
        },
      ],
    },
  },
  {
    // Base authz wrappers are the one place allowed to construct raw
    // query/mutation/action builders directly.
    files: ["convex/lib/authz.ts"],
    rules: {
      "no-restricted-imports": "off",
    },
  },
  {
    // Storage access is allowed only inside filesGateway/service/** and the
    // dev-only dummyData seeder.
    files: [
      "convex/filesGateway/service/**/*.{ts,tsx}",
      "convex/admin/dummyData.ts",
    ],
    rules: {
      "no-restricted-syntax": "off",
    },
  },
  {
    // Environment access is centralized in convex/lib/config.ts typed call-time
    // accessors; all other convex modules must call those helpers instead.
    files: ["convex/lib/config.ts"],
    rules: {
      "@convex-dev/no-process-env": "off",
    },
  },
  {
    // Dev-only dummy seeder (gated by VITE_ENV=development, non-prod
    // deployment, ENABLE_DUMMY_SEEDER=true, and owner/platform-admin caller).
    files: ["convex/admin/dummyData.ts"],
    rules: {
      "@convex-dev/no-collect-in-query": "off",
    },
  },
  {
    // Vendor-generated Better Auth component schema — indexes mirror the
    // adapter's query patterns; do not prune here.
    files: ["convex/betterAuth/schema.ts"],
    rules: {
      "@convex-dev/no-duplicate-indexes": "off",
    },
  },
  {
    // Stock shadcn/ui primitives (docs/shadcn.md) — regenerated via CLI rather
    // than hand-edited.
    files: ["src/components/ui/**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-confusing-void-expression": "off",
      "@typescript-eslint/no-deprecated": "off",
      "@typescript-eslint/no-misused-promises": "off",
      "@typescript-eslint/no-unnecessary-condition": "off",
      "@typescript-eslint/no-unnecessary-type-assertion": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/restrict-template-expressions": "off",
    },
  },
]);
