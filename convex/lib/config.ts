// Better Auth OAuth origin validation over typed Convex app env.
import { env } from "../_generated/server";

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

function parseSiteOrigin(raw: string, label: string): URL {
  try {
    return new URL(raw);
  } catch {
    throw new Error(`${label} must be a valid absolute URL`);
  }
}

export function isProductionDeployment(
  deployment: string | undefined = env.CONVEX_DEPLOYMENT ?? "",
): boolean {
  return deployment.startsWith("prod:");
}

function isPreviewEnvironment(): boolean {
  const value = env.VITE_ENV;
  return value === "preview" || value === "development";
}

function isDevelopmentEnvironment(): boolean {
  return env.VITE_ENV === "development";
}

/**
 * Resolve canonical `https://` origin for Better Auth `oAuthProxy`. Production
 * checks are enforced here so callers cannot bypass them on `prod:*` deployments.
 */
export function resolveOAuthProxyProductionUrl(
  siteUrl: string | undefined,
  isPreview: boolean,
): string | undefined {
  const effectivePreview = isPreview && !isProductionDeployment();
  const raw = nonEmpty(env.OAUTH_PROXY_PRODUCTION_URL);
  if (raw !== undefined) {
    const parsed = parseSiteOrigin(raw, "OAUTH_PROXY_PRODUCTION_URL");
    if (parsed.protocol !== "https:") {
      throw new Error("OAUTH_PROXY_PRODUCTION_URL must use https://");
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      throw new Error(
        "OAUTH_PROXY_PRODUCTION_URL must not contain credentials",
      );
    }
    if (
      parsed.pathname !== "/" ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0
    ) {
      throw new Error(
        "OAUTH_PROXY_PRODUCTION_URL must be a bare origin without path, query, or fragment",
      );
    }
    if (!effectivePreview && siteUrl !== undefined) {
      const parsedSite = parseSiteOrigin(siteUrl, "CURRENT_SITE_URL");
      if (parsed.origin !== parsedSite.origin) {
        throw new Error(
          "OAUTH_PROXY_PRODUCTION_URL must match CURRENT_SITE_URL origin in production",
        );
      }
    }
    return parsed.origin;
  }

  if (!effectivePreview && siteUrl !== undefined) {
    const parsedSite = parseSiteOrigin(siteUrl, "CURRENT_SITE_URL");
    if (parsedSite.protocol !== "https:") {
      throw new Error("CURRENT_SITE_URL must use https:// in production");
    }
    return parsedSite.origin;
  }

  return undefined;
}

export interface ResolvedAuthOrigin {
  siteUrl: string | undefined;
  trustedOrigins: string[];
  isHttps: boolean;
}

/**
 * Resolve Better Auth `baseURL`, `trustedOrigins`, and HTTPS flag fail-closed.
 * Non-preview/non-development environments require an HTTPS `CURRENT_SITE_URL`;
 * only `VITE_ENV=development` permits `http://`.
 */
export function resolveAuthSiteOrigin(): ResolvedAuthOrigin {
  const raw = nonEmpty(env.CURRENT_SITE_URL);
  const isProd = !isPreviewEnvironment() || isProductionDeployment();
  const isDev = isDevelopmentEnvironment() && !isProductionDeployment();

  if (raw === undefined) {
    if (isProd) {
      throw new Error("CURRENT_SITE_URL is not configured for production");
    }
    return { siteUrl: undefined, trustedOrigins: [], isHttps: false };
  }

  const parsed = parseSiteOrigin(raw, "CURRENT_SITE_URL");
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error("CURRENT_SITE_URL must not contain credentials");
  }
  const isHttps = parsed.protocol === "https:";
  if (!isHttps && parsed.protocol !== "http:") {
    throw new Error("CURRENT_SITE_URL must use http:// or https://");
  }
  if (isProd && !isHttps) {
    throw new Error("CURRENT_SITE_URL must use https:// in production");
  }
  if (!isDev && !isHttps) {
    throw new Error("CURRENT_SITE_URL must use https:// in preview");
  }

  return { siteUrl: raw, trustedOrigins: [parsed.origin], isHttps };
}
