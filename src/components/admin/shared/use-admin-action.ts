import { type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage } from "./errors";

export interface AdminActionOptions<TResult> {
  /**
   * Identifies the in-flight operation. Calls with distinct keys may run
   * concurrently; a synchronous re-entry with the same key (or the default
   * key when omitted) returns `undefined` without invoking the action.
   */
  actionKey?: string;
  successMessage?: string | ((result: TResult) => string);
  successDescription?: string | ((result: TResult) => string | undefined);
  onSuccess?: (result: TResult) => unknown;
  onError?: (error: unknown) => void;
  /**
   * Defaults to no cache invalidation: Convex live queries push updates
   * reactively. Pass `true` to refetch everything or keys to narrow it.
   */
  invalidate?: boolean | ReadonlyArray<QueryKey>;
}

export interface AdminActionHandle {
  pending: boolean;
  run: AdminActionRun;
}

export type AdminActionRun = <TResult>(
  action: () => Promise<TResult>,
  options?: AdminActionOptions<TResult>,
) => Promise<TResult | undefined> | undefined;

export interface AdminActionRunnerDeps {
  invalidateQueries: (queryKey?: QueryKey) => void;
  toastSuccess: (message: string, description?: string) => void;
  toastError: (message: string) => void;
  onPendingChange: (delta: 1 | -1) => void;
  reportCallbackError: (error: unknown) => void;
}

const DEFAULT_ACTION_KEY = "__default__";

/**
 * Stateful action runner shared by the hook and unit tests: guards against
 * synchronous re-entry per action key, runs the action, toasts
 * success/cleaned failure, optionally invalidates cached queries, and
 * isolates callback failures so a successful mutation still resolves and
 * still runs `onSuccess`.
 */
export function createAdminActionRunner(
  deps: AdminActionRunnerDeps,
): AdminActionRun {
  const inFlightKeys = new Set<string>();
  return <TResult>(
    action: () => Promise<TResult>,
    options?: AdminActionOptions<TResult>,
  ): Promise<TResult | undefined> | undefined => {
    const actionKey = options?.actionKey ?? DEFAULT_ACTION_KEY;
    if (inFlightKeys.has(actionKey)) return undefined;
    inFlightKeys.add(actionKey);
    deps.onPendingChange(1);
    return (async (): Promise<TResult | undefined> => {
      try {
        let result: TResult;
        try {
          result = await action();
        } catch (error) {
          try {
            deps.toastError(cleanErrorMessage(error));
          } catch (callbackError) {
            deps.reportCallbackError(callbackError);
          }
          const onError = options?.onError;
          if (onError) {
            try {
              onError(error);
            } catch (callbackError) {
              deps.reportCallbackError(callbackError);
            }
          }
          return undefined;
        }
        try {
          const message = options?.successMessage;
          if (message !== undefined) {
            const text =
              typeof message === "function" ? message(result) : message;
            const rawDescription = options?.successDescription;
            const description =
              typeof rawDescription === "function"
                ? rawDescription(result)
                : rawDescription;
            deps.toastSuccess(text, description);
          }
        } catch (callbackError) {
          deps.reportCallbackError(callbackError);
        }
        try {
          const invalidate = options?.invalidate ?? false;
          if (invalidate === true) {
            deps.invalidateQueries();
          } else if (invalidate !== false) {
            for (const queryKey of invalidate) {
              deps.invalidateQueries(queryKey);
            }
          }
        } catch (callbackError) {
          deps.reportCallbackError(callbackError);
        }
        const onSuccess = options?.onSuccess;
        if (onSuccess) {
          try {
            await onSuccess(result);
          } catch (callbackError) {
            deps.reportCallbackError(callbackError);
          }
        }
        return result;
      } finally {
        inFlightKeys.delete(actionKey);
        deps.onPendingChange(-1);
      }
    })();
  };
}

export function useAdminAction(): AdminActionHandle {
  const queryClient = useQueryClient();
  const [pendingCount, setPendingCount] = useState(0);

  const run = useMemo(
    () =>
      createAdminActionRunner({
        invalidateQueries: (queryKey) => {
          if (queryKey === undefined) {
            void queryClient.invalidateQueries();
          } else {
            void queryClient.invalidateQueries({ queryKey });
          }
        },
        toastSuccess: (message, description) => {
          if (description === undefined) {
            toast.success(message);
          } else {
            toast.success(message, { description });
          }
        },
        toastError: (message) => {
          toast.error(message);
        },
        onPendingChange: (delta) => {
          setPendingCount((count) => count + delta);
        },
        reportCallbackError: (error) => {
          console.error("Admin action callback failed", error);
        },
      }),
    [queryClient],
  );

  return { pending: pendingCount > 0, run };
}
