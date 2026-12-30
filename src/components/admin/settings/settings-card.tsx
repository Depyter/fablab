import type { ReactNode } from "react";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { ErrorState } from "@/components/admin/shared/states";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { FieldGroup } from "@/components/ui/field";
import { Skeleton } from "@/components/ui/skeleton";

/** Card shell for settings queries: handles pending, error, and loaded states. */
export function SettingsQueryCard({
  title,
  description,
  isPending,
  isError,
  error,
  errorTitle,
  onRetry,
  skeletonRows = 2,
  children,
}: {
  title: string;
  description?: ReactNode;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  errorTitle: string;
  onRetry: () => void;
  skeletonRows?: 2 | 3;
  children: ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
        </CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent>
        {isPending ? (
          <FieldGroup>
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
            {skeletonRows === 3 ? <Skeleton className="h-24 w-full" /> : null}
          </FieldGroup>
        ) : isError ? (
          <FieldGroup>
            <ErrorState
              title={errorTitle}
              message={cleanErrorMessage(error)}
              onRetry={onRetry}
            />
          </FieldGroup>
        ) : (
          children
        )}
      </CardContent>
    </Card>
  );
}
