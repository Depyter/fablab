import { type ErrorComponentProps, useRouter } from "@tanstack/react-router";
import { resolveErrorBoundaryDisplay } from "@/components/admin/shared/errors";
import { Button } from "@/components/ui/button";

// TanStack Router types `ErrorComponentProps.reset` as required `() => void`,
// but root `beforeLoad` failures render outside `CatchBoundary` with
// `reset === undefined` at runtime. Widen the parameter so "Try again" never
// throws a TypeError.
function invokeOptionalReset(resetFn: (() => void) | undefined): void {
  resetFn?.();
}

/**
 * Production-safe default router error boundary. Never renders raw stack traces
 * or unvetted runtime error strings in production; surfaces only explicit
 * ConvexError / rate-limit copy + an optional Convex request ID, and shows
 * full diagnostics during local development.
 */
export function DefaultErrorComponent({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const { message, requestId, devStack } = resolveErrorBoundaryDisplay(
    error,
    import.meta.env.DEV,
  );

  return (
    <main
      id="main-content"
      role="alert"
      className="relative flex min-h-svh flex-col items-center justify-center overflow-hidden bg-background px-6 py-12 text-center"
    >
      <p
        aria-hidden="true"
        className="text-xs font-semibold tracking-[0.2em] text-destructive uppercase"
      >
        Something went wrong
      </p>
      <h1 className="mt-3 text-2xl font-semibold tracking-tight sm:text-4xl">
        We couldn’t load this page
      </h1>
      <p className="mt-3 max-w-md text-base text-muted-foreground">{message}</p>
      {requestId !== null ? (
        <p className="mt-2 font-mono text-xs text-muted-foreground">
          Reference: {requestId}
        </p>
      ) : null}
      <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
        <Button
          type="button"
          onClick={() => {
            invokeOptionalReset(reset);
            void router.invalidate();
          }}
        >
          Try again
        </Button>
        <Button asChild variant="outline">
          <a href="/">Back to home</a>
        </Button>
      </div>
      {devStack !== undefined ? (
        <details className="mt-8 w-full max-w-2xl rounded-lg border border-border bg-muted/40 p-4 text-left">
          <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
            Development stack trace
          </summary>
          <pre className="mt-3 overflow-x-auto font-mono text-xs whitespace-pre-wrap text-foreground">
            {devStack}
          </pre>
        </details>
      ) : null}
    </main>
  );
}
