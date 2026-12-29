import { bindings, defineConfig } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .env.example, .env.local, dist/server/.dev.vars. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

/**
 * Wrangler environments are selected through ctx.mode and the cf --mode flag.
 * @see https://developers.cloudflare.com/workers/wrangler/environments/
 */

// Assets: TanStack Start/Nitro writes client assets to .output/public at
// build time, and bindings.assets() below serves the Vite build output —
// so the old wrangler assets.directory needs no publicDir remapping.
//
// Limits note: `limits.cpuMs` is Workers Paid-plan only and fails deploy on
// Free accounts, so it is intentionally omitted here; add `limits: { cpuMs }`
// if this account stays exclusively on Workers Paid.

const SHARED_COMPATIBILITY_FLAGS = [
  "nodejs_compat",
  // Ensure same-zone fetch() calls route through Cloudflare's edge (WAF,
  // Access, Worker routes) instead of bypassing directly to origin.
  "global_fetch_strictly_public",
];

const SHARED_OBSERVABILITY = {
  enabled: true,
  headSamplingRate: 1,
  // Strip query strings from request URLs in Workers Logs/Traces so OAuth
  // callback codes/states and token params never land in log storage.
  redactQueryString: true,
  logs: {
    enabled: true,
    invocationLogs: true,
  },
};

export default defineConfig((ctx) => {
  switch (ctx.mode) {
    case "preview": {
      return {
        worker: {
          name: "fablab-preview",
          compatibilityDate: "2026-06-04",
          compatibilityFlags: SHARED_COMPATIBILITY_FLAGS,
          entrypoint: "@tanstack/react-start/server-entry",
          placement: { mode: "smart" },
          workersDev: true,
          previewUrls: true,
          observability: SHARED_OBSERVABILITY,
          env: {
            ASSETS: bindings.assets(),
            AUTH_RATE_LIMITER: bindings.rateLimit({
              namespace: "1002",
              simple: { limit: 30, period: 60 },
            }),
          },
        },
      };
    }
    default: {
      return {
        worker: {
          name: "fablab",
          compatibilityDate: "2026-06-04",
          compatibilityFlags: SHARED_COMPATIBILITY_FLAGS,
          entrypoint: "@tanstack/react-start/server-entry",
          placement: { mode: "smart" },
          workersDev: false,
          previewUrls: false,
          observability: SHARED_OBSERVABILITY,
          domains: ["fablab.harleyvan.com"],
          env: {
            ASSETS: bindings.assets(),
            AUTH_RATE_LIMITER: bindings.rateLimit({
              namespace: "1001",
              simple: { limit: 30, period: 60 },
            }),
          },
        },
      };
    }
  }
});
