import { bindings, defineConfig } from "cf/config";

/**
 * Wrangler environments are selected through ctx.mode and the cf --mode flag.
 * @see https://developers.cloudflare.com/workers/wrangler/environments/
 */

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

function createWorkerConfig({
  name,
  rateLimitNamespace,
  workersDev,
  previewUrls,
  domains,
}: {
  name: string;
  rateLimitNamespace: string;
  workersDev: boolean;
  previewUrls: boolean;
  domains?: string[];
}) {
  return {
    name,
    compatibilityDate: "2026-06-04",
    compatibilityFlags: SHARED_COMPATIBILITY_FLAGS,
    entrypoint: "@tanstack/react-start/server-entry",
    placement: { mode: "smart" as const },
    workersDev,
    previewUrls,
    observability: SHARED_OBSERVABILITY,
    ...(domains === undefined ? {} : { domains }),
    env: {
      ASSETS: bindings.assets(),
      AUTH_RATE_LIMITER: bindings.rateLimit({
        namespace: rateLimitNamespace,
        simple: { limit: 30, period: 60 },
      }),
    },
  };
}

export default defineConfig((ctx) => {
  switch (ctx.mode) {
    case "preview": {
      return {
        worker: createWorkerConfig({
          name: "fablab-preview",
          rateLimitNamespace: "1002",
          workersDev: true,
          previewUrls: true,
        }),
      };
    }
    default: {
      return {
        worker: createWorkerConfig({
          name: "fablab",
          rateLimitNamespace: "1001",
          workersDev: false,
          previewUrls: false,
          domains: ["fablab.harleyvan.com"],
        }),
      };
    }
  }
});
