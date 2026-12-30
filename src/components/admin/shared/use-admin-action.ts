import { type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage } from "./errors";

export interface AdminActionOptions<TResult> {
  successMessage?: string | ((result: TResult) => string);
  successDescription?: string | ((result: TResult) => string | undefined);
  onSuccess?: (result: TResult) => unknown;
  onError?: (error: unknown) => void;
  /** Defaults to invalidating every query; pass `false` to skip or keys to narrow. */
  invalidate?: boolean | ReadonlyArray<QueryKey>;
}

export interface AdminActionHandle {
  pending: boolean;
  run: <TResult>(
    action: () => Promise<TResult>,
    options?: AdminActionOptions<TResult>,
  ) => Promise<TResult | undefined>;
}

/**
 * Shared async action runner for admin UIs: tracks pending state, runs the
 * action, toasts success/cleaned failure, invalidates cached queries, and
 * returns the result (or `undefined` when the action threw).
 */
export function useAdminAction(): AdminActionHandle {
  const queryClient = useQueryClient();
  const [pendingCount, setPendingCount] = useState(0);

  const run = useCallback(
    async <TResult>(
      action: () => Promise<TResult>,
      options?: AdminActionOptions<TResult>,
    ): Promise<TResult | undefined> => {
      setPendingCount((count) => count + 1);
      try {
        const result = await action();
        const message = options?.successMessage;
        if (message !== undefined) {
          const text =
            typeof message === "function" ? message(result) : message;
          const rawDescription = options?.successDescription;
          const description =
            typeof rawDescription === "function"
              ? rawDescription(result)
              : rawDescription;
          if (description === undefined) {
            toast.success(text);
          } else {
            toast.success(text, { description });
          }
        }
        const invalidate = options?.invalidate ?? true;
        if (invalidate !== false) {
          if (invalidate === true) {
            void queryClient.invalidateQueries();
          } else {
            for (const queryKey of invalidate) {
              void queryClient.invalidateQueries({ queryKey });
            }
          }
        }
        if (options?.onSuccess) await options.onSuccess(result);
        return result;
      } catch (error) {
        toast.error(cleanErrorMessage(error));
        options?.onError?.(error);
        return undefined;
      } finally {
        setPendingCount((count) => count - 1);
      }
    },
    [queryClient],
  );

  return { pending: pendingCount > 0, run };
}
