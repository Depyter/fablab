import { createSerializationAdapter } from "@tanstack/react-router";
import {
  createCsrfMiddleware,
  createMiddleware,
  createStart,
} from "@tanstack/react-start";
import { setResponseHeader } from "@tanstack/react-start/server";
import { ConvexError, type Value } from "convex/values";
import {
  deserializeConvexErrorPayload,
  deserializeSafeErrorPayload,
  formatSerializedErrorMessage,
  serializeConvexErrorPayload,
} from "@/components/admin/shared/errors";
import {
  buildContentSecurityPolicy,
  buildSecurityHeaders,
  generateCspNonce,
  isHttpsRequestUrl,
  shouldApplyDocumentCsp,
} from "@/lib/security-headers";

// Preserve ConvexError payloads and optional Convex Request IDs across SSR
// hydration while defending against invalid values or malformed client input.
const convexErrorAdapter = createSerializationAdapter<
  ConvexError<Value>,
  string
>({
  key: "fablab/convex-error",
  test: (value): value is ConvexError<Value> => value instanceof ConvexError,
  toSerializable: (err) => serializeConvexErrorPayload(err),
  fromSerializable: (raw) => deserializeConvexErrorPayload(raw),
});

// Sanitize non-Convex Error messages before TanStack Start embeds them into
// SSR dehydration `<script>` tags or server-function error responses so raw
// network/host/internal errors never leak in production HTML.
const safeErrorAdapter = createSerializationAdapter<Error, string>({
  key: "fablab/safe-error",
  test: (value): value is Error =>
    value instanceof Error && !(value instanceof ConvexError),
  toSerializable: (err) =>
    formatSerializedErrorMessage(err, import.meta.env.DEV),
  fromSerializable: (raw) => deserializeSafeErrorPayload(raw),
});

// Required whenever src/start.ts is present: TanStack Start only installs its
// default CSRF protection automatically when no custom startInstance exists.
// Scoped to serverFn so Better Auth's own OAuth/CSRF checks handle /api/auth/*.
const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

const securityHeadersMiddleware = createMiddleware().server(
  ({ next, request, handlerType }) => {
    const isHttps = isHttpsRequestUrl(request.url);
    const baselineHeaders = buildSecurityHeaders({ isHttps });
    for (const [name, value] of Object.entries(baselineHeaders)) {
      setResponseHeader(name, value);
    }

    if (handlerType === "serverFn" || !shouldApplyDocumentCsp(request)) {
      return next();
    }

    const posthogEnabled = Boolean(import.meta.env.VITE_POSTHOG_TOKEN?.trim());
    const nonce = generateCspNonce();
    const csp = buildContentSecurityPolicy({
      nonce,
      isHttps,
      isDev: import.meta.env.DEV,
      convexUrl: import.meta.env.VITE_CONVEX_URL,
      convexSiteUrl: import.meta.env.VITE_CONVEX_SITE_URL,
      posthogHost: posthogEnabled
        ? import.meta.env.VITE_POSTHOG_HOST
        : undefined,
      posthogEnabled,
    });
    setResponseHeader(csp.headerName, csp.value);

    return next({ context: { nonce } });
  },
);

export const startInstance = createStart(() => ({
  serializationAdapters: [convexErrorAdapter, safeErrorAdapter],
  // Run securityHeadersMiddleware before csrfMiddleware so even 403 CSRF
  // rejections carry baseline X-Content-Type-Options / X-Frame-Options / HSTS.
  requestMiddleware: [securityHeadersMiddleware, csrfMiddleware],
}));
