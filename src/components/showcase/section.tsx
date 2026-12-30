import type { ReactNode } from "react";
import { Card, CardContent, CardHeader } from "@/components/ui/card";

export function ShowcaseSection({
  id,
  name,
  path,
  description,
  children,
}: {
  id: string;
  name: string;
  path: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <Card id={id} className="scroll-mt-24">
      <CardHeader className="gap-2">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <h2 className="text-xl font-semibold tracking-tight">{name}</h2>
          <code className="max-w-full rounded-lg border border-border bg-muted px-2 py-1 font-mono text-xs break-all text-muted-foreground">
            "@/components/ui/{path}"
          </code>
        </div>
        {description ? (
          <p className="max-w-3xl text-sm leading-relaxed text-muted-foreground">
            {description}
          </p>
        ) : null}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}
