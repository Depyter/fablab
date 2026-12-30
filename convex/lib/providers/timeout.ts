// Shared provider timeout validation and AbortController race helper used by
// OpenAI, Resend, and outbound webhook adapters.
import { TransientProviderError } from "./errors";

/** Validate an optional positive finite timeout in milliseconds. */
export function resolveProviderTimeoutMs(
  timeoutMs: number | undefined,
  defaultMs: number,
): number {
  const value = timeoutMs ?? defaultMs;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error("timeoutMs must be a positive finite number");
  }
  return value;
}

/**
 * Run an async provider operation with a bounded timeout and AbortSignal.
 * Rejects with `TransientProviderError` before aborting the controller so an
 * abort listener throwing synchronously cannot obscure the timeout error.
 */
export async function withAbortableTimeout<T>(args: {
  provider: string;
  timeoutMs: number;
  message: string;
  outerSignal?: AbortSignal;
  abortMessage?: string;
  operation: (signal: AbortSignal) => Promise<T>;
}): Promise<T> {
  if (args.outerSignal?.aborted) {
    throw new TransientProviderError(args.abortMessage ?? args.message, {
      provider: args.provider,
      code: "timeout",
    });
  }
  const controller = new AbortController();
  const abortController = () => {
    try {
      controller.abort();
    } catch {
      // Ignore synchronous abort listener failures; the race result still wins.
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectOuterAbort: ((error: unknown) => void) | undefined;
  const outerAbortPromise = args.outerSignal
    ? new Promise<never>((_, reject) => {
        rejectOuterAbort = reject;
      })
    : null;
  const onOuterAbort = () => {
    rejectOuterAbort?.(
      new TransientProviderError(args.abortMessage ?? args.message, {
        provider: args.provider,
        code: "timeout",
      }),
    );
    abortController();
  };
  args.outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new TransientProviderError(args.message, {
          provider: args.provider,
          code: "timeout",
        }),
      );
      abortController();
    }, args.timeoutMs);
  });
  try {
    const operationPromise = Promise.resolve().then(() =>
      args.operation(controller.signal),
    );
    const racers: Array<Promise<T>> = [operationPromise, timeoutPromise];
    if (outerAbortPromise !== null) racers.push(outerAbortPromise);
    return await Promise.race(racers);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    args.outerSignal?.removeEventListener("abort", onOuterAbort);
    // Abort on every settlement path (success, error, timeout, outer abort)
    // so provider fetch siblings/listeners cancel and cannot outlive the race.
    abortController();
  }
}
