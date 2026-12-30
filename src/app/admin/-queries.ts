import { convexQuery } from "@convex-dev/react-query";
import type { QueryClient } from "@tanstack/react-query";
import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
} from "convex/server";
import { AdminRouteSkeleton } from "@/components/admin/shared/route-skeleton";
/** Route-loader prefetch using the shared static staleTime convention. */
export function prefetchStatic<Ref extends FunctionReference<"query">>(
  context: { queryClient: QueryClient },
  query: Ref,
  args: FunctionArgs<Ref>,
): Promise<FunctionReturnType<Ref>> {
  return context.queryClient.query({
    ...convexQuery(query, args),
    staleTime: "static",
  });
}
export const pendingRoute = {
  pendingComponent: AdminRouteSkeleton,
  pendingMs: 0,
  pendingMinMs: 200,
};
