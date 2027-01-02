import { Button } from "@/components/ui/button";

function NotFoundContent() {
  return (
    <>
      <p
        aria-hidden="true"
        className="text-xs font-semibold tracking-[0.2em] text-muted-foreground uppercase"
      >
        Error 404
      </p>
      <h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-5xl">
        Page not found
      </h1>
      <p className="mt-3 max-w-md text-base text-muted-foreground">
        The page you&#39;re looking for doesn&#39;t exist or has moved.
      </p>
      <Button asChild className="mt-8">
        <a href="/">Back to home</a>
      </Button>
    </>
  );
}

/** Full-page styled 404 screen for the root route. */
export function NotFoundComponent() {
  return (
    <main
      id="main-content"
      className="relative flex min-h-svh flex-col items-center justify-center overflow-hidden bg-background px-6 py-12 text-center"
    >
      <NotFoundContent />
    </main>
  );
}

/**
 * Landmark-free 404 for router fallbacks rendered inside shells that already
 * provide the page's `<main id="main-content">`.
 */
export function NestedNotFoundComponent() {
  return (
    <div className="flex min-w-0 flex-1 flex-col items-center justify-center bg-background px-4 py-12 text-center sm:px-6">
      <NotFoundContent />
    </div>
  );
}
