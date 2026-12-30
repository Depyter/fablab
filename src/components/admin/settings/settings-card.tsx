import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { viewerHasRole } from "@/components/admin/shared/permissions";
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

type SettingsQuery = {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
};
type SettingsQueryCardProps = {
  title: string;
  description?: ReactNode;
  query: SettingsQuery;
  errorTitle: string;
  skeletonRows?: 2 | 3;
  children: ReactNode;
};
/** Whether the viewer can manage organization settings (owner/admin). */
export function useCanManageSettings(): boolean {
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  return viewerHasRole(profileQuery.data, ["owner", "admin"]);
}
/** Card shell for settings queries: handles pending, error, and loaded states. */
export function SettingsQueryCard({
  title,
  description,
  query,
  errorTitle,
  skeletonRows = 2,
  children,
}: SettingsQueryCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
        </CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent>
        {query.isPending ? (
          <FieldGroup>
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
            {skeletonRows === 3 ? <Skeleton className="h-24 w-full" /> : null}
          </FieldGroup>
        ) : query.isError ? (
          <FieldGroup>
            <ErrorState
              title={errorTitle}
              message={cleanErrorMessage(query.error)}
              onRetry={() => void query.refetch()}
            />
          </FieldGroup>
        ) : (
          children
        )}
      </CardContent>
    </Card>
  );
}
