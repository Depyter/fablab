import { api } from "@convex/_generated/api";
import { createFileRoute } from "@tanstack/react-router";
import { AdminCataloguePage } from "@/components/admin/catalogue/catalogue-page";
import { pendingRoute, prefetchStatic } from "./-queries";
export const Route = createFileRoute("/admin/catalogue")({
  loader: async ({ context }) => {
    await Promise.allSettled([
      prefetchStatic(context, api.events.eventTypes.listEventTypes, {}),
      prefetchStatic(context, api.catalog.queries.listPriceBooks, {}),
      prefetchStatic(context, api.catalog.queries.listResources, {}),
      prefetchStatic(context, api.catalog.queries.listMaterials, {}),
      prefetchStatic(context, api.events.occurrences.listUpcomingOccurrences, {
        limit: 100,
      }),
      prefetchStatic(context, api.identity.queries.getOrganization, {}),
    ]);
  },
  head: () => ({ meta: [{ title: "Catalogue · FabLab Admin" }] }),
  ...pendingRoute,
  component: AdminCataloguePage,
});
