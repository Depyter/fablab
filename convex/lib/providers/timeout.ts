// Shared provider timeout validation and AbortController race helper.
import { TransientProviderError } from "./errors";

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

function makeTimeoutError(
  provider: string,
  message: string,
): TransientProviderError {
  return new TransientProviderError(message, { provider, code: "timeout" });
}

/**
 * Race an async operation against a timeout/outer abort, aborting the
 * controller on every settlement. Timeout error wins before controller abort.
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
    throw makeTimeoutError(args.provider, args.abortMessage ?? args.message);
  }
  const controller = new AbortController();
  const abortController = () => {
    try {
      controller.abort();
    } catch {
      // Ignore synchronous abort listener failures; race result still wins.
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
      makeTimeoutError(args.provider, args.abortMessage ?? args.message),
    );
    abortController();
  };
  args.outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(makeTimeoutError(args.provider, args.message));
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
    abortController();
  }
}
