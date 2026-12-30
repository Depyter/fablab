import { Button } from "@/components/ui/button";

/** Shared styled 404 screen for the root route and router fallback. */
export function NotFoundComponent() {
  return (
    <main
      id="main-content"
      className="relative flex min-h-svh flex-col items-center justify-center overflow-hidden bg-background px-6 py-12 text-center"
    >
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
    </main>
  );
}
