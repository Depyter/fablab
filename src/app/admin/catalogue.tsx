import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { AdminCataloguePage } from "@/components/admin/catalogue/catalogue-page";
import { AdminRouteSkeleton } from "@/components/admin/shared/route-skeleton";

export const Route = createFileRoute("/admin/catalogue")({
  loader: async ({ context }) => {
    await Promise.allSettled([
      context.queryClient.query({
        ...convexQuery(api.events.eventTypes.listEventTypes, {}),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.catalog.priceBooks.listPriceBooks, {}),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.catalog.resources.listResources, {}),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.catalog.materials.listMaterials, {}),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.events.occurrences.listUpcomingOccurrences, {
          limit: 100,
        }),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.identity.organizations.getOrganization, {}),
        staleTime: "static",
      }),
    ]);
  },
  head: () => ({
    meta: [{ title: "Catalogue · FabLab Admin" }],
  }),
  pendingComponent: AdminRouteSkeleton,
  pendingMs: 0,
  pendingMinMs: 200,
  component: AdminCataloguePage,
});
