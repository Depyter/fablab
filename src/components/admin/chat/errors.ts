import { isRateLimitError } from "@convex-dev/rate-limiter";
import { cleanErrorMessage } from "@/components/admin/shared/errors";

/**
 * User-facing error text for chat mutations: surfaces the backend rate-limit
 * retry window when present, otherwise the trimmed Convex error message.
 */
export function chatErrorMessage(error: unknown): string {
  if (isRateLimitError(error)) {
    const seconds = Math.max(1, Math.ceil(error.data.retryAfter / 1000));
    return `Too many requests. Please wait ${seconds}s before trying again.`;
  }
  return cleanErrorMessage(error);
}
