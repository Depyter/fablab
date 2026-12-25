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

export default defineConfig((ctx) => {
  switch (ctx.mode) {
    case "preview": {
      return {
        worker: {
          name: "fablab-preview",
          compatibilityDate: "2026-06-04",
          compatibilityFlags: ["nodejs_compat"],
          entrypoint: "@tanstack/react-start/server-entry",
          workersDev: true,
          previewUrls: true,
          observability: {
            enabled: true,
            headSamplingRate: 1,
            logs: {
              enabled: true,
              invocationLogs: true,
            },
          },
          env: {
            ASSETS: bindings.assets(),
          },
        },
      };
    }
    default: {
      return {
        worker: {
          name: "fablab",
          compatibilityDate: "2026-06-04",
          compatibilityFlags: ["nodejs_compat"],
          entrypoint: "@tanstack/react-start/server-entry",
          workersDev: false,
          previewUrls: false,
          observability: {
            enabled: true,
            headSamplingRate: 1,
            logs: {
              enabled: true,
              invocationLogs: true,
            },
          },
          domains: ["fablab.harleyvan.com"],
          env: {
            ASSETS: bindings.assets(),
          },
        },
      };
    }
  }
});
