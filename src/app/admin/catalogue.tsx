import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { AdminCataloguePage } from "@/components/admin/catalogue/catalogue-page";
import { AdminRouteSkeleton } from "@/components/admin/shared/route-skeleton";

export const Route = createFileRoute("/admin/catalogue")({
  loader: async ({ context }) => {
    await Promise.allSettled([
      context.queryClient.ensureQueryData(
        convexQuery(api.events.eventTypes.listEventTypes, {}),
      ),
      context.queryClient.ensureQueryData(
        convexQuery(api.catalog.priceBooks.listPriceBooks, {}),
      ),
      context.queryClient.ensureQueryData(
        convexQuery(api.catalog.resources.listResources, {}),
      ),
      context.queryClient.ensureQueryData(
        convexQuery(api.catalog.materials.listMaterials, {}),
      ),
      context.queryClient.ensureQueryData(
        convexQuery(api.events.occurrences.listUpcomingOccurrences, {
          limit: 100,
        }),
      ),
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
